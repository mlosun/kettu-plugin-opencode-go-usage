# kettu-plugin-opencode-go-usage

Kettu 插件：用个人 API key 查 **OpenCode Go** 套餐 **5H / 1W / 1M** 三个窗口的**用量进度**与**时间进度**。
不依赖 OpenCode CLI——除了插件自己的面板、主页和 status 行，还会通过 Kettu 原生 `quotaSource` 机制把同一份额度显示在
Kettu 原生「用量 › 套餐额度」与侧边栏额度环里。

**🎉 已在 Kettu Marketplace 上架**：`@mlosun/opencode-go-usage`，当前公开版本 `0.3.1`（审核已通过）。

## 安装与设置

1. Kettu 里的市场 › 发现 › 搜「OpenCode Go 用量」→ 安装（开发时改代码则用：市场 › 添加 › **From a folder on this computer** › **Plugin folder** → 选本目录）
2. 插件页里 secret 设置 **API Key** 粘一把 OpenCode Console 的个人 API key（`oc_sk_` 开头），存系统钥匙串

插件安装与市场机制见 Kettu 文档：<https://www.kettu.sh/zh-CN/docs/plugins/>
从文件夹安装的插件，改完代码在市场里点「从文件夹重载」即可。

## 你的 key 怎么被对待

- **存哪**：Kettu 把插件的 secret 设置加密存在系统钥匙串（桌面版走 Electron `safeStorage`，macOS 上就是钥匙串），
  落在 Kettu 用户数据目录的 `market-keys.json`，只有当前用户可读；界面只显示「已设置 / 未设置」，不回显明文
- **谁能读**：只有插件自己的脚本（沙盒里 `settings.secret('key')`）。agent 看不到值（给 agent 的设置清单里 secret 只有「已设置」），
  也改不了；别的插件读不到
- **脚本拿它做什么**：只当 `Authorization: Bearer <key>` 发一次 `GET https://opencode.ai/zen/go/v1/usage`。
  不写进插件 `storage`，不进日志、错误文案、界面文字、status 行
- **沙盒兜底**：脚本不能读本地文件、环境变量，不能跑命令；联网只能连清单里声明过的 `opencode.ai`
  （HTTPS、不跟随重定向、不能连本机或私网地址）
- **自己核对**：全仓库只有一处读 key——`sh.kettu/main.js` 的 `loadUsage`，搜 `settings.secret` 就只有这一处
- **撤销**：设置页里换新值或清空；卸载插件时 Kettu 会把它存的 secret 一并删掉

## 放在哪 / 从哪进

| 位置                 | 插件里的声明                      | 入口                                                        |
| -------------------- | --------------------------------- | ----------------------------------------------------------- |
| 侧边面板（三行）     | 视图 `usage`（`pane: true`）      | 会话右侧面板的面板列表 →「插件」分组 → OpenCode Go 用量     |
| 插件主页（三行）     | 视图 `usage-page`（`page: true`） | 市场 › 已安装 › 点「OpenCode Go 用量」；或 ⌘K 搜「API Key」 |
| 一行「月额度 37%」   | `status.set`                      | 插件名下面                                                  |
| 原生额度卡（三窗口） | `quotaSource` + `quota.read`      | Kettu 原生「用量 › 套餐额度」与侧边栏额度环                 |

每行显示：标题（5 小时 / 每周 / 每月）、徽标（正常 / 预警 / 已用尽）、副标题 `时间 55% · 重置还剩 2 小时 15 分`、行末 `用量 12%`。
没有详情页、没有 Search 动作、没有 agent 工具、也没有自己的刷新按钮（用 Kettu 视图右上角自带的那个）。

### 原生额度卡

`plugin.json` 声明 `quotaSource`（`id: "opencode-go"`，`minRefreshSeconds: 300`，即最多每 5 分钟轮询一次），
脚本监听 `quota.read` 返回 schema v1 响应：

- 成功 → 卡片 `state: 'ready'`，三条 limit（`rolling` / `weekly` / `monthly`），`observedAt` 用本次查询时间
- 失败但有上次缓存 → `state: 'stale'`，沿用缓存里的 limits 与缓存时间，`error` 用现有中文错误文案
- 失败且无缓存 → `state: 'error'`，`limits: []`，`error` 用现有中文错误文案，`observedAt` 用请求时间

hook 永不抛错，错误文案不含 key 与响应体。limit 的 `state` 与徽标同一口径：≥80% → `warning`，
≥100% 或接口 `status` 不是 `ok`/`warning` → `reached`，否则 `ok`。

已知限制：插件没有申请 `providers.read`，所以不关联模型服务商路由、也不触发会话里的额度提示；
如果本机同时在用 OpenCode 智能体自带的额度卡，两张卡可能并存显示（暂不做跨来源去重）。

## 口径

- 时间进度 = 窗口已过时间 ÷ 窗口长度：`rolling` 5 小时、`weekly` 7 天、`monthly` 从 `resetsAt` 往前推一个日历月
  （重置于 29–31 号时起点夹到上月最后一天，算不出退回 30 天）
- `resetsAt` 已过期 → 时间进度 100%；缺失 → `时间 —`
- 徽标：用量 ≥ 80% 预警；≥ 100% 或接口 `status` 不是 `ok`/`warning` 已用尽；否则正常
- 原生额度卡 limit 的 `state`：与徽标同口径映射为 `warning` / `reached` / `ok`
- 每次打开或刷新都真查接口；失败退回上次结果并在副标题加 `· 上次查询 3 分钟前`（原生卡片则标 `stale`）

## 错误文案

没填 key →「还没填 API key，请到插件设置里粘一个」；401 →「API key 不对，请到插件设置里改」；
403 →「这个 key 没有 OpenCode Go 订阅」；其他非 200 →「接口返回 HTTP `<状态码>`，稍后再试」；
响应不是预期 JSON →「用量接口返回的内容看不懂」；断网或超时 →「查不到用量，稍后再试」。
都不含 key 与响应体。

## 开发

```bash
npm run typecheck   # npx 拉 typescript 跑 tsc --noEmit：查 sh.kettu/main.js 与 plugin.json
npm test            # node --test test/：假 kettu 驱动 main.js
```

**插件目录里别装 `node_modules`**：Kettu 装「从文件夹」的插件会遍历整个目录，遇到任何符号链接就拒装
（pnpm 的 `node_modules/.pnpm/...` 全是链接），所以类型检查走 `npx --package typescript`，不在本地装依赖。
`index.d.ts` 拷自 Kettu `packages/plugin-api`（MIT，当前取自 `v0.1.97`），Kettu 更新后换一份新的即可。

## 文档

- 设计：[`docs/design.md`](docs/design.md)
- 界面草图：`docs/demo/opencode-go-usage-demo.html`（浏览器直接打开）

## 非官方声明与图标

非官方第三方插件，与 OpenCode / Anomaly 无关。图标取自 OpenCode 官方品牌页的方形头像素材（`opencode-avatar-dark-1024.png`），
按其品牌指南原样使用（未改色、未加字）；品牌指南见 <https://opencode.ai/zh/brand>。

## 许可

插件代码 MIT，见 [`LICENSE`](LICENSE)；`index.d.ts` 来自 Kettu `packages/plugin-api`，同为 MIT 许可。
