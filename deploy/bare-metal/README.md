# 裸机部署指南（无 Docker，单台 ECS）

本文档说明如何在**一台不装 Docker 的 ECS**（或其他 Linux 服务器）上直接部署 SkillHub 全栈：Spring Boot JAR + Nginx 静态站点 + Python scanner + PostgreSQL/Redis，全部用 systemd 管理。

适用场景：

- 本地代码已修改、远端镜像仓库里的镜像落后，需要**自行构建并部署**；
- 目标机器只有一台 ECS，没有 K8s，也不想装 Docker；
- 需要一条**不依赖镜像仓库**的发布链路（构建产物直接 scp 上线）。

> 仓库默认部署路径是 K8s（[`deploy/k8s/`](../k8s/README.md)）和 Docker Compose（`compose.release.yml` + `scripts/runtime.sh`）。本路径是第三种选择：产物更简单（jar + 静态文件），代价是要自己维护运行时环境，并**手工复刻 web 镜像 entrypoint 的三个渲染动作**（见第 8 节，漏掉任何一步都会导致前端或 CLI 功能异常）。

## 架构总览

```
                        ┌────────────────────── ECS (Ubuntu 22.04) ──────────────────────┐
                        │                                                                 │
 用户浏览器 ── 80/443 ─▶│  nginx (/etc/nginx/conf.d/skillhub.conf)                       │
                        │    ├─ /                → /var/www/skillhub (React 静态文件)    │
                        │    ├─ /api/ /oauth2/ … → proxy_pass http://127.0.0.1:8080     │
                        │    ├─ /runtime-config.js   (启动配置注入，手工渲染)            │
                        │    └─ /registry/skill.md    (CLI 安装指引，手工渲染)           │
                        │                                                                 │
                        │  systemd: skillhub-server  → java -jar server.jar  :8080       │
                        │  systemd: skillhub-scanner → skill-scanner-api     :8000      │
                        │  systemd: postgresql       → PostgreSQL 16         :5432(本地)│
                        │  systemd: redis            → Redis 7 (AOF)        :6379(本地)│
                        │                                                                 │
                        │  /var/lib/skillhub/storage   (本地存储模式下的技能包目录)      │
                        └─────────────────────────────────────────────────────────────────┘
```

全部内部端口只监听 `127.0.0.1`，公网只暴露 80/443（安全组层面配置）。

## 前置条件

| 项 | 要求 |
|----|------|
| 机器 | 4 核 8G 内存、50G+ 磁盘（Spring Boot + PG + Redis + scanner + 技能包存储） |
| 系统 | Ubuntu 22.04（本文主线；其他发行版包名自行对应） |
| 公网 | 已解析域名，如 `https://skill.example.com`（OAuth 回调、CLI 下载链接都依赖它） |
| 安全组 | 只放行 80/443；**不要**放行 8080/8000/5432/6379 |
| 构建机 | 开发机装好 Java 21 + Node 22 + pnpm（即仓库本地开发环境；**全程不需要 Docker**） |

目录布局（后文统一引用）：

```
/opt/skillhub/
├── server.jar              # 后端 fat JAR
├── etc/skillhub.env        # 全量环境变量配置（600 权限）
├── scanner/venv/           # scanner Python 虚拟环境
└── backups/                # 升级前的旧 jar 备份
/var/www/skillhub/          # 前端静态文件 + 渲染产物
/var/lib/skillhub/storage/  # 技能包存储（local 存储模式）
```

## 1. ECS 基础软件安装

```bash
# Java 21（Temurin）
sudo apt update && sudo apt install -y wget apt-transport-https gpg
wget -qO- https://packages.adoptium.net/artifactory/api/gpg/key/public | sudo gpg --dearmor -o /etc/apt/keyrings/adoptium.gpg
echo "deb [signed-by=/etc/apt/keyrings/adoptium.gpg] https://packages.adoptium.net/artifactory/deb $(lsb_release -cs) main" \
  | sudo tee /etc/apt/sources.list.d/adoptium.list
sudo apt update && sudo apt install -y temurin-21-jdk

# Nginx
sudo apt install -y nginx

# PostgreSQL 16（PGDG 官方源，Ubuntu 22.04 默认源只有 14）
wget -qO- https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo gpg --dearmor -o /etc/apt/keyrings/pgdg.gpg
echo "deb [signed-by=/etc/apt/keyrings/pgdg.gpg] http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" \
  | sudo tee /etc/apt/sources.list.d/pgdg.list
sudo apt update && sudo apt install -y postgresql-16

# Redis 7 + Python 3.11（scanner 用）
sudo apt install -y redis-server python3.11 python3.11-venv
```

## 2. 数据库初始化

只需建库和用户，**表结构不用手工创建**——server 首次启动时 Flyway 会自动执行 `classpath:db/migration` 里的全部迁移。

```bash
sudo -u postgres psql <<'SQL'
CREATE USER skillhub WITH PASSWORD '<替换为强密码>';
CREATE DATABASE skillhub OWNER skillhub;
SQL
```

单机部署下 PG 与应用同机，确认只监听本地（默认即是）：`listen_addresses = 'localhost'`。

Redis 建议加密码并持久化（AOF）：

```bash
sudo sed -i 's/^# requirepass foobared/requirepass <替换为强密码>/' /etc/redis/redis.conf
sudo systemctl restart redis-server
```

## 3. 构建产物（开发机）

在仓库根目录执行，产物**完全不依赖 Docker**（正好绕开本地 buildx/Docker Desktop 的任何问题）：

```bash
# 后端：产出 server/skillhub-app/target/skillhub-app-<version>.jar
make build-backend

# 前端：产出 web/dist/ 静态文件
make build-frontend
```

需要上线的文件一共三类：

| 产物 | 路径 | 部署到 |
|------|------|--------|
| 后端 JAR | `server/skillhub-app/target/skillhub-app-*.jar` | `/opt/skillhub/server.jar` |
| 前端静态文件 | `web/dist/`（整个目录） | `/var/www/skillhub/` |
| 三个渲染模板 | `web/nginx.conf.template`、`web/runtime-config.js.template`、`web/src/docs/skill.md.template` | 见第 8 节 |

> 模板文件不在 `dist` 里，是 Docker 镜像 entrypoint 的渲染输入；裸机部署要把它们一并带到服务器，按第 8 节渲染。

## 4. 传输产物到 ECS

```bash
# 建好目标目录
ssh ecs 'sudo mkdir -p /opt/skillhub/etc /opt/skillhub/backups /var/www/skillhub /var/lib/skillhub/storage'

# 传 jar（改名固定为 server.jar，systemd 引用不随版本变）
scp server/skillhub-app/target/skillhub-app-*.jar ecs:/tmp/server.jar
ssh ecs 'sudo mv /tmp/server.jar /opt/skillhub/server.jar'

# 传前端静态文件（rsync 带压缩与增量）
rsync -avz --delete web/dist/ ecs:/tmp/dist/
ssh ecs 'sudo rsync -a --delete /tmp/dist/ /var/www/skillhub/'

# 传三个模板（放 /opt/skillhub/templates，供每次发版渲染）
ssh ecs 'sudo mkdir -p /opt/skillhub/templates'
scp web/nginx.conf.template web/runtime-config.js.template ecs:/tmp/
scp web/src/docs/skill.md.template ecs:/tmp/
ssh ecs 'sudo mv /tmp/*.template /opt/skillhub/templates/'
```

## 5. 配置文件（核心）

创建系统用户与配置文件：

```bash
ssh ecs
sudo useradd -r -s /usr/sbin/nologin -d /opt/skillhub skillhub
sudo chown -R skillhub:skillhub /opt/skillhub /var/lib/skillhub
sudo nano /opt/skillhub/etc/skillhub.env
sudo chmod 600 /opt/skillhub/etc/skillhub.env
```

`/opt/skillhub/etc/skillhub.env` 全量内容（**systemd EnvironmentFile 语法：`KEY=value`，值不要加引号**，引号会成为值的一部分）：

```bash
# ===== 必填 =====
# 数据库
SPRING_DATASOURCE_URL=jdbc:postgresql://localhost:5432/skillhub
SPRING_DATASOURCE_USERNAME=skillhub
SPRING_DATASOURCE_PASSWORD=<第 2 步设置的 PG 密码>
# Redis
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=<第 2 步设置的 Redis 密码>
# 对外访问地址（无尾斜杠；CLI 设备授权、下载预签名、OAuth 回调都基于它）
SKILLHUB_PUBLIC_BASE_URL=https://skill.example.com
# 匿名下载限流 cookie 的签名密钥（≥32 字节随机值，生成命令见下）
SKILLHUB_DOWNLOAD_ANON_COOKIE_SECRET=<openssl rand -hex 32 的输出>
# HTTPS 上线后设 true
SESSION_COOKIE_SECURE=true

# ===== 存储（二选一）=====
# 方案一：本机磁盘存储（简单，依赖本机备份）
SKILLHUB_STORAGE_PROVIDER=local
STORAGE_BASE_PATH=/var/lib/skillhub/storage
# 方案二：S3 兼容对象存储（阿里云 OSS / MinIO 等，推荐生产使用）
#SKILLHUB_STORAGE_PROVIDER=s3
#SKILLHUB_STORAGE_S3_ENDPOINT=https://oss-cn-hangzhou.aliyuncs.com
#SKILLHUB_STORAGE_S3_BUCKET=skillhub-prod
#SKILLHUB_STORAGE_S3_ACCESS_KEY=<AK>
#SKILLHUB_STORAGE_S3_SECRET_KEY=<SK>
#SKILLHUB_STORAGE_S3_REGION=cn-hangzhou
#SKILLHUB_STORAGE_S3_FORCE_PATH_STYLE=false
#SKILLHUB_STORAGE_S3_DISABLE_CHUNKED_ENCODING=true   # 阿里云 OSS 必须为 true

# ===== 首次引导管理员（首次登录后建议把 ENABLED 改 false 并重启）=====
BOOTSTRAP_ADMIN_ENABLED=true
BOOTSTRAP_ADMIN_USER_ID=docker-admin
BOOTSTRAP_ADMIN_USERNAME=admin
BOOTSTRAP_ADMIN_PASSWORD=<强密码>
BOOTSTRAP_ADMIN_DISPLAY_NAME=Platform Admin
BOOTSTRAP_ADMIN_EMAIL=admin@example.com

# ===== 安全扫描 =====
SKILLHUB_SECURITY_SCANNER_ENABLED=true
SKILLHUB_SECURITY_SCANNER_URL=http://127.0.0.1:8000
SKILLHUB_SECURITY_SCANNER_MODE=upload

# ===== OAuth（按需）=====
# GitHub
OAUTH2_GITHUB_CLIENT_ID=
OAUTH2_GITHUB_CLIENT_SECRET=
# Casdoor（钉钉 SSO 等）；回调地址必须精确为
# ${SKILLHUB_PUBLIC_BASE_URL}/login/oauth2/code/casdoor
CASDOOR_SERVER_URL=https://your-casdoor-host
CASDOOR_CLIENT_ID=
CASDOOR_CLIENT_SECRET=

# ===== SMTP（密码重置邮件，按需）=====
SPRING_MAIL_HOST=
SPRING_MAIL_PORT=587
SPRING_MAIL_USERNAME=
SPRING_MAIL_PASSWORD=
SPRING_MAIL_SMTP_AUTH=true
SPRING_MAIL_SMTP_STARTTLS_ENABLE=true
```

生成密钥与校验（校验脚本与容器路径共用，可直接复用）：

```bash
openssl rand -hex 32   # 填入 SKILLHUB_DOWNLOAD_ANON_COOKIE_SECRET

# 在仓库开发机上校验配置（占位符残留、URL 格式等）
./scripts/validate-release-config.sh <本地副本路径>
```

> 说明：容器路径里 `SPRING_PROFILES_ACTIVE=docker` 只是镜像环境的标记，仓库中并无 `application-docker.yml`，全部配置由环境变量注入（见 `server/skillhub-app/src/main/resources/application.yml` 的 `${VAR:default}` 占位）。裸机无需设置该变量。

## 6. scanner 服务（skillhub-scanner）

scanner 是纯 PyPI 包 `cisco-ai-skill-scanner`（不含本仓库代码），用 venv 隔离安装：

```bash
sudo mkdir -p /opt/skillhub/scanner && sudo chown -R skillhub:skillhub /opt/skillhub/scanner
sudo -u skillhub python3.11 -m venv /opt/skillhub/scanner/venv
sudo -u skillhub /opt/skillhub/scanner/venv/bin/pip install cisco-ai-skill-scanner
```

创建 systemd 单元 `/etc/systemd/system/skillhub-scanner.service`：

```ini
[Unit]
Description=SkillHub security scanner
After=network.target

[Service]
User=skillhub
Group=skillhub
# scanner 的 LLM 增强扫描配置（可选，三项都填才启用）
EnvironmentFile=/opt/skillhub/etc/skillhub.env
ExecStart=/opt/skillhub/scanner/venv/bin/skill-scanner-api --host 127.0.0.1 --port 8000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> scanner 只需本机可达（server 通过 `127.0.0.1:8000` 访问），因此绑 `127.0.0.1`，比容器里的 `0.0.0.0` 更收敛。`SKILL_SCANNER_LLM_API_KEY` / `SKILL_SCANNER_LLM_BASE_URL` / `SKILL_SCANNER_LLM_MODEL` 三个变量如需使用，追加到 `skillhub.env` 即可（EnvironmentFile 会被 scanner 进程读到）。

## 7. server 服务（skillhub-server）

创建 systemd 单元 `/etc/systemd/system/skillhub-server.service`：

```ini
[Unit]
Description=SkillHub backend (Spring Boot)
After=network-online.target skillhub-scanner.service
Wants=network-online.target
# 建议但非必须：server 启动前 scanner 已起（server 不强依赖其健康）
After=postgresql.service redis-server.service

[Service]
User=skillhub
Group=skillhub
WorkingDirectory=/opt/skillhub
EnvironmentFile=/opt/skillhub/etc/skillhub.env
# 与官方镜像一致的 JVM 内存策略（按容器/机器内存 75% 封顶）
ExecStart=/usr/bin/java -XX:MaxRAMPercentage=75.0 -jar /opt/skillhub/server.jar
# Spring 配置了 graceful shutdown（30s 排空），给足停止时间
TimeoutStopSec=45
Restart=on-failure
RestartSec=10
# 首次启动含 Flyway 迁移 + Hibernate 校验，较慢
TimeoutStartSec=180

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now skillhub-scanner
sudo systemctl enable --now skillhub-server
```

## 8. Nginx + 前端（含三个手工渲染动作）

web 的 Docker 镜像 entrypoint（`web/docker-entrypoint.d/30-runtime-config.sh`）在每次启动时做三件事，裸机部署必须**每次发版手工执行等价操作**：

1. 渲染 nginx 配置（`SKILLHUB_API_UPSTREAM` → 实际后端地址）
2. 渲染 `runtime-config.js`（前端启动时读取的全局配置）
3. 渲染 `registry/skill.md`（CLI 安装指引里的真实域名）

### 8.1 nginx 配置

将 `/opt/skillhub/templates/nginx.conf.template` 中的 `${SKILLHUB_API_UPSTREAM}` 替换为 `http://127.0.0.1:8080`，输出到 `/etc/nginx/conf.d/skillhub.conf`。渲染后的完整内容如下（与模板等价，可直接粘贴使用）：

```nginx
server {
    listen 80;
    server_name _;
    root /var/www/skillhub;
    index index.html;

    client_max_body_size 100M;    # 与技能包整包上限对齐

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml;
    gzip_min_length 1000;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /oauth2/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /login/oauth2/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /.well-known/ {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }

    location = /registry/skill.md {
        default_type text/plain;
        add_header Content-Disposition "inline";
        add_header X-Content-Type-Options "nosniff";
        try_files $uri =404;
    }

    location = /runtime-config.js {
        add_header Cache-Control "no-store";
        try_files $uri =404;
    }

    location /nginx-health {
        return 200 'ok';
        add_header Content-Type text/plain;
    }
}
```

> server 已配置 `forward-headers-strategy: framework`，反代传递的 `X-Forwarded-*` 会被正确识别（HTTPS 下生成正确的回调 URL）。

### 8.2 渲染 runtime-config.js

```bash
sudo mkdir -p /var/www/skillhub/registry
cd /var/www/skillhub
# 七个变量与 30-runtime-config.sh 完全一致；session-bootstrap 三项在服务端开关就绪前固定为 false
sudo env \
  SKILLHUB_WEB_API_BASE_URL= \
  SKILLHUB_PUBLIC_BASE_URL=https://skill.example.com \
  SKILLHUB_WEB_AUTH_DIRECT_ENABLED=false \
  SKILLHUB_WEB_AUTH_DIRECT_PROVIDER= \
  SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_ENABLED=false \
  SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_PROVIDER= \
  SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_AUTO=false \
  envsubst '${SKILLHUB_WEB_API_BASE_URL} ${SKILLHUB_PUBLIC_BASE_URL} ${SKILLHUB_WEB_AUTH_DIRECT_ENABLED} ${SKILLHUB_WEB_AUTH_DIRECT_PROVIDER} ${SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_ENABLED} ${SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_PROVIDER} ${SKILLHUB_WEB_AUTH_SESSION_BOOTSTRAP_AUTO}' \
  < /opt/skillhub/templates/runtime-config.js.template > runtime-config.js
```

变量取值说明：

| 变量 | 取值 |
|------|------|
| `SKILLHUB_WEB_API_BASE_URL` | 留空——前端请求走 nginx 同源反代（推荐） |
| `SKILLHUB_PUBLIC_BASE_URL` | 与 `skillhub.env` 中一致 |
| `SKILLHUB_WEB_AUTH_DIRECT_ENABLED` | `true` + `SKILLHUB_WEB_AUTH_DIRECT_PROVIDER=local` 可开启账密表单（需 server 侧 `SKILLHUB_AUTH_DIRECT_ENABLED=true` 配合） |

### 8.3 渲染 registry/skill.md

```bash
sudo sed 's|\${SKILLHUB_PUBLIC_BASE_URL}|https://skill.example.com|g' \
  /opt/skillhub/templates/skill.md.template > /var/www/skillhub/registry/skill.md
```

### 8.4 启用并重载

```bash
sudo rm -f /etc/nginx/sites-enabled/default   # 避免默认站点抢占 80
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl enable nginx
```

## 9. 启动顺序与验证

依赖就绪顺序：PostgreSQL / Redis → scanner → server → nginx。前两者 `apt install` 后已自动运行。

```bash
# 1. 依赖健康
redis-cli -a '<Redis 密码>' ping          # → PONG
sudo -u postgres pg_isready -d skillhub   # → accepting connections

# 2. scanner 健康
curl -s http://127.0.0.1:8000/health

# 3. server 健康（首次启动含 Flyway 迁移，等 1-2 分钟）
sudo systemctl status skillhub-server
curl -s http://127.0.0.1:8080/actuator/health   # → {"status":"UP"...}

# 4. 前端 + 反代链路
curl -s http://127.0.0.1/nginx-health           # → ok
curl -s http://127.0.0.1/runtime-config.js      # 确认无 ${...} 残留
curl -s http://127.0.0.1/registry/skill.md | head -5
curl -s https://skill.example.com/api/v1/...    # 经域名/HTTPS 全链路

# 5. CLI 兼容端点
curl -s https://skill.example.com/.well-known/clawhub.json   # → {"apiBase":"/api/v1"}
```

然后浏览器打开 `https://skill.example.com`，用 bootstrap admin（第 5 节的用户名/密码）登录，验证后**把 `BOOTSTRAP_ADMIN_ENABLED` 改为 `false` 并重启 server**。

## 10. HTTPS

两种推荐做法：

- **云 SLB / ALB 终结 TLS**（最省心）：证书托管在阿里云，转发到 ECS 的 80 端口，ECS 侧 nginx 无需改动。`SESSION_COOKIE_SECURE` 与 `SKILLHUB_PUBLIC_BASE_URL`（https://）保持第 5 节的值即可。
- **certbot 直接在 ECS 上终结**：`sudo apt install certbot python3-certbot-nginx && sudo certbot --nginx -d skill.example.com`，certbot 会自动改写 80 的 server 块并加 443 监听。

## 11. 日常运维

### 升级流程（开发机 → ECS）

```bash
# 1. 构建新版产物
make build-backend && make build-frontend

# 2. 传 jar 并滚动替换
scp server/skillhub-app/target/skillhub-app-*.jar ecs:/tmp/server.jar
ssh ecs '
  sudo systemctl stop skillhub-server
  sudo cp /opt/skillhub/server.jar /opt/skillhub/backups/server.jar.$(date +%Y%m%d%H%M)
  sudo mv /tmp/server.jar /opt/skillhub/server.jar
  sudo chown skillhub:skillhub /opt/skillhub/server.jar
  sudo systemctl start skillhub-server   # Flyway 自动执行增量迁移
'

# 3. 更新前端并重新渲染两个注入文件
rsync -avz --delete web/dist/ ecs:/tmp/dist/
ssh ecs '
  sudo rsync -a --delete /tmp/dist/ /var/www/skillhub/
  # 重新执行第 8.2 / 8.3 节的两个渲染命令（模板变了更要重渲染）
  sudo nginx -t && sudo systemctl reload nginx
'
```

### 回滚

替换回 `/opt/skillhub/backups/` 中的旧 jar 并重启即可。**注意**：Flyway 迁移只前进不后退，回滚 jar 后数据库 schema 停留在新版；如新版迁移不向后兼容，需要同时从备份恢复数据库（见下）。

### 日志

```bash
sudo journalctl -u skillhub-server -f      # 后端
sudo journalctl -u skillhub-scanner -f     # 扫描器
sudo tail -f /var/log/nginx/access.log     # 前端访问
```

### 备份（建议 crontab 每日执行）

```bash
#!/bin/sh
# /opt/skillhub/backups/daily.sh —— 记得 chmod +x 并加入 crontab
set -e
STAMP=$(date +%Y%m%d)
sudo -u postgres pg_dump skillhub | gzip > /opt/skillhub/backups/db-$STAMP.sql.gz
tar -czf /opt/skillhub/backups/storage-$STAMP.tar.gz /var/lib/skillhub/storage   # local 存储模式才需要
# 保留最近 14 天
find /opt/skillhub/backups -name '*.gz' -mtime +14 -delete
```

## 12. 常见问题

**server 起不来，日志报 `Cannot validate` / Flyway 迁移失败**
`journalctl -u skillhub-server -n 100`。绝大多数是 `skillhub.env` 中数据库连接三件套有误（注意 systemd EnvironmentFile 值**不要加引号**）。

**前端能打开但登录/OAuth 回调报错**
逐项检查三个渲染产物：`runtime-config.js` 里 `appBaseUrl` 是否为正确的 https 域名；Casdoor 侧回调是否精确等于 `${SKILLHUB_PUBLIC_BASE_URL}/login/oauth2/code/casdoor`；`SESSION_COOKIE_SECURE` 是否已按 HTTPS 设置。

**CLI `clawhub` 报 404 / 无法发现注册表**
`curl https://skill.example.com/.well-known/clawhub.json` 应返回 `{"apiBase":"/api/v1"}`；同时确认 `registry/skill.md` 渲染时域名替换成功（无 `${SKILLHUB_PUBLIC_BASE_URL}` 字样残留）。

**上传技能包失败（413）**
确认 nginx `client_max_body_size 100M`（与整包上限一致）。

**scanner 不可用**
`curl http://127.0.0.1:8000/health`；server 对 scanner 有重试与超时（`SKILLHUB_SECURITY_SCANNER_*`），scanner 短暂不可用不会阻断 server 启动，但会延迟发布扫描。

**8080 被误暴露到公网**
安全组不放行即可；nginx 反代走本机回环，`server` 本身无需绑定 0.0.0.0 之外的地址（Spring Boot 默认全接口监听，靠防火墙收敛是单机部署的常规做法，也可以加 `SERVER_ADDRESS=127.0.0.1` 到 env 中收紧）。

---

> **维护提示**：本手册第 8 节的三个渲染动作复刻自 `web/docker-entrypoint.d/30-runtime-config.sh` 与 web 镜像构建步骤。上游若修改模板变量或 entrypoint 逻辑，请同步更新本文档。
