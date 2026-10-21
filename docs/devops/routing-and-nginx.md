# 路由划分与 nginx 配置参考

> 本文档列出 SkillHub 前端 / 后端所有的对外路径,以及生产环境 nginx 该如何反代。
> 与 `web/nginx.conf.template`(镜像内置)+ `web/Dockerfile` 的配置保持一致 —— 服务端按这个
> 模板落地即可,路径前缀完全对齐,改一个地方记得同步另一个地方。

---

## 1 总体拓扑

```
┌──────────────────────────┐
│ Browser / CLI (外部用户) │
└──────────┬───────────────┘
           │
           ▼
┌──────────────────────────┐
│  nginx (前端镜像 :80)    │   ◄── 本文重点
└──────┬───────────────┬───┘
       │ /api/*        │ /assets/*, /
       │ /oauth2/*     │
       │ /login/oauth2/*
       │ /.well-known/*
       ▼               ▼
┌──────────────────┐  ┌────────────────────┐
│ Spring Boot :8080│  │ 静态资源 (React   │
│  (skillhub-app)  │  │  build 产物)       │
└──┬──────┬────────┘  └────────────────────┘
   ▼      ▼
 Postgres  Redis
```

**核心原则**:
- 静态前端构建产物由 nginx 自己 serve(`/`、`/assets/*`、`/registry/skill.md`、`/runtime-config.js`)
- 所有 `/api/*`、`/oauth2/*`、`/login/oauth2/*`、`/.well-known/*` 反代到 Spring Boot
- 其余路径 fallback 到 `index.html`(SPA 路由)

---

## 2 后端对外路径(必须反代到 Spring Boot)

> 来源:`server/skillhub-app/src/main/java/**/controller/**/*.java` +
> `server/skillhub-auth/.../RouteSecurityPolicyRegistry.java`(声明公开的路径)
> Spring Security 全部 filter 都通过 Spring Boot 的 dispatcher servlet,直接交给 nginx 反代即可,
> 无需在 nginx 层做权限判断。

### 2.1 应用 API

| 路径前缀 | 控制器 | 用途 | 是否需要鉴权 |
|---------|--------|------|-------------|
| `/api/v1/auth/local/**` | `LocalAuthController` | 本地账密登录 | 公开 |
| `/api/v1/auth/oauth/**`、`/api/v1/auth/oauth2/**` | `AuthController` | OAuth2 / OIDC 信息(providers、methods、me、session-bootstrap、direct-login、device) | 公开为主,`me` 公开 |
| `/api/v1/auth/device/**` | `DeviceAuthController` | Device Flow 走 CLI | 公开 |
| `/api/v1/tokens/**` | `TokenController` | 个人 API Token 管理 | 鉴权 |
| `/api/v1/user/profile/**` | `UserProfileController` | 当前用户 profile | 鉴权 |
| `/api/v1/skills/**`、`/api/web/skills/**` | `SkillController`、`SkillLifecycleController`、`SkillPublishController`、`SkillDeleteController`、`SkillSearchController`、`SkillLifecycleDeleteController`、`SkillRatingController`、`SkillStarController`、`SkillSubscriptionController`、`SkillReportController`、`SkillTagController`、`SkillLabelController` | Skill CRUD / 搜索 / 评分 / Star / 订阅 / 上报 / Tag / Label | 部分公开(详见 §2.5) |
| `/api/v1/skills/{skillId}/versions/{versionId}/security-audit` | `SecurityAuditController` | 安全审计结果 | 鉴权 |
| `/api/v1/notifications/**`、`/api/web/notifications/**` | `NotificationController` | 通知 CRUD | 鉴权(`/sse` 见 §2.3) |
| `/api/v1/notification-preferences/**`、`/api/web/notification-preferences/**` | `NotificationPreferenceController` | 通知偏好 | 鉴权 |
| `/api/v1/me/**`、`/api/web/me/**` | `MeController` | 当前用户 / 我的命名空间 | 鉴权 |
| `/api/v1/namespace/**`、`/api/web/namespace/**` | `NamespaceController` | 命名空间 CRUD | 鉴权 |
| `/api/v1/review/**`、`/api/web/review/**` | `ReviewController` | 审核流 | 鉴权 |
| `/api/v1/promotion/**`、`/api/web/promotion/**` | `PromotionController` | 推广位 | 鉴权 |
| `/api/v1/governance/**`、`/api/web/governance/**` | `GovernanceController` | 治理叠加层 | 鉴权 |
| `/api/v1/labels/**`、`/api/web/labels/**` | `LabelController` | 标签定义 | 鉴权 |
| `/api/v1/admin/**` | `admin/*` 9 个 controller | 管理员后台(用户、审计日志、Skill、Profile 审核、Skill 报告、搜索、Labels) | 鉴权 + `@PreAuthorize` |
| `/api/v1/account/merge/**` | `AccountMergeController` | 账号合并 | 鉴权 |
| `/api/v1/device/**` | `DeviceAuthWebController` | Device Flow Web 端 | 部分公开 |
| `/api/cli/v1/auth/**` | `CliAuthController` | CLI OAuth Device Flow | 公开 |
| `/api/cli/v1/skills/**` | `CliSkillController` | CLI 调用的 Skill API(走 API Token) | 鉴权(API Token) |
| `/api/v1/health` | `HealthController` | 应用健康检查 | 公开 |
| `/api/v1/search` | `SkillSearchController` | 搜索 | 公开 |
| `/api/v1/resolve/**` | `SkillController` | 名字解析 | 公开 |
| `/api/v1/check` | `AuthController` | token 校验 | 公开 |
| `/api/v1`(`ClawHubCompatController`) | `ClawHubCompatController` | ClawHub 兼容端点 | 混合 |

### 2.2 OAuth2 流程路径(Spring Security 内置)

| 路径 | 用途 | 备注 |
|------|------|------|
| `/oauth2/authorization/{registrationId}` | OAuth2 授权入口(注册 ID,例如 `casdoor`、`github`) | SPA 通过 Vite proxy 或 nginx 反代到这里 |
| `/login/oauth2/code/{registrationId}` | OAuth2 回调(code 换 token) | Casdoor 配的 `redirect_uri` 必须等于 `${SKILLHUB_PUBLIC_BASE_URL}/login/oauth2/code/casdoor`(或同等完整 URL) |
| `/login` | Spring Security 默认登录页(自定义登录页禁用后会 fallback 至此) | 一般不走这里;SPA 自己渲染登录页 |

> **关键**:`/login/oauth2/code/*` 必须反代到后端,**不要**让 nginx 用 `try_files $uri /index.html`
> 处理 —— 否则 Casdoor 回调会被 SPA 吃掉,Spring 永远收不到 code。

### 2.3 SSE / 长连接

| 路径 | 用途 | nginx 注意事项 |
|------|------|--------------|
| `/api/v1/notifications/sse`、`/api/web/notifications/sse` | `text/event-stream` 通知推送 | 需要 `proxy_buffering off;`、`proxy_read_timeout 1h;`、`proxy_set_header Connection '';` 否则会被 nginx 当成普通 HTTP 缓冲掉 |

### 2.4 兼容端点(`/.well-known/*`)

| 路径 | 用途 |
|------|------|
| `/.well-known/clawhub.json` | ClawHub 客户端发现 API base |
| `/.well-known/appspecific/com.chrome.devtools.json` | Chrome devtools 自取(被 Spring 404,但 nginx 反代是必须的,否则 Spring 抛 500) |

### 2.5 公开端点汇总(`RouteSecurityPolicyRegistry`)

以下路径是 Spring Security 配置中明确 `permitAll` 的,无需登录即可访问:

```
/api/v1/health
/api/v1/search
/api/v1/resolve/**
/api/v1/download/**
/api/v1/auth/providers
/api/v1/auth/methods
/api/v1/auth/me
/api/v1/auth/session/bootstrap
/api/v1/auth/direct/login
/api/v1/auth/local/**
/api/v1/auth/device/**
/api/v1/check
/actuator/health
/v3/api-docs/**
/swagger-ui/**

GET  /api/v1/skills
GET  /api/v1/skills/*/*
GET  /api/v1/skills/*/*/versions
GET  /api/v1/skills/*/*/versions/*
GET  /api/v1/skills/*/*/download
GET  /api/v1/skills/*/*/versions/*/download
GET  /api/v1/skills/*/*/versions/*/files
GET  /api/v1/skills/*/*/versions/*/file
GET  /api/v1/skills/*/*/resolve
GET  /api/v1/skills/*/*/tags
GET  /api/v1/skills/*/*/labels
GET  /api/v1/skills/*/*/tags/*/download
GET  /api/v1/skills/*/*/tags/*/files
GET  /api/v1/skills/*/*/tags/*/file
```

(完整定义见 `server/skillhub-auth/src/main/java/com/iflytek/skillhub/auth/policy/RouteSecurityPolicyRegistry.java`)

### 2.6 Spring Boot 内置路径

| 路径 | 用途 |
|------|------|
| `/actuator/health`、`/actuator/info` | 健康检查(只暴露了这两个,见 `application.yml` line 240) |
| `/error` | Spring Boot 错误页 |

---

## 3 前端路由(由 nginx 自己 serve,fallback 到 index.html)

> 来源:`web/src/app/router.tsx`(TanStack Router 文件式路由)+ `web/src/pages/**`。

| 路由 | 页面 | 鉴权 |
|------|------|------|
| `/` | 首页(Landing) | 公开 |
| `/skills` | 公开 Skill 列表 | 公开 |
| `/search` | 搜索 | 公开 |
| `/space/{namespace}` | 命名空间主页 | 公开 |
| `/space/{namespace}/{slug}` | Skill 详情 | 公开 |
| `/space/{namespace}/{slug}/compare` | Skill 版本对比 | 公开 |
| `/login` | 登录页 | 公开 |
| `/register` | 注册页 | 公开 |
| `/reset-password` | 重置密码 | 公开 |
| `/cli/auth` | CLI Device Flow 验证页 | 公开 |
| `/privacy`、`/terms` | 法务页 | 公开 |
| `/dashboard` | 总览(已登录) | 鉴权(SPA 端 guard) |
| `/dashboard/skills` | 我管理的 Skill | 鉴权 |
| `/dashboard/publish` | 发布 Skill | 鉴权 |
| `/dashboard/namespaces` | 我管理的命名空间 | 鉴权 |
| `/dashboard/namespaces/{slug}/members` | 命名空间成员 | 鉴权 |
| `/dashboard/namespaces/{slug}/reviews` | 命名空间审核 | 鉴权 |
| `/dashboard/governance` | 治理 | 鉴权 |
| `/dashboard/reviews` | 审核中心 | 鉴权 |
| `/dashboard/reviews/{id}` | 审核详情 | 鉴权 |
| `/dashboard/namespaces/{slug}/reviews/{id}` | 命名空间审核详情 | 鉴权 |
| `/dashboard/reports` | Skill 报告 | 鉴权 |
| `/dashboard/promotions` | 推广 | 鉴权 |
| `/dashboard/stars` | 我 Star 的 Skill | 鉴权 |
| `/dashboard/subscriptions` | 我订阅的 Skill | 鉴权 |
| `/dashboard/notifications` | 通知列表 | 鉴权 |
| `/dashboard/tokens` | API Token 管理 | 鉴权 |
| `/settings/security`、`/settings/profile` | 个人设置 | 鉴权 |
| `/admin/*` | 管理员后台(子路由由 `/dashboard` 复用) | 鉴权 + 角色 |

### 静态资源

| 路径 | 用途 | 缓存策略 |
|------|------|---------|
| `/assets/*` | Vite 输出的 hash 文件名资源 | 1 年 `Cache-Control: public, immutable` |
| `/registry/skill.md` | Skill 元数据模板(纯文本) | 强制 `text/plain`、`inline`、防 MIME 嗅探 |
| `/runtime-config.js` | 运行时环境变量(由容器 entrypoint 写入) | `no-store` |
| 其他 `/...` | SPA fallback 到 `index.html` | 不缓存 |

---

## 4 nginx 配置模板(直接拷走用)

> 与 `web/nginx.conf.template` 对齐,变量替换为 nginx 原生 `${var}` 写法,
> 不依赖 docker entrypoint。如果你不用容器、用裸 nginx,这一份就够了。

```nginx
# /etc/nginx/conf.d/skillhub.conf

# 上游(Spring Boot)
upstream skillhub_backend {
    server 127.0.0.1:8080;
    keepalive 32;
}

server {
    listen 80;
    listen [::]:80;
    server_name _;

    # 可选 HTTPS 段(建议加,Spring Security 的 OAuth2 state cookie 强制 Secure 时需要)
    # listen 443 ssl http2;
    # ssl_certificate     /etc/nginx/ssl/skillhub.crt;
    # ssl_certificate_key /etc/nginx/ssl/skillhub.key;

    root /usr/share/nginx/html;       # Vite build 产物 (web/dist)
    index index.html;

    client_max_body_size 100M;        # Skill 包上传上限,与 application.yml 一致

    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml;
    gzip_min_length 1000;

    # ---- 静态资源:长期 hash 缓存 ----
    location /assets/ {
        expires 1y;
        add_header Cache-Control "public, immutable";
        try_files $uri =404;
    }

    # ---- Skill 元数据模板 ----
    location = /registry/skill.md {
        default_type text/plain;
        add_header Content-Disposition "inline";
        add_header X-Content-Type-Options "nosniff";
        try_files $uri =404;
    }

    # ---- 运行时配置(总是最新的) ----
    location = /runtime-config.js {
        add_header Cache-Control "no-store";
        try_files $uri =404;
    }

    # ---- 后端 API ----
    location /api/ {
        proxy_pass http://skillhub_backend;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host  $host;
        proxy_redirect off;
        proxy_read_timeout 60s;

        # SSE 通知流 —— 必须关掉缓冲,否则实时通知会被 nginx 卡住
        location ~ ^/api/(v1|web)/notifications/sse$ {
            proxy_pass http://skillhub_backend;
            proxy_http_version 1.1;
            proxy_buffering off;
            proxy_cache off;
            proxy_read_timeout 1h;
            proxy_set_header Connection '';
            proxy_set_header Host              $host;
            proxy_set_header X-Real-IP         $remote_addr;
            proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $scheme;
        }
    }

    # ---- OAuth2 授权入口 ----
    location /oauth2/ {
        proxy_pass http://skillhub_backend;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_redirect off;
    }

    # ---- OAuth2 回调(关键:Casdoor 推到这里,必须给后端) ----
    location /login/oauth2/ {
        proxy_pass http://skillhub_backend;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_redirect off;
    }

    # ---- Well-Known 兼容端点(ClawHub 等) ----
    location /.well-known/ {
        proxy_pass http://skillhub_backend;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_redirect off;
    }

    # ---- SPA fallback ----
    location / {
        try_files $uri $uri/ /index.html;
    }

    # ---- nginx 自检(供 docker HEALTHCHECK 等) ----
    location = /nginx-health {
        access_log off;
        return 200 "ok\n";
        add_header Content-Type text/plain;
    }
}
```

---

## 5 上游配置一致性要求

| 来源 | 必须同步的值 |
|------|-------------|
| `.env` (gitignored,本地) | `SKILLHUB_PUBLIC_BASE_URL` = 用户浏览器实际访问的根 URL(例如 `https://skillhub.example.com/`),无尾斜杠会避免 Java 拼接 `//` |
| `application.yml` 的 `redirect-uri` | = `${SKILLHUB_PUBLIC_BASE_URL}/login/oauth2/code/casdoor` |
| Casdoor admin 后台 application 配的 redirect URI | 必须**完全等于**上面那条(协议 + host + port + path) |
| `application.yml` 的 `server.servlet.session.cookie.secure` | 如果 nginx 终结 HTTPS,这里建议 `true`(否则 cookie 在 https 下也走 http,降级) |
| `application.yml` 的 `server.forward-headers-strategy: framework` | 已经设了,nginx 必须传 `X-Forwarded-Proto`、`X-Forwarded-Host`,Spring 才会认反向代理 |

---

## 6 验证清单

部署完 nginx 后逐项验证:

```bash
# 1. 静态首页
curl -sI https://skillhub.example.com/ | head -3
# 期望: 200, Content-Type: text/html

# 2. 后端 health
curl -sI https://skillhub.example.com/actuator/health
# 期望: 200, Status: UP (代理后无状态泄漏)

# 3. OAuth2 authorize URL 拼装正确
curl -sI 'https://skillhub.example.com/oauth2/authorization/casdoor?returnTo=/dashboard'
# 期望: 302 Location 指向 Casdoor,client_id 非 placeholder

# 4. SPA 嵌套路由刷新不 404
curl -sI https://skillhub.example.com/dashboard
# 期望: 200, Content-Type: text/html(SPA fallback)

# 5. SSE 长连接能维持
curl -N -H "Cookie: SESSION=..." https://skillhub.example.com/api/v1/notifications/sse
# 期望: 流式输出,不会立刻 EOF
```

---

## 7 变更历史

- 本文档与 `web/nginx.conf.template` 必须同步:改路径前缀、改代理、改缓存策略都要双写
- 改后端 controller 时,记得在 §2 表格里加一行
- 改前端路由时,在 §3 表格里加一行;`/dashboard/*` 等鉴权页只在 SPA 层 guard,nignx 不需要特殊处理