# 接入 Casdoor(OIDC)身份认证

> 让别的项目复用 SkillHub 同一个 Casdoor 实例作为 SSO IdP。本文按"你已经有一个跑起来的 Casdoor"为前提,描述接入方需要做哪些事。

## 1. Casdoor 是什么(快速回顾)

Casdoor 是一款开源的 OIDC 兼容身份认证平台(`https://casdoor.org/`)。它本身是一个标准的 OIDC provider,所谓"接入 Casdoor" = 接入标准 OIDC Authorization Code Flow + OIDC UserInfo。

具体走通的标准流程:
```
browser  ──▶ /oauth2/authorization/casdoor?returnTo=...
             (302)
              ▼
Casdoor  /login/oauth/authorize?...&redirect_uri=...&state=...
              ▼ (用户登录)
              ▼
              /login/oauth2/code/casdoor?code=...&state=...   ← 必须打到后端
              ▼
              换 code → access_token + id_token → 验签 → 拉 userinfo → 302 到 returnTo
```

SkillHub 实际跑的 Casdoor 实例: `http://sso.zhengdehr.com`(`application.yml:100-103`)。
本文以"接 SkillHub 的 Casdoor"为例,别的 Casdoor 实例把 `sso.zhengdehr.com` 换掉即可。

## 2. Casdoor admin 上要做什么(一次性配置)

登录 Casdoor admin → 完成下面 4 步,得到 4 个值。

### 2.1 创建应用

`Applications` → `Add`:
- `Name`: 你的项目名(例 `my-project`)
- `Organization`: 你的组织(例 `ZD`)
- `Redirect URLs`: **完整 callback URL,一行一个**。后面 §3 / §4 的 redirect_uri 必须**精确**包含在这里。例如:
  ```
  https://my-project.example.com/login/oauth2/code/casdoor
  https://my-project-staging.example.com/login/oauth2/code/casdoor
  http://localhost:8080/login/oauth2/code/casdoor
  ```
  ⚠️ 路径必须是 `/login/oauth2/code/casdoor`,不是 `/login/oauth2/code/{registrationId}`。这是 Spring Security 默认的 callback 路径。

- 勾上 **Enable OAuth2** + **Enable OIDC** 两个(否则 JWKS 端点不会暴露)。

### 2.2 拿到凭证

应用详情页会显示:
- `Client ID`(例 `cb49771321a69b21cef3`)
- `Client Secret`(例 `d2255a16b7cac98e31bd08d8fd8ff673675b29b5`)

⚠️ Client Secret 是机密,只在后端使用,**不要**进前端 bundle 或 git。

### 2.3 拿到证书(用于验签 id_token)

应用详情 → `Certs` 标签:
- 选 RSA(推荐)或 EC
- 记下 `kid`(例 `cert-built-in`)
- 没有这个 / OIDC discovery 没开 → **callback / login 端会报 "missing_signature_verifier" 401**

### 2.4 测试 JWT 端点

Casdoor 服务的 JWKS 端点(必须能访问,不能返回 SPA HTML):
```bash
curl -sS -o /dev/null -w "JWKS http=%{http_code} ct=%{content_type}\n" \
  "http://sso.zhengdehr.com/.well-known/jwks"
# 期望:200, application/json, 内容含 "keys":[ ... ]
```

如果返回的是 Casdoor SPA HTML,回到 §2.1 看 OIDC 是否启用。

## 3. 后端接入(Spring Boot 3.x + Spring Security)

### 3.1 Maven 依赖

`pom.xml`:
```xml
<dependencies>
  <dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-oauth2-client</artifactId>
  </dependency>
  <dependency>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-security</artifactId>
  </dependency>
</dependencies>
```

### 3.2 application.yml(完整可拷)

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          casdoor:
            # ★ 必须跟 Casdoor admin 里完全一致
            client-id: ${CASDOOR_CLIENT_ID:placeholder}
            client-secret: ${CASDOOR_CLIENT_SECRET:placeholder}
            scope:
              - openid
              - profile
              - email
            # ★ 必须精确匹配 Casdoor admin 的 Redirect URLs 里的一条
            # 这里用 env var 拼,env 没设就退到 yml 默认值
            redirect-uri: "${PUBLIC_BASE_URL:http://localhost:8080}/login/oauth2/code/casdoor"
            client-name: SSO
            authorization-grant-type: authorization_code
        provider:
          casdoor:
            # 4 个端点全部走 env,env 没设就用 yml 默认值(改你的 Casdoor 域名)
            authorization-uri: ${CASDOOR_SERVER_URL:http://sso.zhengdehr.com}/login/oauth/authorize
            token-uri: ${CASDOOR_SERVER_URL:http://sso.zhengdehr.com}/api/login/oauth/access_token
            user-info-uri: ${CASDOOR_SERVER_URL:http://sso.zhengdehr.com}/api/userinfo
            # ★ 关键,没有这个 callback 会 401 报 "missing_signature_verifier"
            jwk-set-uri: ${CASDOOR_SERVER_URL:http://sso.zhengdehr.com}/.well-known/jwks
            user-name-attribute: sub   # 用 OIDC 的 sub 作 principal name
```

环境变量清单(部署时设):
| 变量 | 说明 |
|------|------|
| `CASDOOR_SERVER_URL` | Casdoor 基础 URL,例 `http://sso.zhengdehr.com`(注意 scheme,要跟 Casdoor 实际一致) |
| `CASDOOR_CLIENT_ID` | §2.2 拿到的 Client ID |
| `CASDOOR_CLIENT_SECRET` | §2.2 拿到的 Client Secret |
| `PUBLIC_BASE_URL` | 你后端的公网入口,例 `https://my-project.example.com` —— 用于拼 redirect_uri |

### 3.3 SecurityConfig(Java)

```java
package com.example.config;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;

@Configuration
public class SecurityConfig {

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http) throws Exception {
        http
            .authorizeHttpRequests(authz -> authz
                // 你的公开端点(health、首页、登录页、注册页等)
                .requestMatchers("/", "/login", "/register", "/api/v1/health").permitAll()
                .anyRequest().authenticated()
            )
            .oauth2Login(oauth2 -> oauth2
                .loginPage("/login")                          // 自定义登录页(SPA 用)
                .defaultSuccessUrl("/dashboard", true)        // 没 returnTo 时的兜底
                // 需要更复杂的 returnTo / 跨域重定向,把 defaultSuccessUrl 换成
                // .successHandler(yourCustomSuccessHandler)
            )
            .sessionManagement(sm -> sm.sessionCreationPolicy(SessionCreationPolicy.IF_REQUIRED));
        return http.build();
    }
}
```

**关键路径**:
- `GET /oauth2/authorization/casdoor` — Spring Security 自动暴露,触发跳转
- `GET /login/oauth2/code/casdoor` — Spring Security 自动暴露,接收 callback

不要去重写它俩的 controller,直接用 Spring Security 默认的就行。

### 3.4 拿到 OIDC user 后做的事

Spring Security 在 callback 成功后会把 `OidcUser`(或 `OAuth2User`)放进 SecurityContext。常见需求:

```java
@AuthenticationPrincipal OidcUser user;       // 直接拿到
@GetMapping("/api/v1/me")
public Map<String, Object> me(@AuthenticationPrincipal OidcUser user) {
    return Map.of(
        "id", user.getSubject(),
        "email", user.getEmail(),
        "name", user.getFullName(),
        "avatar", user.getAttribute("avatar"),
        // Casdoor 特有的字段:
        "phone", user.getAttribute("phone"),
        "displayName", user.getAttribute("displayName")
    );
}
```

如果想跟 SkillHub 一样把 OIDC claims 映射到自己的 domain object,实现 `OAuth2UserService<OidcUserRequest, OidcUser>`:

```java
@Component
public class MyOidcUserService implements OAuth2UserService<OidcUserRequest, OidcUser> {
    @Override
    public OidcUser loadUser(OidcUserRequest req) throws OAuth2AuthenticationException {
        // 1. 调默认的 OidcUserService 拿标准 OIDC user
        OidcUser defaultUser = new OidcUserService().loadUser(req);
        // 2. 拉一遍 Casdoor userinfo 拿额外字段(可选,标准 OIDC 走 user-info-uri 也会带)
        // 3. 你的业务逻辑:自动 provision 用户、合并账号等
        MyPrincipal p = new MyPrincipal(
            defaultUser.getSubject(),
            defaultUser.getEmail(),
            defaultUser.getAttribute("displayName")
        );
        return new OidcUser(p, defaultUser.getAuthorities(), defaultUser.getIdToken(), defaultUser.getUserInfo());
    }
}
```

注册到 SecurityConfig:
```java
.oauth2Login(oauth2 -> oauth2
    .userInfoEndpoint(uie -> uie.oidcUserService(myOidcUserService))
)
```

### 3.5 Success handler:让登录后回到用户原本想去的页面

SkillHub 的版本(`OAuth2LoginSuccessHandler.java`):用户从 `/dashboard/publish` 点 SSO → 跳到 `/oauth2/authorization/casdoor?returnTo=/dashboard/publish` → Casdoor 登录 → 回调到 `/login/oauth2/code/casdoor?code=...&state=...` → Spring Security 触发 success handler → 从 session 读 returnTo → 302 回 SPA。

最小版 Java:
```java
@Component
public class MySuccessHandler extends SimpleUrlAuthenticationSuccessHandler {
    @Override
    public void onAuthenticationSuccess(HttpServletRequest req, HttpServletResponse res,
                                        Authentication auth) throws IOException {
        // 从 session 里拿之前 rememberReturnTo 存的 returnTo
        String returnTo = (String) req.getSession().getAttribute("oauth2_returnTo");
        // 兜底,防 /login 自循环
        if ("/login".equals(returnTo)) returnTo = null;
        getRedirectStrategy().sendRedirect(req, res,
            returnTo != null ? returnTo : getDefaultTargetUrl());
    }
}
```

## 4. 前端接入(React + Vite SPA)

### 4.1 不要在前端存 client_secret

OIDC Authorization Code Flow 的精髓:**secret 只在后端,前端不参与**。前端唯一要做的事是浏览器导航到 `/oauth2/authorization/casdoor?returnTo=...`。

### 4.2 路由守卫(SkillHub 版本,见 `web/src/shared/lib/auth-route.ts`)

```ts
// web/src/shared/lib/auth-route.ts
const SSO_REGISTRATION_ID = 'casdoor'   // 跟 yml 里 registration id 一致
const SSO_ENTRY_PATH = `/oauth2/authorization/${SSO_REGISTRATION_ID}`

export function createRequireAuth(getCurrentUser: () => Promise<unknown>) {
  return async function requireAuth({ location }) {
    const user = await getCurrentUser()
    if (!user) {
      const returnTo = encodeURIComponent(location.pathname + (location.search ?? '') + (location.hash ?? ''))
      // 整页跳转,不要 SPA 内部 navigate,否则 Spring Security 拿不到正确 Host
      window.location.replace(`${SSO_ENTRY_PATH}?returnTo=${returnTo}`)
      return new Promise<never>(() => {})   // hang,不让 router 继续走
    }
    return { user }
  }
}
```

注册到路由:
```ts
// web/src/app/router.tsx (TanStack Router 风格)
const requireAuth = createRequireAuth(getCurrentUser)

const protectedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'dashboard',
  beforeLoad: requireAuth,
  component: DashboardPage,
})
```

### 4.3 拿当前用户

后端提供 `/api/v1/auth/me`(或 `/me` 任意名字):
```java
@RestController
@RequestMapping("/api/v1/auth")
public class AuthController {
    @GetMapping("/me")
    public Map<String, Object> me(@AuthenticationPrincipal OidcUser user) {
        if (user == null) return null;
        return Map.of("id", user.getSubject(), "email", user.getEmail());
    }
}
```

Spring Security 在 session cookie 还在的时候自动注入 `OidcUser`,前端无感知。

### 4.4 Vite proxy(本地 dev)

后端在 :8080,前端在 :3000,前端要 proxy 这些路径:

```ts
// web/vite.config.ts
server: {
  proxy: {
    '/api':           { target: 'http://localhost:8080', changeOrigin: true },
    '/oauth2':        { target: 'http://localhost:8080', changeOrigin: true },
    '/login/oauth2':  { target: 'http://localhost:8080', changeOrigin: true },
  }
}
```

⚠️ **`/login/oauth2` 必须 proxy**,否则 Casdoor 推回 callback 时,前端 SPA 兜底路由会吃掉它,后端永远收不到 code。

## 5. nginx 配置(生产)

跟本地 dev 同结构,只是指向真域名。完整示例见 `docs/devops/routing-and-nginx.md`,跟 OIDC 相关的几个:

```nginx
location /api/ {
    proxy_pass http://skillhub_backend;
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host  $host;   # ★ Spring 需要这个认反代
}

location /oauth2/ {
    proxy_pass http://skillhub_backend;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /login/oauth2/ {                    # ★ 跟 /oauth2/ 平级,不要并到 SPA fallback
    proxy_pass http://skillhub_backend;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}

# SPA fallback 在最后
location / {
    try_files $uri $uri/ /index.html;
}
```

**必传 3 个 header**: `X-Forwarded-Proto`、`X-Forwarded-Host`、`Host`。少一个,Spring 会认不出反向代理,生成器怪。

## 6. 端到端验证清单

部署完挨个跑:

```bash
# 1. 健康
curl -sf https://my-project.example.com/actuator/health && echo UP

# 2. authorize URL 拼装正确(client_id 不是 placeholder,redirect_uri 跟 Casdoor 白名单一致)
curl -sI 'https://my-project.example.com/oauth2/authorization/casdoor?returnTo=/dashboard' | grep -i ^location

# 3. JWKS 端点活着
curl -sf 'http://sso.zhengdehr.com/.well-known/jwks' | jq '.keys[0].kid'

# 4. 走一遍完整流程:浏览器点 SSO → Casdoor 登录 → 回到 /dashboard
#   验证 Set-Cookie: SESSION=... 这一行在 callback 的响应头里

# 5. /me 在已登录态下返回用户
curl -sf -b cookies.txt https://my-project.example.com/api/v1/auth/me

# 6. SPA 嵌套路由刷新不 404(否则 SDK 中间件登录返回 404 会让你以为 SSO 失败)
curl -sI https://my-project.example.com/dashboard | head -3
```

## 7. 常见坑(踩过的)

### 7.1 client_id=placeholder
**症状**:authorize URL 里 `client_id=placeholder`,Casdoor 直接报错。
**原因**:`CASDOOR_CLIENT_ID` env var 没传进 Java 进程。
**排查**:`strings /proc/$PID/environ | grep CASDOOR_CLIENT_ID`,如果没设,Spring 用 yml 默认值 `placeholder`。

### 7.2 callback 401 "missing_signature_verifier"
**症状**:Casdoor 登录成功,回调到 `/login/oauth2/code/casdoor` 但 Spring 返回 401,日志里有 "Couldn't retrieve remote JWK set"。
**原因**:`jwk-set-uri` 端点拿不到公钥。
**排查**:`curl http://sso.zhengdehr.com/.well-known/jwks` 看是否 200 + JSON,如果 200 但内容是 Casdoor SPA HTML,说明 OIDC 没启用。

### 7.3 登录成功后浏览器停在 /login 而不是 /dashboard
**症状**:用户已登录但落回登录页。
**原因**:success handler 把 returnTo 设成 `/login`(自指循环),或者 nginx 把 `/login/oauth2/code/*` 当 SPA 路由处理。
**排查**:
- `curl -sI 'https://my-project.example.com/login/oauth2/code/casdoor?code=fake&state=fake'` 看响应码(应 401 而不是 404 / index.html)
- 在 success handler 里加 guard:`if ("/login".equals(returnTo)) returnTo = null;`

### 7.4 Set-Cookie: SESSION 不出现
**症状**:浏览器跟 backend 完全没 session,刷新页面就掉登录。
**原因**:OAuth2 success handler 只往 session attribute 写了 platformPrincipal,没显式持久化 SecurityContext,Spring Session(Redis 模式)收不到 Set-Cookie 信号。
**修法**:在 `onAuthenticationSuccess` 里显式调用:
```java
new HttpSessionSecurityContextRepository().saveContext(
    SecurityContextHolder.getContext(), request, response);
```

### 7.5 `returnTo` 拼出 `//dashboard` 双斜杠
**症状**:302 Location 形如 `http://host//dashboard`,浏览器 404。
**原因**:`publicBaseUrl` 末尾带 `/`,拼接 returnTo 时没剥掉。
**修法**(任一):
- 配 `PUBLIC_BASE_URL` 时不加尾 `/`(推荐)
- 或者在 success handler 里 `if (base.endsWith("/")) base = base.substring(0, base.length() - 1);`

### 7.6 Casdoor admin 改了 Redirect URL 但前端报 redirect_uri mismatch
**症状**:Casdoor 拒绝回调,Spring 拿到错误 state。
**原因**:Casdoor 应用的 Redirect URLs 白名单没改,或者跟 yml 里 redirect_uri 拼出来的不一致。
**注意**:Casdoor 的匹配是**精确字符串匹配**,不是前缀匹配。`https://my-project.example.com/login/oauth2/code/casdoor` 和 `https://my-project.example.com/login/oauth2/code/casdoor/`(尾 `/`)在 Casdoor 看来是**两个不同的 URL**。

### 7.7 nginx 没传 `X-Forwarded-Proto`,Spring 把 https 看成 http
**症状**:生产环境部署 HTTPS,但 Spring 生成的 redirect_uri 是 `http://...`,Cookie `Secure` 标志不设,浏览器不发 Cookie。
**修法**:nginx `proxy_set_header X-Forwarded-Proto $scheme;` + Spring `server.forward-headers-strategy: framework`(已经在 SkillHub yml 里设了)。

## 8. 必需的 4 个值速查

| 名字 | 哪里来 | 在哪儿用 |
|------|--------|---------|
| Casdoor 域名 | Casdoor admin 部署地址 | env `CASDOOR_SERVER_URL` |
| Client ID | Casdoor 应用详情 | env `CASDOOR_CLIENT_ID`(后端) |
| Client Secret | Casdoor 应用详情 | env `CASDOOR_CLIENT_SECRET`(后端,**绝不进前端**) |
| Public Base URL | 你的服务公网入口 | env `PUBLIC_BASE_URL`(后端拼 redirect_uri) |

四个值各归各,Secret 只在后端,其它三个可以同时在 yml 注释里写默认值。

## 9. 参考实现

完整能用的 Spring Boot + React + Casdoor 集成见 SkillHub 仓库:
- 后端配置: `server/skillhub-app/src/main/resources/application.yml:50-104`
- 后端 security config: `server/skillhub-auth/src/main/java/com/iflytek/skillhub/auth/config/SecurityConfig.java`
- 后端 success handler: `server/skillhub-auth/src/main/java/com/iflytek/skillhub/auth/oauth/OAuth2LoginSuccessHandler.java`
- 后端 claims extractor: `server/skillhub-auth/src/main/java/com/iflytek/skillhub/auth/oauth/CasdoorClaimsExtractor.java`
- 前端 SSO 入口: `web/src/shared/lib/auth-route.ts`
- 前端 Vite proxy: `web/vite.config.ts`
- nginx 模板: `web/nginx.conf.template`
- nginx 路由总览: `docs/devops/routing-and-nginx.md`