# MetaVid — Facebook / Instagram 视频下载站

粘贴 Facebook 或 Instagram 的视频链接，返回平台官方 CDN 的 MP4 直链。
**零登录态、零 Cookie、零凭证、不托管文件、不转码**——和 `x-video`（X/Twitter）、
`dy-video`（抖音/公众号）同一套架构，第三个平台适配。

**线上地址：https://meta-video.pages.dev** （2026-11-05 部署，生产环境实测通过）

## 解析链路（2026-11-05 本机实测，非推测）

两个平台都只需要服务端 `fetch`，不需要浏览器、不需要账号。这点和常见的
「Meta 必须真浏览器 + 登录态」结论不同，关键在请求头：

**Facebook**

| 请求 | 结果 |
|---|---|
| `GET https://www.facebook.com/watch/?v=647537299265662`（Chrome UA） | 200，HTML ~816 KB，含 `browser_native_hd_url` / `browser_native_sd_url` |
| `GET https://m.facebook.com/watch/?v=<id>&_rdr` | 200，同样含直链；`/reel/<id>` 直接访问返回 400，换成这个地址就正常 |
| `GET /plugins/video.php?href=<视频URL>` | 200，HTML 含 `hd_src` / `sd_src`（最干净的兜底源） |
| 直链 `Range: bytes=0-1023` | HTTP 206、`video/mp4`、文件头 `ftypisom` |

实现：从链接提取数字视频 ID → 优先请求 `m.facebook.com/watch/?v=<id>` →
正则抽 `browser_native_*` / `playable_url` / `progressive_url` →
失败再试原链接、插件页。`pfbid` 帖子会先跟随重定向拿真实地址。

**`fb.watch` / `fb.com` 短链（2026-11-05 线上实测修复）**

短链不能跟随。在 Cloudflare 出口，第一跳 302 到 `www.fb.watch/login/?next=...`，
之后每跳把上一跳地址再编码进 `next` 无限自嵌套（Chrome UA 与爬虫 UA 都一样），
跟随重定向只会耗尽跳数、报「链接跳转次数过多」。用预览分支的临时诊断端点抓到真实链路后改走：

| 请求 | 结果 |
|---|---|
| 跟随短链重定向 | 10 跳全是 302 到 `/login/`，没有终点 |
| `GET /plugins/video.php?href=<短链>` | 200，~239 KB HTML，含 `hd_src` 直链和 `videoId` |

所以短链**完全不请求 `fb.watch` 域名**，直接把原始短链作为 `href` 交给播放器插件页，
由 Facebook 自己解出视频 ID 与直链；拿到 ID 后再去 watch 页争取更高清档位，两路结果合并去重。
`safeGet` 另加了「同路径重复 3 次即判定循环」和 8 跳上限，避免类似情况拖死请求。
顺带的好处：修复后本机也能解析短链（本机连不上 `fb.watch`，但插件页域名可达）。

**Instagram**

这是本次最关键的发现：**普通 Chrome UA 拿不到数据，换成 Meta 爬虫白名单 UA 就能拿到**，
而且是稳定的，不是碰运气。三组各 3 次对照：

| 请求头组合 | 结果（3 次） |
|---|---|
| `facebookexternalhit/1.1` UA，无 Accept 头 | 200 / ~576 KB / **0 次**含 `video_versions` |
| `facebookexternalhit/1.1` UA + 完整 `Accept: text/html,...` | 200 / ~809 KB / **3 次全部**含 `video_versions` |
| 普通 Chrome UA + 完整 Accept | 200 / ~503 KB / **0 次**含（登录墙壳页） |

另一条通道是匿名 GraphQL：`POST https://www.instagram.com/api/graphql`
（`doc_id=27130156389949648`，先 GET 首页取 `lsd` token 与 `csrftoken`），
带全套浏览器头即可，实测 3/3 返回结构化 JSON：

```
data.xig_polaris_media.if_not_gated_logged_out.video_versions[]   // 多档 mp4
                                          .carousel_media[]       // 多图/多视频帖
```

直链 `Range` 请求同样 206 + `ftypisom`。实现里 GraphQL 作主路（字段清晰、
支持轮播帖），爬虫 UA 页面作兜底（防 doc_id 变更）。
`/?__a=1`、私有 API `media/shortcode/.../info`、`i.instagram.com` 三条老路实测均为 404，未采用。

## 架构

```
public/index.html          前端单页（内联 CSS）
public/app.js              前端逻辑（外置，配合 CSP script-src 'self'）
public/_headers            Cloudflare Pages 安全响应头
parse-core.mjs             解析核心（Node 与 Workers 通用，零 node: 内置依赖）
fb-health.mjs               Facebook 链路金丝雀
ig-health.mjs               Instagram 链路金丝雀
health.mjs                  双链路聚合（总体状态取最差）
server.mjs                  本地开发服务器（零依赖，Node 18+，默认 8791）
functions/api/parse.js      → /api/parse（含限流、失败自检联动）
functions/api/download.js   → /api/download（白名单流式代理）
functions/api/health.js     → /api/health
```

安全边界（沿用前两个站的审计结论）：

- `assertHost()` 严格按 hostname 白名单校验，`safeGet()` 每一跳重定向都重新校验，
  避免「链接里含 facebook.com 就进 FB 分支」这类 SSRF；
- `/api/download` 只放行 `*.fbcdn.net` / `*.cdninstagram.com` 的 https 直链，
  不落地、不缓存，文件名做字符清洗；
- 前端全程 `textContent`，外部字符串不进 `innerHTML`；下载地址只走同源代理；
- 每 IP 每分钟 20 次解析限流；API 不开 CORS。

## 本地运行

```bash
node server.mjs
# http://localhost:8791   （端口被占用时：PORT=9000 node server.mjs）
```

语法自检：`npm run check`（只做 `node --check`，不需要安装任何依赖）。

## 部署到 Cloudflare Pages

结构与前两个站一致，构建输出目录填 `public`，`functions/` 会被自动识别。

```powershell
npx --yes wrangler@4.156.2 pages project create meta-video --production-branch main
npx --yes wrangler@4.156.2 pages deploy public --project-name meta-video --branch main
```

需要 API Token 时向用户当面索取，只在当前会话用环境变量内联传入，**绝不写入任何文件**。
本机 `wrangler login` 的 OAuth 回调在非交互终端里起不来，别试。

项目已创建，以后更新只需在项目目录跑上面第二条 deploy 命令（域名不变）。

## 生产实测（2026-11-05）

解析结论最初来自本机出口，但**已在生产域名重新逐项验证**，不是从本地结果推断的：
Cloudflare Workers 出口与本机一致，Meta 当前未对数据中心 IP 额外设限。

| 项目 | 生产结果 |
|---|---|
| 首页 | 200，含 CSP 安全头 |
| `/api/health` | 200，`overall=ok`（facebook `ok/ok`、instagram `ok/ok`） |
| FB watch / reel / 整段分享文案 | 3/3 解析成功，各 2 档直链 |
| `fb.watch` 短链（带 `?` / 不带 / 整段文案内） | 3/3 成功，各 4 档直链 |
| IG reel / 三图轮播帖 | 2/2 成功（轮播帖返回 3 个媒体） |
| `/api/download` 双平台抽样 | 均 206 `video/mp4`，文件头 `ftypisom` |
| 伪装域名 SSRF / 下载白名单外 | 400 / 403，均拦截 |

上游策略随时可能变，`/api/health` 与失败时的 `diagnosis` 就是为这个准备的，
上线后建议保持监控，别把当前结果当永久契约。

## API

```
GET /api/parse?url=<链接或含链接的整段文本>
→ { code: 0, data: {
     platform, type, id, sourceUrl, title, author, cover,
     medias: [{ kind: 'video', cover, variants: [{ url, quality, width, height }] }]
   } }
→ 失败：{ error: "中文原因", code, hint?, diagnosis? }

GET /api/download?u=<直链>&filename=<保存名>
→ 流式代理下载（Content-Disposition 附件，支持 Range）

GET /api/health
→ { status: ok|degraded|down, facebook: {...}, instagram: {...}, checkedAt }
→ HTTP 200 / 503（down）
```

解析失败时若错误类型疑似链路故障，会自动跑一次对应平台的金丝雀，
`hint` 直接告诉你「这条内容的问题」还是「接口坏了」。

## 健康检查与监控

两条链路各用一条固定公开内容做端到端探测（可用 Pages 环境变量覆盖）：
`CANARY_FACEBOOK_URL`（默认 `watch/?v=647537299265662`）、
`CANARY_INSTAGRAM_URL`（默认 `reel/CDUMkliABpa/`）。

失败归因 `mode`：

| mode | 含义 | 应对 |
|---|---|---|
| `ok` | 正常 | — |
| `canary_invalid` | 金丝雀内容本身没了（degraded，HTTP 200） | 换一条金丝雀 |
| `canary_config` | 环境变量配置非法 | 检查变量值 |
| `upstream_unreachable` | 连不上平台 | 检查部署区域出口 |
| `upstream_auth_or_rate` | 403/429/5xx，被限流或封锁 | 降频、加缓存 |
| `schema_changed` | 能通但解析不出直链 | 改 `parse-core.mjs` |

上线后建议用 UptimeRobot 之类免费监控每 5–15 分钟打一次 `/api/health`，503 告警。

## 已知限制与风险

- **直链有时效**：URL 里 `oe=` 是过期时间戳，通常几小时。解析后尽快下载，
  过期重新解析即可。站点不缓存这些地址。
- **非官方接口**：页面字段、GraphQL `doc_id`、爬虫 UA 白名单都可能变。
  健康检查就是为这个准备的，别把它当稳定契约。
- **短链走插件页**：`fb.watch` / `fb.com` 依赖播放器插件页解出视频 ID；
  插件页改版时短链会先失效，普通长链不受影响。
- **受限内容无解**：私密账号、年龄/地区限制、仅登录可见的内容，匿名拿不到，
  会返回明确中文提示（跟 `x-video` 的敏感推文、`dy-video` 的视频号一样）。
- **代理流量**：`/api/download` 走 Functions 出站流量，重度使用需关注
  Cloudflare ToS 2.8 对非 HTML 内容代理的限制。若 CDN 直链在浏览器侧可直接下载，
  后续可改成直链优先、代理兜底，省掉这部分带宽。
- **合规**：仅用于自己发布或已获授权的内容；不存储用户解析记录（历史只在本机浏览器）。
