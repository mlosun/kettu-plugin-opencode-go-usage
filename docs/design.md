# OpenCode Go 用量插件 · 设计

## 为什么

Kettu 原生「用量」页的 Go 额度卡片只在 OpenCode Agent 里读（跑 `opencode api get /api/integration`，依赖本机 OpenCode CLI），
主力用其他 Agent（如 pi-agent）接 OpenCode Go 时那张卡片是空的。本插件拿一把 OpenCode Console 个人 API key 直接读额度接口，不装任何 CLI；
同时通过 Kettu 0.1.87+ 的 `quotaSource` 机制把同一份三个窗口的额度送到 Kettu 原生「用量 › 套餐额度」与侧边栏额度环。

## 数据

`GET https://opencode.ai/zen/go/v1/usage`，`Authorization: Bearer <key>`。key 只存在插件的 secret 设置（系统钥匙串），
不写进 `storage`、不进日志、不进错误文案。响应读 `usage.rolling / weekly / monthly` 各带的 `percent`、`status`、`resetsAt`
（unix 秒、unix 毫秒、RFC 3339 字符串都吃得下）。

## 界面

两个 `list` 视图共用同一份数据：`usage`（`pane: true`，会话侧边面板）、`usage-page`（`page: true`，插件自己的页面）。
三行 = 5 小时 / 每周 / 每月：标题、徽标、副标题 `时间 55% · 重置还剩 2 小时 15 分`、行末 `用量 12%`。
刷新用 Kettu 视图右上角自带的按钮（每次打开或刷新都真查接口）。插件名下另有一行 `月额度 37%`。

另外通过 `quotaSource` 向 Kettu 原生「用量 › 套餐额度」与侧边栏额度环提供一张 `opencode-go` 卡片：
三条 limit 对应 `rolling` / `weekly` / `monthly` 三个窗口，`observedAt` 用快照时间；hook 失败不抛错，
有缓存回 `state: 'stale'`（沿用缓存 limits 与缓存时间），无缓存回 `state: 'error'`（`limits: []`，`observedAt` 用请求时间）。
`minRefreshSeconds: 300`，宿主最多每 5 分钟轮询一次，`quota.read` 硬超时 10 秒（现有 `network.fetch` 8 秒超时够用）。

刻意没有的东西：详情视图、Search 动作、agent 工具、外部链接、自己的刷新按钮。
插件跟 agent 无关，所以连 `tools` 权限都不申请——「出现在哪」里才不会多出「智能体」那一行。
也没有申请 `providers.read`：不关联模型服务商路由、不弹会话里的 limit 提示；本机若同时在用 OpenCode 智能体自带的额度卡，
两张卡可能并存显示（暂不做跨来源去重）。

## 口径

- 时间进度 = 窗口已过时间 ÷ 窗口长度。窗口长度：`rolling` 5 小时、`weekly` 7 天、
  `monthly` 从 `resetsAt` 往前推一个日历月（重置于 29–31 号时起点夹到上月最后一天，算不出退回 30 天）。
- `resetsAt` 已过期 → 时间进度 100%；缺失 → `时间 —`。
- 徽标：用量 ≥ 80% 预警；≥ 100% 或接口 `status` 不是 `ok`/`warning` 已用尽；否则正常。
- 原生卡片 limit 的 `state` 与徽标同口径映射：`danger` → `reached`、`warning` → `warning`、其余 `ok`。
- 失败不抛错：有上一次成功结果就退回它并加 `· 上次查询 3 分钟前`（原生卡片标 `stale`），没有就显示空状态和下面那句文案
  （原生卡片也回 `error` 卡而不是抛错）。

## 错误文案

| 情况 | 文案 |
| ------ | ------ |
| 没填 key | 还没填 API key，请到插件设置里粘一个 |
| 401 | API key 不对，请到插件设置里改 |
| 403 | 这个 key 没有 OpenCode Go 订阅 |
| 其他非 200 | 接口返回 HTTP `<状态码>`，稍后再试 |
| 响应不是预期 JSON 或没有窗口 | 用量接口返回的内容看不懂 |
| 断网 / 超时 | 查不到用量，稍后再试 |

## 平台约束（上面这些选择背后的原因）

- 脚本沙盒里只有全局 `kettu`：不能读文件、跑命令、读环境变量
- 联网只允许声明了 `network:<域名>` 的 HTTPS 地址，不跟随重定向
- 单次调用 / 回调 2 秒、内存 64MB（`quota.read` hook 硬超时 10 秒，`network.fetch` 最多 8 秒）
- 插件动作只能弹一行提示、报错、或打开自己的侧边面板，**打不开外部网址**，所以没有「去控制台」的按钮

## 实现

- `plugin.json`：权限 `network:opencode.ai`（无 `tools` / `providers.read`）；必填 secret 设置 `key`；视图 `usage` / `usage-page`；
  `quotaSource`（`id: "opencode-go"`，`minRefreshSeconds: 300`）；描述标注非官方
- `assets/icon.png`：OpenCode 官方品牌页的方形头像素材（1024px，深色底），原样使用
- `sh.kettu/main.js`：上半纯函数（解析、时间进度、文案、行数据、原生额度卡映射），下半取数与事件接线，
  监听 `view.data` 与 `quota.read`；`quota.read` 复用 `loadUsage()` 与缓存，status 行写入失败不影响卡片返回。
  `exports.__internals` 只给测试调用。
- `test/main.test.mjs`：假 `kettu` 直接 require 脚本；`npm test` 27 条
- `index.d.ts`：拷自 Kettu `packages/plugin-api` `v0.1.97`（含 `quotaSource` 类型）
