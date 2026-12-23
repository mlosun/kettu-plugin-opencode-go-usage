import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function loadPlugin({ fetchResult = { status: 200, body: '{}' }, key = 'oc_sk_test' } = {}) {
  const listeners = {}
  const calls = []
  const state = { storage: new Map(), status: [], fetchResult, key }
  globalThis.kettu = {
    call: async (name, ...args) => {
      calls.push([name, ...args])
      if (name === 'storage.get') return state.storage.get(args[0]) ?? null
      if (name === 'storage.set') {
        state.storage.set(args[0], args[1])
        return null
      }
      if (name === 'storage.delete') {
        state.storage.delete(args[0])
        return null
      }
      if (name === 'settings.secret') return state.key
      if (name === 'network.fetch') return state.fetchResult
      if (name === 'status.set') {
        state.status.push(args[0])
        return null
      }
      throw new Error(`unexpected call ${name}`)
    },
    on: (name, fn) => {
      (listeners[name] ??= []).push(fn)
      return () => {}
    },
  }
  delete require.cache[require.resolve('../sh.kettu/main.js')]
  const plugin = require('../sh.kettu/main.js')
  const emit = async (name, payload) => {
    for (const fn of listeners[name] ?? []) {
      const out = await fn(payload)
      if (out !== undefined) return out
    }
    return undefined
  }
  return { plugin, state, calls, emit }
}

const M = 60_000
const H = 3_600_000
const D = 86_400_000
const NOW = Date.parse('2026-12-20T04:00:00Z') // 北京时间 2026-12-20 12:00

const SNAP = {
  fetchedAt: NOW - 30_000,
  error: null,
  windows: [
    { id: 'rolling', percent: 12, status: 'ok', resetsAt: NOW + 2 * H + 15 * M },
    { id: 'weekly', percent: 32, status: 'ok', resetsAt: NOW + 19 * H },
    { id: 'monthly', percent: 37, status: 'ok', resetsAt: Date.parse('2027-01-13T00:00:00Z') },
  ],
}

const BODY = JSON.stringify({
  usage: {
    rolling: { percent: 12, status: 'ok', resetsAt: NOW + 2 * H + 15 * M },
    weekly: { percent: 32, status: 'ok', resetsAt: NOW + 19 * H },
    monthly: { percent: 37, status: 'ok', resetsAt: Date.parse('2027-01-13T00:00:00Z') },
  },
})

// ---------- 解析 ----------

test('parseUsage 读出三个窗口的 percent / status / resetsAt', () => {
  const { plugin } = loadPlugin()
  const { parseUsage } = plugin.__internals
  const windows = parseUsage({
    usage: {
      rolling: { percent: 12, status: 'ok', resetsAt: '2026-12-20T06:15:00Z' },
      weekly: { percent: '32', status: 'ok', resetsAt: 1797753600 },
      monthly: { percent: 37, status: 'ok', resetsAt: 1800000000000 },
    },
  })
  assert.deepEqual(windows, [
    { id: 'rolling', percent: 12, status: 'ok', resetsAt: Date.parse('2026-12-20T06:15:00Z') },
    { id: 'weekly', percent: 32, status: 'ok', resetsAt: 1797753600 * 1000 },
    { id: 'monthly', percent: 37, status: 'ok', resetsAt: 1800000000000 },
  ])
})

test('parseUsage 保留 percent 为 0 的窗口', () => {
  const { plugin } = loadPlugin()
  const windows = plugin.__internals.parseUsage({
    usage: { rolling: { percent: 0, status: 'ok', resetsAt: 1 } },
  })
  assert.equal(windows.length, 1)
  assert.equal(windows[0].percent, 0)
})

test('parseUsage 容忍顶层没有 usage 包裹、缺 status、resetsAt 缺失', () => {
  const { plugin } = loadPlugin()
  const windows = plugin.__internals.parseUsage({ weekly: { percent: 50 } })
  assert.deepEqual(windows, [{ id: 'weekly', percent: 50, status: null, resetsAt: null }])
})

test('parseUsage 一个可读窗口都没有时给 null', () => {
  const { plugin } = loadPlugin()
  assert.equal(plugin.__internals.parseUsage({}), null)
  assert.equal(plugin.__internals.parseUsage(null), null)
  assert.equal(plugin.__internals.parseUsage({ usage: { rolling: {} } }), null)
})

// ---------- 时间进度 ----------

test('windowLength：5h 固定、每周 7 天、每月按日历月', () => {
  const { plugin } = loadPlugin()
  const { windowLength } = plugin.__internals
  assert.equal(windowLength('rolling', 1), 5 * H)
  assert.equal(windowLength('weekly', 1), 7 * D)
  // 2027-01-13T00:00:00Z：窗口起点 2026-12-13T00:00:00Z → 31 天
  assert.equal(windowLength('monthly', Date.parse('2027-01-13T00:00:00Z')), 31 * D)
  // 3 月 31 日 → 起点夹到 2 月 28 日（2027 平年）→ 31 天
  assert.equal(windowLength('monthly', Date.parse('2027-03-31T00:00:00Z')), 31 * D)
  // 闰年 3 月 31 日 → 起点 2 月 29 日 → 31 天
  assert.equal(windowLength('monthly', Date.parse('2028-03-31T00:00:00Z')), 31 * D)
  // 普通日期：3 月 15 日 → 2 月 15 日，平年 28 天、闰年 29 天
  assert.equal(windowLength('monthly', Date.parse('2027-03-15T00:00:00Z')), 28 * D)
  assert.equal(windowLength('monthly', Date.parse('2028-03-15T00:00:00Z')), 29 * D)
  // resetsAt 缺失或非法 → 退回 30 天
  assert.equal(windowLength('monthly', null), 30 * D)
  assert.equal(windowLength('monthly', Number.NaN), 30 * D)
})

test('timeProgress：5 小时窗口已过 2h45m 是 55%', () => {
  const { plugin } = loadPlugin()
  const { timeProgress } = plugin.__internals
  const resetsAt = NOW + 2 * H + 15 * M
  assert.equal(timeProgress('rolling', resetsAt, NOW), 55)
})

test('timeProgress：重置时刻已过 → 100；缺失 → null；重置时刻太远 → 0', () => {
  const { plugin } = loadPlugin()
  const { timeProgress } = plugin.__internals
  const now = 1_000_000_000_000
  assert.equal(timeProgress('rolling', now - 1000, now), 100)
  assert.equal(timeProgress('rolling', null, now), null)
  assert.equal(timeProgress('rolling', now + 99 * D, now), 0)
})

// ---------- 文案与视图数据 ----------

test('badgeOf：79 正常、80 预警、100 已用尽、status 非 ok/warning 也算已用尽', () => {
  const { plugin } = loadPlugin()
  const { badgeOf } = plugin.__internals
  assert.deepEqual(badgeOf(79, 'ok'), { text: '正常', tone: 'success' })
  assert.deepEqual(badgeOf(80, 'ok'), { text: '预警', tone: 'warning' })
  assert.deepEqual(badgeOf(100, 'ok'), { text: '已用尽', tone: 'danger' })
  assert.deepEqual(badgeOf(50, 'limited'), { text: '已用尽', tone: 'danger' })
})

test('countdownText / agoText', () => {
  const { plugin } = loadPlugin()
  const { countdownText, agoText } = plugin.__internals
  assert.equal(countdownText(2 * H + 15 * M), '2 小时 15 分')
  assert.equal(countdownText(19 * H), '19 小时')
  assert.equal(countdownText(23 * D + 20 * H), '23 天 20 小时')
  assert.equal(countdownText(45 * M), '45 分钟')
  assert.equal(countdownText(20_000), '不到 1 分钟')
  assert.equal(agoText(3 * M), '3 分钟前')
  assert.equal(agoText(2 * H), '2 小时前')
  assert.equal(agoText(10_000), '刚刚')
})

test('listData：三行、行末是用量、副标题是时间进度 + 重置，行不可点、没有多余按钮', () => {
  const { plugin } = loadPlugin()
  const view = plugin.__internals.listData(SNAP, NOW)
  assert.deepEqual(view.scope, ['套餐额度', 'OpenCode Go'])
  assert.equal(view.actions, undefined)
  assert.equal(view.rows.length, 3)
  const [r, w, m] = view.rows
  assert.equal(r.title, '5 小时')
  assert.equal(r.end, '用量 12%')
  assert.equal(r.subtitle, '时间 55% · 重置还剩 2 小时 15 分')
  assert.deepEqual(r.badges, [{ text: '正常', tone: 'success' }])
  assert.equal(r.actions, undefined)
  assert.equal(w.subtitle, '时间 89% · 重置还剩 19 小时')
  assert.equal(m.subtitle.startsWith('时间 23%'), true)
  assert.equal(m.end, '用量 37%')
})

test('listData：resetsAt 缺失写「时间 —」，已过期写「重置时刻已过」', () => {
  const { plugin } = loadPlugin()
  const snap = {
    fetchedAt: NOW,
    error: null,
    windows: [
      { id: 'rolling', percent: 0, status: 'ok', resetsAt: null },
      { id: 'weekly', percent: 50, status: 'ok', resetsAt: NOW - 1000 },
    ],
  }
  const [r, w] = plugin.__internals.listData(snap, NOW).rows
  assert.equal(r.end, '用量 0%')
  assert.equal(r.subtitle, '时间 —')
  assert.equal(w.subtitle, '时间 100% · 重置时刻已过')
})

test('listData：没数据时给空状态和错误文案；有旧数据时标「上次查询」', () => {
  const { plugin } = loadPlugin()
  const { listData } = plugin.__internals
  const empty = listData(
    { windows: [], fetchedAt: null, error: 'API key 不对，请到插件设置里改' },
    NOW,
  )
  assert.deepEqual(empty.rows, [])
  assert.deepEqual(empty.empty, {
    title: '查不到用量',
    description: 'API key 不对，请到插件设置里改',
  })

  const stale = listData(
    { ...SNAP, fetchedAt: NOW - 3 * M, error: '接口返回 HTTP 502，稍后再试' },
    NOW,
  )
  assert.equal(stale.rows.length, 3)
  assert.equal(stale.rows[0].subtitle.endsWith(' · 上次查询 3 分钟前'), true)
})

// ---------- 取数、缓存与接线 ----------

test('view.data：usage 与 usage-page 都返回三行、每次都真查、写缓存、status 行只设一次', async () => {
  const { state, calls, emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  const a = await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.equal(a.rows.length, 3)
  const b = await emit('view.data', { view: 'usage-page', params: {}, locale: 'zh-CN' })
  assert.equal(b.rows.length, 3)
  assert.equal(state.storage.has('cache'), true)
  assert.deepEqual(state.status, ['月额度 37%'])
  const fetches = calls.filter(([n]) => n === 'network.fetch')
  assert.equal(fetches.length, 2)
  assert.equal(fetches[0][1], 'https://opencode.ai/zen/go/v1/usage')
  assert.equal(fetches[0][2].headers.authorization, 'Bearer oc_sk_test')
  assert.equal(await emit('view.data', { view: 'nope', params: {}, locale: 'zh-CN' }), undefined)
})

test('status 行跟着月额度变：数值变了会再设一次，没变则不重复调', async () => {
  const { state, emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.deepEqual(state.status, ['月额度 37%'])
  state.fetchResult = {
    status: 200,
    body: JSON.stringify({
      usage: {
        rolling: { percent: 12, status: 'ok', resetsAt: NOW + 2 * H + 15 * M },
        weekly: { percent: 32, status: 'ok', resetsAt: NOW + 19 * H },
        monthly: { percent: 50, status: 'ok', resetsAt: Date.parse('2027-01-13T00:00:00Z') },
      },
    }),
  }
  await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.deepEqual(state.status, ['月额度 37%', '月额度 50%'])
})

test('401 给 key 文案、错误里不出现 key 和响应体、storage 不存 key', async () => {
  const { emit, state } = loadPlugin({
    fetchResult: { status: 401, body: '{"error":"bad token oc_sk_test"}' },
  })
  const out = await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.deepEqual(out.rows, [])
  assert.deepEqual(out.empty, {
    title: '查不到用量',
    description: 'API key 不对，请到插件设置里改',
  })
  assert.equal(out.empty.description.includes('oc_sk_test'), false)
  assert.equal(JSON.stringify([...state.storage]).includes('oc_sk_test'), false)
})

test('403 / 502 / 响应看不懂 / 没填 key 各自的文案', async () => {
  const cases = [
    [{ status: 403, body: '' }, 'oc_sk_test', '这个 key 没有 OpenCode Go 订阅'],
    [{ status: 502, body: '' }, 'oc_sk_test', '接口返回 HTTP 502，稍后再试'],
    [{ status: 200, body: 'not json' }, 'oc_sk_test', '用量接口返回的内容看不懂'],
    [{ status: 200, body: '{"usage":{}}' }, 'oc_sk_test', '用量接口返回的内容看不懂'],
    [{ status: 200, body: BODY }, null, '还没填 API key，请到插件设置里粘一个'],
  ]
  for (const [fetchResult, key, message] of cases) {
    const { emit } = loadPlugin({ fetchResult, key })
    const out = await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
    assert.deepEqual(out.empty, { title: '查不到用量', description: message }, message)
  }
})

test('断网（network.fetch 抛错）也有文案', async () => {
  const { emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  const realCall = globalThis.kettu.call
  globalThis.kettu.call = async (name, ...args) => {
    if (name === 'network.fetch') throw new Error('network down')
    return realCall(name, ...args)
  }
  const out = await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.deepEqual(out.empty, { title: '查不到用量', description: '查不到用量，稍后再试' })
})

test('有缓存时接口失败：保留旧行并标「上次查询」', async () => {
  const { state, emit, calls } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  state.fetchResult = { status: 401, body: '' }
  // 把缓存时间往前拨 3 分钟，副标题里能看出「上次查询 3 分钟前」
  const saved = state.storage.get('cache')
  state.storage.set('cache', { ...saved, fetchedAt: saved.fetchedAt - 180_000 })
  const out = await emit('view.data', { view: 'usage', params: {}, locale: 'zh-CN' })
  assert.equal(out.rows.length, 3)
  assert.equal(out.rows[0].subtitle.endsWith(' · 上次查询 3 分钟前'), true)
  assert.equal(calls.filter(([n]) => n === 'network.fetch').length, 2)
})

// ---------- 原生套餐额度（quota.read） ----------

test('quota.read 成功：返回 ready 卡、三条 limit，observedAt 用快照时间，并更新 status 行', async () => {
  const { state, emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  const out = await emit('quota.read', { reason: 'open', force: false, now: NOW })
  assert.equal(out.version, 1)
  assert.equal(out.cards.length, 1)
  const card = out.cards[0]
  const saved = state.storage.get('cache')
  assert.equal(card.id, 'opencode-go')
  assert.equal(card.title, 'OpenCode Go')
  assert.equal(card.brand, 'opencode')
  assert.equal(card.state, 'ready')
  assert.equal(card.error, undefined)
  assert.equal(card.observedAt, saved.fetchedAt)
  assert.deepEqual(card.limits, [
    {
      window: 'rolling',
      label: '5 小时',
      usedPercent: 12,
      resetsAt: NOW + 2 * H + 15 * M,
      state: 'ok',
      observedAt: saved.fetchedAt,
    },
    {
      window: 'weekly',
      label: '每周',
      usedPercent: 32,
      resetsAt: NOW + 19 * H,
      state: 'ok',
      observedAt: saved.fetchedAt,
    },
    {
      window: 'monthly',
      label: '每月',
      usedPercent: 37,
      resetsAt: Date.parse('2027-01-13T00:00:00Z'),
      state: 'ok',
      observedAt: saved.fetchedAt,
    },
  ])
  assert.deepEqual(state.status, ['月额度 37%'])
})

test('quota.read：80% 预警、100% 或异常 status 记 reached', async () => {
  const body = JSON.stringify({
    usage: {
      rolling: { percent: 50, status: 'limited', resetsAt: NOW + H },
      weekly: { percent: 80, status: 'ok', resetsAt: NOW + 2 * D },
      monthly: { percent: 100, status: 'ok', resetsAt: NOW + 10 * D },
    },
  })
  const { emit } = loadPlugin({ fetchResult: { status: 200, body } })
  const out = await emit('quota.read', { reason: 'poll', force: false, now: NOW })
  const states = out.cards[0].limits.map((limit) => [limit.window, limit.state])
  assert.deepEqual(states, [
    ['rolling', 'reached'],
    ['weekly', 'warning'],
    ['monthly', 'reached'],
  ])
})

test('quota.read：有缓存时接口失败返回 stale 卡，沿用缓存 limits 与缓存时间', async () => {
  const { state, emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  await emit('quota.read', { reason: 'open', force: false, now: NOW })
  const cachedAt = NOW - 180_000
  const saved = state.storage.get('cache')
  state.storage.set('cache', { ...saved, fetchedAt: cachedAt })
  state.fetchResult = { status: 401, body: '{"error":"bad token oc_sk_test"}' }
  const out = await emit('quota.read', { reason: 'poll', force: false, now: NOW })
  const card = out.cards[0]
  assert.equal(card.state, 'stale')
  assert.equal(card.error, 'API key 不对，请到插件设置里改')
  assert.equal(card.observedAt, cachedAt)
  assert.equal(card.limits.length, 3)
  assert.equal(card.limits[0].usedPercent, 12)
  assert.equal(card.limits[0].observedAt, cachedAt)
})

test('quota.read：无缓存时失败返回 error 卡，limits 为空、observedAt 用请求时间', async () => {
  const { emit } = loadPlugin({ fetchResult: { status: 502, body: '' } })
  const out = await emit('quota.read', { reason: 'manual', force: true, now: NOW })
  const card = out.cards[0]
  assert.equal(card.state, 'error')
  assert.equal(card.error, '接口返回 HTTP 502，稍后再试')
  assert.deepEqual(card.limits, [])
  assert.equal(card.observedAt, NOW)
})

test('quota.read：没填 key 返回 error 卡与提示文案，且不发起联网', async () => {
  const { calls, emit } = loadPlugin({ fetchResult: { status: 200, body: BODY }, key: null })
  const out = await emit('quota.read', { reason: 'open', force: false, now: NOW })
  const card = out.cards[0]
  assert.equal(card.state, 'error')
  assert.equal(card.error, '还没填 API key，请到插件设置里粘一个')
  assert.deepEqual(card.limits, [])
  assert.equal(card.observedAt, NOW)
  assert.equal(calls.filter(([name]) => name === 'network.fetch').length, 0)
})

test('quota.read：错误卡不泄露 key 与响应体', async () => {
  const { emit } = loadPlugin({
    fetchResult: { status: 401, body: '{"error":"bad token oc_sk_test secret-body-marker"}' },
  })
  const out = await emit('quota.read', { reason: 'open', force: false, now: NOW })
  const serialized = JSON.stringify(out)
  assert.equal(out.cards[0].error, 'API key 不对，请到插件设置里改')
  assert.equal(serialized.includes('oc_sk_test'), false)
  assert.equal(serialized.includes('secret-body-marker'), false)
})

test('quota.read：status 行写入失败不影响卡片返回', async () => {
  const { emit } = loadPlugin({ fetchResult: { status: 200, body: BODY } })
  const realCall = globalThis.kettu.call
  globalThis.kettu.call = async (name, ...args) => {
    if (name === 'status.set') throw new Error('status unavailable')
    return realCall(name, ...args)
  }
  const out = await emit('quota.read', { reason: 'open', force: false, now: NOW })
  assert.equal(out.cards[0].state, 'ready')
  assert.equal(out.cards[0].limits.length, 3)
})

// ---------- 清单与脚本对得上 ----------

test('plugin.json 与脚本对得上：只有联网权限与两个列表视图，没有工具和详情视图', async () => {
  const { readFile } = await import('node:fs/promises')
  const raw = await readFile(new URL('../plugin.json', import.meta.url), 'utf8')
  const manifest = JSON.parse(raw)
  const ext = manifest.extensions['sh.kettu']
  assert.equal(ext.api, 1)
  assert.equal(ext.script, './sh.kettu/main.js')
  assert.deepEqual(ext.permissions, ['network:opencode.ai'])
  assert.equal(typeof ext.tools, 'undefined')
  assert.equal(typeof ext.actions, 'undefined')
  const setting = ext.settings.find((s) => s.key === 'key')
  assert.equal(setting.type, 'secret')
  assert.equal(setting.required, true)
  assert.deepEqual(
    ext.views.map((v) => v.id),
    ['usage', 'usage-page'],
  )
  const view = (id) => ext.views.find((v) => v.id === id)
  assert.equal(view('usage').kind, 'list')
  assert.equal(view('usage').pane, true)
  assert.equal(view('usage-page').kind, 'list')
  assert.equal(view('usage-page').page, true)
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json')
  assert.equal(manifest.displayName, 'OpenCode Go 用量')
  assert.equal(ext.title['zh-CN'], 'OpenCode Go 用量')
})

test('plugin.json 声明了原生 quotaSource，权限与两个视图保持不变', async () => {
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'))
  const ext = manifest.extensions['sh.kettu']
  assert.deepEqual(ext.quotaSource, {
    id: 'opencode-go',
    title: { 'zh-CN': 'OpenCode Go', en: 'OpenCode Go' },
    description: {
      'zh-CN': '把 OpenCode Go 套餐三个窗口的额度显示在 Kettu 用量页',
      en: "Shows OpenCode Go plan quotas in Kettu's Usage page",
    },
    minRefreshSeconds: 300,
  })
  assert.deepEqual(ext.permissions, ['network:opencode.ai'])
  assert.deepEqual(
    ext.views.map((v) => v.id),
    ['usage', 'usage-page'],
  )
  assert.equal(ext.views[0].pane, true)
  assert.equal(ext.views[1].page, true)
})
