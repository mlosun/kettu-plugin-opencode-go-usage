// @ts-check
/// <reference path="../index.d.ts" />

// OpenCode Go 用量插件：拿个人 API key 查 OpenCode Go 套餐 5H / 1W / 1M 三个窗口的用量进度与
// 时间进度。沙盒里只有全局 `kettu`；文件上半是纯函数（测试直接调），下半是取数与事件接线。

const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000

/** @typedef {'rolling' | 'weekly' | 'monthly'} WindowId */
/** @typedef {{ id: WindowId, percent: number, status: string | null, resetsAt: number | null }} WindowUsage */
/** @typedef {{ windows: WindowUsage[], fetchedAt: number | null, error: string | null }} Snapshot */

/** 三个窗口的展示顺序与行标题。 */
const IDS = /** @type {const} */ (['rolling', 'weekly', 'monthly'])
/** @type {Record<WindowId, string>} */
const TITLES = { rolling: '5 小时', weekly: '每周', monthly: '每月' }

// ---------- 解析 ----------

/**
 * 当作对象用的值，否则 null。
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function rec(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null
}

/**
 * 数字或数字字符串当作数字，其余 null。
 * @param {unknown} value
 * @returns {number | null}
 */
function num(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 非空字符串，否则 null。
 * @param {unknown} value
 * @returns {string | null}
 */
function text(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * unix 秒 / 毫秒 / RFC 3339 字符串 → 毫秒时间戳；认不出返回 null。
 * @param {unknown} value
 * @returns {number | null}
 */
function instant(value) {
  const parsed = num(value)
  if (parsed !== null) return parsed < 1e12 ? parsed * 1000 : parsed
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : null
}

/**
 * 百分比夹到 0..100；缺失返回 null（0 是有效值）。
 * @param {unknown} value
 * @returns {number | null}
 */
function percentOf(value) {
  const parsed = num(value)
  if (parsed === null) return null
  return Math.min(100, Math.max(0, parsed))
}

/**
 * 解析接口 JSON：`{ usage: { rolling, weekly, monthly } }` 或顶层就是这三个键。
 * 兼容 `weeklyUsage` 拼法。没有任何可读窗口时返回 null。
 * @param {unknown} body
 * @returns {WindowUsage[] | null}
 */
function parseUsage(body) {
  const root = rec(body)
  if (!root) return null
  const usage = rec(root.usage) ?? root
  /** @type {WindowUsage[]} */
  const windows = []
  for (const id of IDS) {
    const meter = rec(usage[id]) ?? rec(usage[`${id}Usage`])
    if (!meter) continue
    const percent = percentOf(meter.percent)
    if (percent === null) continue
    windows.push({ id, percent, status: text(meter.status), resetsAt: instant(meter.resetsAt) })
  }
  return windows.length > 0 ? windows : null
}

// ---------- 时间进度 ----------

/**
 * resetsAt 往前推一个日历月（UTC）；日期超出上个月天数时夹到上个月最后一天，时间部分保留。
 * @param {number | null} resetsAt
 * @returns {number | null}
 */
function monthBefore(resetsAt) {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null
  const at = new Date(resetsAt)
  const year = at.getUTCFullYear()
  const month = at.getUTCMonth()
  const day = at.getUTCDate()
  const prevDays = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const start = Date.UTC(
    year,
    month - 1,
    Math.min(day, prevDays),
    at.getUTCHours(),
    at.getUTCMinutes(),
    at.getUTCSeconds(),
    at.getUTCMilliseconds(),
  )
  return Number.isFinite(start) ? start : null
}

/**
 * 窗口长度（毫秒）：rolling 5 小时、weekly 7 天、monthly 一个日历月（算不出退回 30 天）。
 * @param {WindowId} id
 * @param {number | null} resetsAt
 * @returns {number}
 */
function windowLength(id, resetsAt) {
  if (id === 'rolling') return 5 * HOUR
  if (id === 'weekly') return 7 * DAY
  const start = monthBefore(resetsAt)
  if (start === null || resetsAt === null || resetsAt - start <= 0) return 30 * DAY
  return resetsAt - start
}

/**
 * 时间进度，四舍五入成整数百分比；resetsAt 缺失 → null；已过期 → 100；夹在 0..100。
 * @param {WindowId} id
 * @param {number | null} resetsAt
 * @param {number} now
 * @returns {number | null}
 */
function timeProgress(id, resetsAt, now) {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null
  const length = windowLength(id, resetsAt)
  const left = Math.min(Math.max(0, resetsAt - now), length)
  const elapsed = length - left
  return Math.round((elapsed / length) * 100)
}

// ---------- 文案 ----------

/** @typedef {{ text: string, tone: 'success' | 'warning' | 'danger' }} Badge */
/** @typedef {import('../index').ViewRow} ViewRow */
/** @typedef {import('../index').ListViewData} ListViewData */
/** @typedef {import('../index').ExternalQuotaCardInput} ExternalQuotaCardInput */
/** @typedef {import('../index').ExternalQuotaWindow} ExternalQuotaWindow */
/** @typedef {import('../index').ExternalQuotaResponse} ExternalQuotaResponse */

/**
 * 徽标：用量到 / 超过 100% 或 status 不是 ok / warning → 已用尽；≥80 → 预警；否则正常。
 * @param {number} percent
 * @param {string | null} status
 * @returns {Badge}
 */
function badgeOf(percent, status) {
  const used = Math.round(percent)
  if (used >= 100 || (status !== null && status !== 'ok' && status !== 'warning')) {
    return { text: '已用尽', tone: 'danger' }
  }
  if (used >= 80) return { text: '预警', tone: 'warning' }
  return { text: '正常', tone: 'success' }
}

/**
 * 「2 小时 15 分」「19 小时」「23 天 20 小时」「45 分钟」「不到 1 分钟」：最多两个单位。
 * @param {number} ms
 * @returns {string}
 */
function countdownText(ms) {
  const total = Math.max(0, ms)
  const days = Math.floor(total / DAY)
  const hours = Math.floor((total % DAY) / HOUR)
  const minutes = Math.floor((total % HOUR) / MINUTE)
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`
  if (minutes > 0) return `${minutes} 分钟`
  return '不到 1 分钟'
}

/**
 * 「刚刚」「3 分钟前」「2 小时前」「2 天前」。
 * @param {number} ms
 * @returns {string}
 */
function agoText(ms) {
  const total = Math.max(0, ms)
  if (total < MINUTE) return '刚刚'
  if (total < HOUR) return `${Math.floor(total / MINUTE)} 分钟前`
  if (total < DAY) return `${Math.floor(total / HOUR)} 小时前`
  return `${Math.floor(total / DAY)} 天前`
}

/**
 * 行副标题里的倒数：`重置还剩 2 小时 15 分`；resetsAt 缺失 → `重置时刻未知`；已过期 → `重置时刻已过`。
 * @param {WindowUsage} win
 * @param {number} now
 * @returns {string}
 */
function resetPart(win, now) {
  if (win.resetsAt === null) return '重置时刻未知'
  if (win.resetsAt <= now) return '重置时刻已过'
  return `重置还剩 ${countdownText(win.resetsAt - now)}`
}

/**
 * 副标题：`时间 55% · 重置还剩 2 小时 15 分`；resetsAt 缺失 → `时间 —`；
 * 接口失败但还有旧数据时末尾加 ` · 上次查询 3 分钟前`。
 * @param {WindowUsage} win
 * @param {Snapshot} snapshot
 * @param {number} now
 * @returns {string}
 */
function rowSubtitle(win, snapshot, now) {
  const passed = timeProgress(win.id, win.resetsAt, now)
  const head = passed === null ? '时间 —' : `时间 ${passed}% · ${resetPart(win, now)}`
  if (snapshot.error !== null && snapshot.fetchedAt !== null) {
    return `${head} · 上次查询 ${agoText(now - snapshot.fetchedAt)}`
  }
  return head
}

/**
 * @param {Snapshot} snapshot
 * @param {number} now
 * @returns {ViewRow[]}
 */
function rowsOf(snapshot, now) {
  return snapshot.windows.map((win) => ({
    id: win.id,
    title: TITLES[win.id],
    subtitle: rowSubtitle(win, snapshot, now),
    end: `用量 ${Math.round(win.percent)}%`,
    icon: /** @type {const} */ ('clock'),
    badges: [badgeOf(win.percent, win.status)],
  }))
}

/**
 * 列表视图（`usage` 与 `usage-page` 共用）。
 * @param {Snapshot} snapshot
 * @param {number} now
 * @returns {ListViewData}
 */
function listData(snapshot, now) {
  return {
    scope: ['套餐额度', 'OpenCode Go'],
    rows: rowsOf(snapshot, now),
    empty: { title: '查不到用量', description: snapshot.error ?? '稍后再试' },
  }
}

// ---------- 原生套餐额度卡片 ----------

/**
 * 与徽标同一口径映射成 Kettu 原生额度状态：danger → reached，warning → warning，其余 ok。
 * @param {number} percent
 * @param {string | null} status
 * @returns {'ok' | 'warning' | 'reached'}
 */
function quotaStateOf(percent, status) {
  const tone = badgeOf(percent, status).tone
  if (tone === 'danger') return 'reached'
  if (tone === 'warning') return 'warning'
  return 'ok'
}

/**
 * 快照 → `quota.read` 响应（schema v1）。成功 ready；失败有缓存 stale（沿用缓存 limits 与时间）；
 * 失败无缓存 error（空 limits，observedAt 用 now）。永不抛错。
 * @param {Snapshot} snapshotValue
 * @param {number} now
 * @returns {ExternalQuotaResponse}
 */
function quotaResponse(snapshotValue, now) {
  const observedAt = snapshotValue.fetchedAt ?? now
  const error = snapshotValue.error
  const stale = error !== null && snapshotValue.fetchedAt !== null && snapshotValue.windows.length > 0
  /** @type {'ready' | 'stale' | 'error'} */
  const state = error === null ? 'ready' : stale ? 'stale' : 'error'
  /** @type {ExternalQuotaWindow[]} */
  const limits =
    error !== null && !stale
      ? []
      : snapshotValue.windows.map((win) => ({
          window: win.id,
          label: TITLES[win.id],
          usedPercent: win.percent,
          resetsAt: win.resetsAt,
          state: quotaStateOf(win.percent, win.status),
          observedAt,
        }))
  /** @type {ExternalQuotaCardInput} */
  const card = {
    id: 'opencode-go',
    title: 'OpenCode Go',
    brand: 'opencode',
    limits,
    state,
    observedAt,
  }
  if (error !== null) card.error = error
  return { version: 1, cards: [card] }
}

// ---------- 取数与缓存 ----------

const STATUS_KEY = 'cache'
/** 上一次设过的 status 行，用来去重。 */
const lastStatus = /** @type {{ text: string | null }} */ ({ text: null })

/**
 * 从 storage 读缓存；读不出结构就返回 null。
 * @returns {Promise<{ fetchedAt: number, windows: WindowUsage[] } | null>}
 */
async function readCache() {
  const raw = await kettu.call('storage.get', STATUS_KEY)
  const root = rec(raw)
  if (!root) return null
  const fetchedAt = num(root.fetchedAt)
  const windows = parseUsage({ usage: windowsById(root.windows) })
  if (fetchedAt === null || !windows) return null
  return { fetchedAt, windows }
}

/**
 * 把缓存里的数组按 id 还原成接口的形状，交给 parseUsage 复用校验。
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function windowsById(value) {
  /** @type {Record<string, unknown>} */
  const shaped = {}
  if (!Array.isArray(value)) return shaped
  for (const item of value) {
    const win = rec(item)
    if (!win) continue
    const id = text(win.id)
    if (id === null || !IDS.includes(/** @type {WindowId} */ (id))) continue
    shaped[id] = { percent: win.percent, status: win.status ?? null, resetsAt: win.resetsAt ?? null }
  }
  return shaped
}

/**
 * 取一次快照：拿 key 打接口。任何失败都返回一句面向用户的中文错误，
 * 有上次缓存时把旧数据一并带回。永不抛错，也不把 key 或响应体写进错误。
 * @returns {Promise<Snapshot>}
 */
async function loadUsage() {
  const now = Date.now()
  const cached = await readCache()
  /** @type {Snapshot} */
  const fallback = {
    windows: cached ? cached.windows : [],
    fetchedAt: cached ? cached.fetchedAt : null,
    error: null,
  }
  const failed = (/** @type {string} */ message) => ({ ...fallback, error: message })

  const key = await kettu.call('settings.secret', 'key')
  if (!key) return failed('还没填 API key，请到插件设置里粘一个')

  let response
  try {
    response = await kettu.call('network.fetch', USAGE_URL, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      timeoutMs: 8000,
    })
  } catch {
    return failed('查不到用量，稍后再试')
  }
  if (response.status === 401) return failed('API key 不对，请到插件设置里改')
  if (response.status === 403) return failed('这个 key 没有 OpenCode Go 订阅')
  if (response.status !== 200) return failed(`接口返回 HTTP ${response.status}，稍后再试`)

  let windows = null
  try {
    windows = parseUsage(JSON.parse(response.body))
  } catch {
    windows = null
  }
  if (!windows) return failed('用量接口返回的内容看不懂')
  await kettu.call('storage.set', STATUS_KEY, { fetchedAt: now, windows })
  return { windows, fetchedAt: now, error: null }
}

/**
 * 取快照并把月额度百分比写进插件名下的 status 行（文案没变就不重复调）。
 * @returns {Promise<Snapshot>}
 */
async function snapshot() {
  const value = await loadUsage()
  await reportStatus(value)
  return value
}

/**
 * @param {Snapshot} snapshotValue
 * @returns {Promise<void>}
 */
async function reportStatus(snapshotValue) {
  const monthly = snapshotValue.windows.find((win) => win.id === 'monthly')
  if (!monthly) return
  const line = `月额度 ${Math.round(monthly.percent)}%`
  if (line === lastStatus.text) return
  lastStatus.text = line
  try {
    await kettu.call('status.set', line)
  } catch {
    lastStatus.text = null
  }
}

// ---------- 事件接线 ----------

kettu.on('view.data', async ({ view }) => {
  if (view !== 'usage' && view !== 'usage-page') return undefined
  return listData(await snapshot(), Date.now())
})

kettu.on('quota.read', async (payload) => {
  const now = typeof payload?.now === 'number' && Number.isFinite(payload.now) ? payload.now : Date.now()
  /** @type {Snapshot} */
  let value
  try {
    value = await loadUsage()
  } catch {
    value = { windows: [], fetchedAt: null, error: '查不到用量，稍后再试' }
  }
  try {
    await reportStatus(value)
  } catch {
    // status 行只是附带信息，失败不影响额度卡片
  }
  return quotaResponse(value, now)
})

exports.__internals = {
  parseUsage,
  windowLength,
  timeProgress,
  badgeOf,
  countdownText,
  agoText,
  listData,
}
