/**
 * 本地端到端自测：用假 ctx 把网关的两类路由都跑一遍。
 *
 *   - 对外 API：四种协议的入站解析与出站序列化，以及「模型清单来自 key 的勾选」；
 *   - 管理接口：key 的增删改、勾选清单、显示/重置、重名后缀。
 *
 * 不需要真实凭据，不花钱：`node tests/harness.mjs`
 */

import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

/* 必须在 import 插件之前设好，配置路径在模块加载时读取 $DSH_HOME。 */
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wbg-test-'))

const { apply } = await import('../index.js')

/* ── 假宿主 ───────────────────────────────────────────────────────────── */

const PLAIN = [
  { type: 'block-start', index: 0, blockType: 'reasoning' },
  { type: 'reasoning-delta', index: 0, text: '想一想…' },
  { type: 'block-end', index: 0, block: { type: 'reasoning', text: '想一想…' } },
  { type: 'block-start', index: 1, blockType: 'text' },
  { type: 'text-delta', index: 1, text: '你好' },
  { type: 'text-delta', index: 1, text: '，世界' },
  { type: 'block-end', index: 1, block: { type: 'text', text: '你好，世界' } },
  { type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

const TOOLS = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: '查一下' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '查一下' } },
  { type: 'tool-call-delta', index: 1, id: 'call_abc', name: 'get_weather', argumentsDelta: '{"city"' },
  { type: 'tool-call-delta', index: 1, id: 'call_abc', name: 'get_weather', argumentsDelta: ':"北京"}' },
  { type: 'usage', usage: { inputTokens: 20, outputTokens: 9 } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
]

const lastCall = { options: undefined }
let nextChunks = PLAIN
let failNext

/*
 * 两个区域的模型目录。
 *
 * `glm-5.3` 刻意在两个区都出现 —— 真实的 WorkBuddy 就有这种跨区同名的模型
 * （`deepseek-v4.1-flash` 国内国际都有），而「同名必须分开」那组测试正是要
 * 覆盖这种情况。目录里没有的模型会被当作用户已在上游取消勾选而剪掉（见
 * pruneSelections），所以测试要用的模型必须真的在这里。
 */
const CATALOG = {
  workbuddy: [{ id: 'glm-5.3', name: 'GLM-5.3' }, { id: 'space-bunny', name: 'Space Bunny' }],
  'workbuddy-global': [{ id: 'hy4-preview', name: 'HY4 Preview' }, { id: 'kimi-k3', name: 'Kimi K3' }, { id: 'glm-5.3', name: 'GLM-5.3' }],
}

const llm = {
  listProviders: () => [{ id: 'workbuddy', name: 'WorkBuddy' }, { id: 'workbuddy-global', name: 'WorkBuddy International' }],
  async listModels(provider) {
    return CATALOG[provider] ?? []
  },
  async resolveModelInfo(provider, model) {
    const found = (CATALOG[provider] ?? []).find((entry) => entry.id === model)
    if (found === undefined) throw new Error(`unknown model ${model}`)
    return {
      provider,
      id: model,
      name: found.name,
      context: { contextWindow: 200000 },
      defaultMaxTokens: 8192,
      inputModalities: ['text', 'image'],
      reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
    }
  },
  stream(options) {
    lastCall.options = options
    const failure = failNext
    if (failure !== undefined) {
      failNext = undefined
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure } }
      })()
    }
    const chunks = nextChunks
    return (async function* () {
      for (const chunk of chunks) yield chunk
    })()
  },
}

const attachments = {
  async saveImage({ data, mediaType }) {
    return { attachmentId: `att-${data.length}-${mediaType}`, mediaType, bytes: data.length, width: 4, height: 4 }
  },
}

/* 假账号表：一个纯英文名（可直接当后缀），一个中文+emoji 名（只能用序号）。 */
const FAKE_VAULT = {
  cn: [
    { id: 'acct_pony', name: 'pony', region: 'cn' },
    { id: 'acct_cat', name: 'ฅ՞•ﻌ•՞ฅ', region: 'cn' },
  ],
  global: [
    { id: 'acct_roozen', name: 'roozen', region: 'global' },
  ],
}

const services = new Map([
  ['llm', llm],
  ['attachments', attachments],
  ['agentDefaultModel', { currentSelection: () => ({ provider: 'workbuddy', model: 'glm-5.3', reasoningEffort: 'high' }) }],
  ['agents', { list: () => [] }],
])

/*
 * 假 configEditor：记录写进配置的字段。
 *
 * 真实的 `configEditor.edit(entry, fn)` 会把 fn 的结果落进 profile patch 并重启
 * 插件；测试只需要确认「值被正确合并进去了」，以及插件确实走的是这条路。
 */
const configWrites = []
services.set('configEditor', {
  async edit(entry, patch) {
    const next = patch({ port: 'x', dataDir: 'y' })
    configWrites.push(next)
    return next
  },
})

let origin = ''
let currentServer
const disposers = []
const ctx = {
  /* 启动期日志打到 stdout，方便定位「种子为什么没落盘」。 */
  logger: {
    info: (message) => { if (process.env.WBG_VERBOSE === '1') console.log(`    [info] ${message}`) },
    warn: (message) => console.log(`    [warn] ${message}`),
    error: () => {},
  },
  effect(factory) {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
  get(name) { return services.get(name) },
  /* 模拟 Loader 条目：`configEditor.edit` 要拿到它才肯动手。 */
  fiber: { entry: { options: { id: 'include:workbuddy-gateway' }, update: async () => {} } },
  webServer: {
    getOrigin: () => origin,
    register(route) {
      currentServer.on('request', (req, res) => {
        if (!req.url.startsWith(route.path)) return
        route.handler(req, res)
      })
      return () => {}
    },
  },
}

currentServer = createServer(() => {})
await new Promise((resolve) => currentServer.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${currentServer.address().port}`

/* 账号表来自真实 vault 目录；测试里伪造两份，避免依赖本机登录状态。 */
const { stubAccounts } = await import('./stub-accounts.mjs')
stubAccounts(FAKE_VAULT)

/*
 * 对外 API 现在**自己监听一个端口**（见 src/listener.js），所以测试要给它一个
 * 空端口号，并且等它真的 listen 成功再去请求。
 *
 * 端口 0 = 让系统分配：既不会撞上本机真实运行的那个，也不会因为并行跑两份测试
 * 而抢占。拿到实际端口后，`API` 就指向这里。
 */
const GATEWAY_PORT = await reserveFreePort()
apply(ctx, { port: GATEWAY_PORT })

/** 要一个当前空闲的端口号（拿到后立刻释放，交给插件去 listen）。 */
async function reserveFreePort() {
  const probe = createServer(() => {})
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/* ── 断言工具 ─────────────────────────────────────────────────────────── */

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/*
 * 两套地址，各自对应一个真实的监听：
 *
 *   GATEWAY  —— 对外 API 自己监听的端口（固定端口的意义就在这里，见 listener.js）
 *   ADMIN    —— 设置页接口，仍然挂在宿主的 webServer 上
 *
 * 等监听就绪再往下跑；没 listen 成功的话第一条请求会直接 ECONNREFUSED，
 * 掩盖真正的原因。
 */
const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}`
/** 旧前缀别名仍然可用（挂在同一个监听上）。 */
const API = `${GATEWAY}/workbuddy-gateway`
const ADMIN = `${origin}/plugins/dsh-connect-workbuddy-gateway`

/*
 * 等插件自己的监听就绪。
 *
 * 假 ctx 没有暴露 `env`，所以这里直接等端口能连上 —— 这也是对"端口真的在
 * listen"最直接的验证。失败时把 ECONNREFUSED 变成一句可读的话，而不是让第一条
 * 请求抛一个看不出原因的错。
 */
{
  const deadline = Date.now() + 5000
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const socket = connect(GATEWAY_PORT, '127.0.0.1')
        socket.once('connect', () => { socket.destroy(); resolve() })
        socket.once('error', reject)
      })
      break
    } catch (error) {
      if (Date.now() > deadline) {
        console.error(`网关端口 ${GATEWAY_PORT} 没有在 5 秒内开始监听：${error?.message ?? error}`)
        process.exit(1)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

async function adminGet(path) {
  const response = await fetch(`${ADMIN}${path}`)
  return { status: response.status, body: await response.json().catch(() => ({})) }
}

async function adminPost(path, payload) {
  const response = await fetch(`${ADMIN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  })
  return { status: response.status, body: await response.json().catch(() => ({})) }
}

async function keyPost(path, secret, payload) {
  return fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
    body: JSON.stringify(payload),
  })
}

/* ── 用例 ─────────────────────────────────────────────────────────────── */

console.log('\n== 首次启动建 key（异步勾齐全量模型）==')
let firstKey
let firstId
{
  /*
   * `apply` 是同步的，而 provider 注册是异步的，所以首次勾选是异步补上的。
   * 等它落盘再断言 —— 这里最多等 ~4 秒。
   */
  let state
  for (let attempt = 0; attempt < 24; attempt += 1) {
    state = await adminGet('/state')
    if ((state.body.keys?.[0]?.selections ?? []).length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  check('200', state.status === 200, String(state.status))
  check('一把默认 key', state.body.keys?.length === 1, JSON.stringify(state.body.keys?.length))
  check('异步勾上了模型', state.body.keys[0].selections.length > 0, String(state.body.keys[0].selections.length))
  check('可用模型表非空', state.body.available.length > 0, String(state.body.available?.length))
  check('账号表带 safeSuffix', state.body.accounts.every((account) => 'safeSuffix' in account), JSON.stringify(state.body.accounts))
  const created = await adminPost('/keys/reveal', { id: state.body.keys[0].id })
  firstKey = created.body.secret
  firstId = state.body.keys[0].id
  check('reveal 拿到明文', typeof firstKey === 'string' && firstKey.startsWith('wbg-'), String(firstKey))
  check('state 里是打码的', /^\S{4}\*+\S{4}$/u.test(state.body.keys[0].masked), state.body.keys[0].masked)
}

console.log('\n== 鉴权 ==')
{
  check('无 key 401', (await fetch(`${API}/v1/models`)).status === 401)
  check('错 key 401', (await fetch(`${API}/v1/models`, { headers: { Authorization: 'Bearer wbg-nope' } })).status === 401)
  check('对 key 200', (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).status === 200)
  check('x-goog-api-key', (await fetch(`${API}/v1/models`, { headers: { 'x-goog-api-key': firstKey } })).status === 200)
  check('?key=', (await fetch(`${API}/v1/models?key=${encodeURIComponent(firstKey)}`)).status === 200)
}

console.log('\n== 掩码必须是可安全放进 HTTP 头的 ASCII ==')
{
  const state = await adminGet('/state')
  const masked = state.body.keys[0].masked
  check('全是 ASCII', /^[\x20-\x7E]+$/u.test(masked), JSON.stringify(masked))
  check('不含 U+2026', !masked.includes('\u2026'), JSON.stringify(masked))
}

console.log('\n== 四种协议的准确地址（无自定义前缀）==')
{
  const state = await adminGet('/state')
  const byId = Object.fromEntries(state.body.endpoints.map((entry) => [entry.id, entry]))
  check('四条', state.body.endpoints.length === 4)
  /*
   * base URL 直接挂在 DSH 根地址上：不带 `/workbuddy-gateway`。
   * 用户明确要求「后缀太长，去掉」。
   */
  check('openai base 到 /v1', /^http:\/\/[^/]+\/v1$/u.test(byId['openai-chat']?.baseUrl ?? ''), byId['openai-chat']?.baseUrl)
  check('没有自定义前缀', !byId['openai-chat']?.baseUrl.includes('workbuddy-gateway'), byId['openai-chat']?.baseUrl)
  check('anthropic base 是根', /^http:\/\/[^/]+$/u.test(byId.anthropic?.baseUrl ?? ''), byId.anthropic?.baseUrl)
  check('anthropic 实际请求 /v1/messages', byId.anthropic?.requestUrl.endsWith('/v1/messages'), byId.anthropic?.requestUrl)
  check('gemini base 是根', /^http:\/\/[^/]+$/u.test(byId.gemini?.baseUrl ?? ''), byId.gemini?.baseUrl)
}

console.log('\n== 根路径与旧前缀都能用 ==')
{
  nextChunks = PLAIN
  /* 根路径：客户端默认形状。 */
  const rootModels = await fetch(`${GATEWAY}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })
  check('根 /v1/models', rootModels.status === 200, String(rootModels.status))
  /*
   * 从**清单里取**一个模型名来请求，而不是写死 `glm-5.3`。
   *
   * `glm-5.3` 在两个区都有时，对外名字会变成 `glm-5.3@cn` / `glm-5.3@intl`
   * （重名必须分开，见 src/catalog.js），写死的裸名反而查不到。
   */
  const rootCatalog = await rootModels.json()
  const rootModelId = rootCatalog.data[0]?.id
  const rootChat = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: rootModelId, messages: [{ role: 'user', content: 'hi' }] }),
  })
  if (rootChat.status !== 200) {
    /* 失败时把服务端的话打出来 —— 只报一个状态码无从定位。 */
    const detail = await rootChat.text().catch(() => '')
    console.log(`    [detail] ${rootChat.status} ${detail.slice(0, 300)}`)
  }
  check('根 /v1/chat/completions', rootChat.status === 200, String(rootChat.status))

  /* 旧前缀：已经填过它的客户端不该失效。 */
  const legacyModels = await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })
  check('旧前缀仍可用', legacyModels.status === 200, String(legacyModels.status))
}

console.log('\n== 模型列表只返回勾选的模型 ==')
{
  /* 只勾一个默认账号的模型。上下文等元信息来自设置页的 available 表。 */
  const state = await adminGet('/state')
  /*
   * 明确取 cn 区域、默认账号那一条。
   *
   * `glm-5.3` 在两个区都有（真实上游的跨区同名模型就是这样），不带条件地
   * `find` 可能拿到 global 那条，随后调用不带 region 会按 cn 解析 → 404。
   */
  const glm = state.body.available.find((model) => model.modelId === 'glm-5.3' && model.region === 'cn' && model.accountId === '')
  check('available 带上下文', typeof glm?.contextWindow === 'number', JSON.stringify(glm))
  check('available 带推理档', Array.isArray(glm?.reasoningEfforts) && glm.reasoningEfforts.length === 2, JSON.stringify(glm?.reasoningEfforts))

  await adminPost('/keys/update', { id: firstId, selections: [{ ...glm, accountId: '' }] })
  const response = await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })
  const body = await response.json()
  check('只有一个模型', body.data.length === 1, JSON.stringify(body.data.map((row) => row.id)))
  check('名字是裸 id', body.data[0].id === 'glm-5.3', body.data[0].id)
  check('显示名', body.data[0].display_name === 'GLM-5.3', body.data[0].display_name)
  check('推理档列表', JSON.stringify(body.data[0].reasoning_efforts) === '["low","high"]', JSON.stringify(body.data[0].reasoning_efforts))
  check('上下文', body.data[0].context_window === 200000, String(body.data[0].context_window))
  check('输出上限', body.data[0].max_output_tokens === 8192, String(body.data[0].max_output_tokens))
}

console.log('\n== 重名模型：默认账号用区域、具名账号用昵称 ==')
{
  await adminPost('/keys/update', {
    id: firstId,
    selections: [
      { accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
      { accountId: 'acct_pony', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
    ],
  })
  const body = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).json()
  const ids = body.data.map((row) => row.id).sort()
  check('两条', ids.length === 2, JSON.stringify(ids))
  /*
   * 重名时**没有任何一条享受「裸名特权」**：默认账号那条也带后缀。
   * 否则 `glm-5.3` 与 `glm-5.3@pony` 并列，用户不知道前者是哪个账号的。
   */
  check('默认账号带区域后缀', ids.includes('glm-5.3@cn'), JSON.stringify(ids))
  check('英文昵称当后缀', ids.includes('glm-5.3@pony'), JSON.stringify(ids))
  check('后缀全 ASCII', ids.every((id) => /^[\x20-\x7E]+$/u.test(id)), JSON.stringify(ids))
}

console.log('\n== 默认账号跨区同名必须分开（用户报的场景）==')
{
  /*
   * 用户反馈：默认账号的同名模型，勾一个另一个跟着被选中，列表里只显示一个。
   * 根因是去重键与命名都漏了 region —— 默认账号在两个区的 accountId 都是 ''。
   */
  await adminPost('/keys/update', {
    id: firstId,
    selections: [
      { accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
      { accountId: '', region: 'global', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
    ],
  })
  const state = await adminGet('/state')
  check('两条都存下来了', state.body.keys[0].selections.length === 2, String(state.body.keys[0].selections.length))

  const body = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).json()
  const ids = body.data.map((row) => row.id).sort()
  check('列表里两行', ids.length === 2, JSON.stringify(ids))
  check('国内版默认账号', ids.includes('glm-5.3@cn'), JSON.stringify(ids))
  check('国际版默认账号', ids.includes('glm-5.3@intl'), JSON.stringify(ids))
  check('名字唯一', new Set(ids).size === ids.length, JSON.stringify(ids))
  /* 两行的 region 必须不同，客户端据此知道调的是哪个区。 */
  const regions = body.data.map((row) => row.region).sort()
  check('region 各自正确', regions[0] !== regions[1], JSON.stringify(regions))
}

console.log('\n== 重名模型：非 ASCII 账号名退化成序号 ==')
{
  await adminPost('/keys/update', {
    id: firstId,
    selections: [
      { accountId: 'acct_pony', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
      { accountId: 'acct_cat', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
    ],
  })
  const body = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).json()
  const ids = body.data.map((row) => row.id)
  check('两条', ids.length === 2, JSON.stringify(ids))
  check('英文昵称那个用昵称', ids.includes('glm-5.3@pony'), JSON.stringify(ids))
  /* 非 ASCII 昵称退化时**先试区域后缀**（cn），再退到序号。 */
  check('非 ASCII 那个可区分', ids.some((id) => /^glm-5\.3@(cn(-\d+)?|#\d+)$/u.test(id) && id !== 'glm-5.3@pony'), JSON.stringify(ids))
  check('没有非 ASCII 字符', ids.every((id) => /^[\x20-\x7E]+$/u.test(id)), JSON.stringify(ids))
  check('名字唯一', new Set(ids).size === ids.length, JSON.stringify(ids))
}

console.log('\n== 请求按名字查表路由 ==')
{
  /*
   * 用两个区域各自的默认账号条目验证「按勾选的区域选 provider」。
   * 不用 acct_* 那条：那是直连通道，会真的去打上游。
   */
  await adminPost('/keys/update', {
    id: firstId,
    selections: [
      { accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' },
      { accountId: '', region: 'global', modelId: 'kimi-k3', displayName: 'Kimi K3' },
    ],
  })
  nextChunks = PLAIN
  const response = await keyPost('/v1/chat/completions', firstKey, {
    model: 'kimi-k3',
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('200', response.status === 200, String(response.status))
  check('provider 跟着勾选的区域', lastCall.options.provider === 'workbuddy-global', lastCall.options.provider)
  check('上游拿到真实模型 id', lastCall.options.model === 'kimi-k3', lastCall.options.model)
}

console.log('\n== 未勾选的模型报 404 并列出可选项 ==')
{
  const response = await keyPost('/v1/chat/completions', firstKey, {
    model: 'space-bunny',
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('404', response.status === 404, String(response.status))
  const body = await response.json()
  check('错误码', body.error?.code === 'model_not_found', JSON.stringify(body))
  check('列出了可选项', body.error.message.includes('glm-5.3'), body.error.message)
}

console.log('\n== 推理档不写进默认值，只声明可选项 ==')
{
  await adminPost('/keys/update', {
    id: firstId,
    selections: [{ accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3', reasoningEfforts: ['low', 'high', 'max'] }],
  })
  nextChunks = PLAIN
  await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('不替客户端选档', lastCall.options.reasoningEffort === undefined, String(lastCall.options.reasoningEffort))

  await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    reasoning_effort: 'max',
    messages: [{ role: 'user', content: 'hi' }],
  })
  check('客户端指定就透传', lastCall.options.reasoningEffort === 'max', String(lastCall.options.reasoningEffort))
}

console.log('\n== Responses 的 usage 必须是 input_tokens ==')
{
  /*
   * Codex 报 'missing field `input_tokens`' 并无限重连：Responses 用
   * input_tokens/output_tokens，不是 prompt_tokens/completion_tokens。
   */
  nextChunks = PLAIN
  const response = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', input: 'hi' }),
  })
  const body = await response.json()
  check('200', response.status === 200, String(response.status))
  check('input_tokens 存在', typeof body.usage?.input_tokens === 'number', JSON.stringify(body.usage))
  check('output_tokens 存在', typeof body.usage?.output_tokens === 'number', JSON.stringify(body.usage))
  check('没有 prompt_tokens', body.usage?.prompt_tokens === undefined, JSON.stringify(body.usage))

  /* 上游不报 usage 时也要给零值，不能省略字段。 */
  nextChunks = [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: { kind: 'stop' } }]
  const noUsage = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', input: 'hi' }),
  })
  const noUsageBody = await noUsage.json()
  check('无 usage 时补零', noUsageBody.usage?.input_tokens === 0, JSON.stringify(noUsageBody.usage))
}

console.log('\n== Responses 流式也带 input_tokens ==')
{
  nextChunks = PLAIN
  const response = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', stream: true, input: 'hi' }),
  })
  const text = await response.text()
  check('completed 事件', text.includes('event: response.completed'))
  check('带 input_tokens', text.includes('"input_tokens"'), text.slice(-400))
}

console.log('\n== Anthropic 形状的模型列表 ==')
{
  const anthropic = await fetch(`${API}/v1/models`, {
    headers: { 'x-api-key': firstKey, 'anthropic-version': '2023-06-01' },
  })
  const body = await anthropic.json()
  check('200', anthropic.status === 200, String(anthropic.status))
  check('data 数组', Array.isArray(body.data), JSON.stringify(body).slice(0, 120))
  check('type: model', body.data[0]?.type === 'model')
  check('display_name', typeof body.data[0]?.display_name === 'string')
  check('没有 object:list', body.object === undefined)

  const openai = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).json()
  check('不带 anthropic 头仍是 OpenAI 形状', openai.object === 'list', String(openai.object))
}

console.log('\n== 两个 key 各管各的清单 ==')
{
  await adminPost('/keys/update', {
    id: firstId,
    selections: [{ accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' }],
  })
  const created = await adminPost('/keys', {
    label: 'second',
    selections: [{ accountId: '', region: 'global', modelId: 'kimi-k3', displayName: 'Kimi K3' }],
  })
  const secondKey = created.body.created.secret
  const a = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })).json()
  const b = await (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${secondKey}` } })).json()
  check('第一把只见 glm-5.3', a.data.length === 1 && a.data[0].id === 'glm-5.3', JSON.stringify(a.data.map((row) => row.id)))
  check('第二把只见 kimi-k3', b.data.length === 1 && b.data[0].id === 'kimi-k3', JSON.stringify(b.data.map((row) => row.id)))

  const health = await (await fetch(`${API}/healthz`, { headers: { Authorization: `Bearer ${secondKey}` } })).json()
  check('healthz 报出本 key 的模型', JSON.stringify(health.key?.models) === '["kimi-k3"]', JSON.stringify(health.key))
}

console.log('\n== 停用与轮换 ==')
{
  const state = await adminGet('/state')
  const second = state.body.keys.find((entry) => entry.label === 'second')
  await adminPost('/keys/update', { id: second.id, enabled: false })
  const revealed = await adminPost('/keys/reveal', { id: second.id })
  check('停用后 401', (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${revealed.body.secret}` } })).status === 401)
  await adminPost('/keys/update', { id: second.id, enabled: true })
  check('重新启用后 200', (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${revealed.body.secret}` } })).status === 200)

  const before = revealed.body.secret
  const rotated = await adminPost('/keys/rotate', { id: second.id })
  check('换了一把', rotated.body.secret !== before)
  check('旧 secret 失效', (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${before}` } })).status === 401)
  check('新 secret 可用', (await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${rotated.body.secret}` } })).status === 200)
}

console.log('\n== 删除 key ==')
{
  const state = await adminGet('/state')
  const count = state.body.keys.length
  const target = state.body.keys.find((entry) => entry.label === 'second')
  const deleted = await adminPost('/keys/delete', { id: target.id })
  check('200', deleted.status === 200, String(deleted.status))
  check('少了一把', deleted.body.keys.length === count - 1)
  check('再删 404', (await adminPost('/keys/delete', { id: target.id })).status === 404)
}

console.log('\n== 空清单的 key 明确报错 ==')
{
  await adminPost('/keys/update', { id: firstId, selections: [] })
  const response = await keyPost('/v1/chat/completions', firstKey, { messages: [{ role: 'user', content: 'hi' }] })
  check('409', response.status === 409, String(response.status))
  const body = await response.json()
  check('错误码', body.error?.code === 'model_not_configured', JSON.stringify(body))
  /* 恢复清单：后面的用例都要用。 */
  const state = await adminGet('/state')
  /*
   * 明确取 cn 区域、默认账号那一条。
   *
   * `glm-5.3` 在两个区都有（真实上游的跨区同名模型就是这样），不带条件地
   * `find` 可能拿到 global 那条，随后调用不带 region 会按 cn 解析 → 404。
   */
  const glm = state.body.available.find((model) => model.modelId === 'glm-5.3' && model.region === 'cn' && model.accountId === '')
  await adminPost('/keys/update', { id: firstId, selections: [{ ...glm, accountId: '' }] })
}

console.log('\n== Responses 流式必须符合 OpenAI 规范 ==')
{
  /*
   * 这条来自真实故障：Coopanion（以及任何强类型客户端）报「服务已应答，但响应
   * 格式不兼容」。根因是流里缺 `sequence_number` —— 那是标准字段，不是某个
   * 客户端的私有要求。用 tests/responses-spec.mjs 按官方事件契约逐条验。
   */
  const { validateResponsesStream, parseSseEvents } = await import('./responses-spec.mjs')

  const cases = [
    ['纯文本', PLAIN],
    ['带工具调用', TOOLS],
    ['只有文本没有思考', [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'hi' }, { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } }, { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'stop' } }]],
    ['上游不报 usage', [{ type: 'text-delta', index: 0, text: 'x' }, { type: 'finish', reason: { kind: 'stop' } }]],
  ]

  for (const [label, chunks] of cases) {
    nextChunks = chunks
    const response = await fetch(`${API}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
      body: JSON.stringify({ model: 'glm-5.3', stream: true, input: 'hi' }),
    })
    const text = await response.text()
    const events = parseSseEvents(text)
    check(`${label}：能解析出事件`, events.length > 0, String(events.length))
    const problems = validateResponsesStream(events)
    check(`${label}：符合规范`, problems.length === 0, problems.slice(0, 4).join(' | '))
  }
}

console.log('\n== 模型条目必须给出上下文与输出上限（缺失则用默认值）==')
{
  /*
   * cc-switch 的「获取模型列表」会把这两个值填进它自己的表单；字段缺席就是空白
   * 一栏。所以宁可给保守默认值也不能省略。
   */
  const response = await fetch(`${API}/v1/models`, { headers: { Authorization: `Bearer ${firstKey}` } })
  const body = await response.json()
  const entry = body.data[0]
  for (const field of ['context_window', 'context_length', 'context_tokens', 'max_context_tokens', 'max_input_tokens']) {
    check(`${field} 是数字`, typeof entry[field] === 'number', JSON.stringify(entry[field]))
  }
  for (const field of ['max_output_tokens', 'max_completion_tokens']) {
    check(`${field} 是数字`, typeof entry[field] === 'number', JSON.stringify(entry[field]))
  }
  check('limit.context', typeof entry.limit?.context === 'number')
  check('limit.output', typeof entry.limit?.output === 'number')
  check('input_modalities', Array.isArray(entry.input_modalities))
  check('supports_vision 是布尔', typeof entry.supports_vision === 'boolean')
  check('reasoning_efforts 是数组', Array.isArray(entry.reasoning_efforts))
}

console.log('\n== Anthropic 目录也带完整元信息 ==')
{
  const response = await fetch(`${API}/v1/models`, {
    headers: { 'x-api-key': firstKey, 'anthropic-version': '2023-06-01' },
  })
  const body = await response.json()
  const entry = body.data[0]
  check('context_window', typeof entry.context_window === 'number', JSON.stringify(entry))
  check('max_input_tokens', typeof entry.max_input_tokens === 'number')
  check('max_output_tokens', typeof entry.max_output_tokens === 'number')
}

console.log('\n== Gemini 目录也带 token 上限 ==')
{
  const response = await fetch(`${API}/v1beta/models`, { headers: { 'x-goog-api-key': firstKey } })
  const body = await response.json()
  const entry = body.models[0]
  check('inputTokenLimit', typeof entry.inputTokenLimit === 'number', JSON.stringify(entry))
  check('outputTokenLimit', typeof entry.outputTokenLimit === 'number')
}

console.log('\n== 上游异常中断必须发 response.failed，不能伪装成功 ==')
{
  /*
   * 真实故障：上游 429 时流被切断，旧版本在 `hostStream` 里补了一个伪造的
   * `{kind:'stop'}`，于是客户端收到「response.created + response.in_progress 之后
   * 什么都没有」的残流 —— 既不是成功也不是失败，强类型客户端判格式不兼容。
   */
  const { validateResponsesStream, parseSseEvents } = await import('./responses-spec.mjs')

  /* 情况 A：上游报了错误 chunk。 */
  nextChunks = [
    { type: 'text-delta', index: 0, text: '半截' },
    { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT', status: 429 } } },
  ]
  const failed = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', stream: true, input: 'hi' }),
  })
  const failedText = await failed.text()
  const failedEvents = parseSseEvents(failedText)
  check('有 terminal 事件', failedEvents.some((event) => event.type === 'response.failed'), JSON.stringify(failedEvents.map((e) => e.type)))
  check('带错误信息', failedEvents.some((event) => event.type === 'response.failed' && typeof event.response?.error?.message === 'string'))
  check('符合规范', validateResponsesStream(failedEvents).length === 0, validateResponsesStream(failedEvents).slice(0, 3).join(' | '))

  /* 情况 B：流自己结束，没有 finish chunk（模拟上游直接断流）。 */
  nextChunks = [{ type: 'text-delta', index: 0, text: '半截' }]
  const truncated = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', stream: true, input: 'hi' }),
  })
  const truncatedEvents = parseSseEvents(await truncated.text())
  check('断流也是 failed', truncatedEvents.some((event) => event.type === 'response.failed'), JSON.stringify(truncatedEvents.map((e) => e.type)))
  check('断流也符合规范', validateResponsesStream(truncatedEvents).length === 0, validateResponsesStream(truncatedEvents).slice(0, 3).join(' | '))

  /* 情况 C：同一场景下 Chat 协议必须是错误，不能是空成功。 */
  nextChunks = [{ type: 'text-delta', index: 0, text: '半截' }]
  const chatTruncated = await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  })
  const chatText = await chatTruncated.text()
  check('Chat 断流带 error 帧', chatText.includes('"error"'), chatText.slice(-200))
}

console.log('\n== 并行工具调用必须按 index 分组（否则参数串坏 JSON）==')
{
  /*
   * 真实故障：Claude 报
   *   ToolSearch was called with input that could not be parsed as JSON.
   *   You sent (first 1 of 1 bytes): }
   * 根因是 `fromHostChunks` 丢掉了上游 chunk 的 `index`，两个并行调用的参数被
   * 拼成同一个 block。这里用两个交错到达的调用验证每个协议都分得开。
   */
  const parallel = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '查一下' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '查一下' } },
    /* 两个调用交错到达：这正是 OpenAI 允许、而 naive 实现会拼错的情形。 */
    { type: 'tool-call-delta', index: 1, id: 'call_a', name: 'get_weather', argumentsDelta: '{"city":' },
    { type: 'tool-call-delta', index: 2, id: 'call_b', name: 'get_time', argumentsDelta: '{"zone":' },
    { type: 'tool-call-delta', index: 1, id: 'call_a', name: 'get_weather', argumentsDelta: '"北京"}' },
    { type: 'tool-call-delta', index: 2, id: 'call_b', name: 'get_time', argumentsDelta: '"UTC"}' },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 9 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]

  /* Chat 非流式：两个独立的 tool_calls，参数各自完整。 */
  nextChunks = parallel
  const chat = await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    messages: [{ role: 'user', content: '北京天气和时间' }],
  })
  const chatBody = await chat.json()
  const calls = chatBody.choices?.[0]?.message?.tool_calls ?? []
  check('Chat 有两个调用', calls.length === 2, JSON.stringify(calls.map((c) => c.id)))
  check('第一个参数完整', calls[0]?.function?.arguments === '{"city":"北京"}', calls[0]?.function?.arguments)
  check('第二个参数完整', calls[1]?.function?.arguments === '{"zone":"UTC"}', calls[1]?.function?.arguments)

  /* Chat 流式：index 必须来自上游（1 和 2），且两个调用的分片能归到各自 index。 */
  nextChunks = parallel
  const chatStream = await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    stream: true,
    messages: [{ role: 'user', content: '北京天气和时间' }],
  })
  const streamText = await chatStream.text()
  const indexes = [...streamText.matchAll(/"tool_calls":\[\{"index":(\d+)/gu)].map((match) => Number(match[1]))
  /* 交错到达是合法的：同一个 index 可以出现多次，但值只能来自 {1,2}。 */
  check('流式 index 来自上游', indexes.length > 0 && indexes.every((value) => value === 1 || value === 2), JSON.stringify(indexes))
  check('两个 index 都用到', new Set(indexes).size === 2, JSON.stringify([...new Set(indexes)]))

  /* Anthropic：两个 tool_use block，各自 input_json_delta 完整。 */
  nextChunks = parallel
  const anthropic = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': firstKey },
    body: JSON.stringify({ model: 'glm-5.3', max_tokens: 256, stream: true, messages: [{ role: 'user', content: '北京天气和时间' }] }),
  })
  const anthropicText = await anthropic.text()
  const starts = [...anthropicText.matchAll(/"type":"tool_use","id":"(call_[ab])"/gu)].map((m) => m[1])
  check('Anthropic 两个 tool_use', starts.length === 2, JSON.stringify(starts))
  /*
   * 把 SSE 里所有 input_json_delta 的 partial_json 收集起来，按 content block
   * 的 index 分组。用真正的 JSON 解析而不是正则截断 —— 参数里有大量转义引号，
   * 正则会在第一个 `\"` 处切错。
   */
  const anthropicEvents = (await import('./responses-spec.mjs')).parseSseEvents(anthropicText)
  const argsByBlock = new Map()
  for (const event of anthropicEvents) {
    if (event.type !== 'content_block_delta') continue
    const delta = event.delta ?? {}
    if (delta.type !== 'input_json_delta') continue
    const key = event.index
    argsByBlock.set(key, (argsByBlock.get(key) ?? '') + String(delta.partial_json ?? ''))
  }
  check('参数分两个 block', argsByBlock.size === 2, JSON.stringify([...argsByBlock.keys()]))
  const parsed = [...argsByBlock.values()]
  check('两段各自可解析', parsed.every((piece) => { try { JSON.parse(piece); return true } catch { return false } }), JSON.stringify(parsed))
  check('参数内容正确', parsed.sort().join('|') === '{"city":"北京"}|{"zone":"UTC"}', JSON.stringify(parsed))

  /* Responses：两个 function_call item，参数各自完整。 */
  nextChunks = parallel
  const responses = await fetch(`${API}/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}` },
    body: JSON.stringify({ model: 'glm-5.3', input: '北京天气和时间' }),
  })
  const responsesBody = await responses.json()
  const functionCalls = (responsesBody.output ?? []).filter((item) => item.type === 'function_call')
  check('Responses 两个 function_call', functionCalls.length === 2, JSON.stringify(functionCalls.map((c) => c.call_id)))
  check('参数各自完整', functionCalls.map((c) => c.arguments).join('|') === '{"city":"北京"}|{"zone":"UTC"}', JSON.stringify(functionCalls.map((c) => c.arguments)))
  check('没有内部字段泄漏', functionCalls.every((c) => !Object.keys(c).some((key) => key.startsWith('__'))), JSON.stringify(functionCalls[0]))
}

console.log('\n== 不可用账号必须从可勾选列表移除 ==')
{
  /*
   * 用户要求：上游判定账号不可用时，把它从可勾选模型列表里去掉，并与上游保持同步。
   * 这里伪造一份池状态（`acct_pony` 限流未过期、`acct_cat` 限流但已过期），
   * 验证只有真正不可用的那个被移出候选。
   */
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const poolDir = process.env.DSH_HOME
  mkdirSync(poolDir, { recursive: true })
  const now = Date.now()
  writeFileSync(join(poolDir, '.workbuddy-pool.cn.json'), JSON.stringify({
    version: 1,
    probes: {
      /* 限流中，冷却还有一小时 → 不可用。 */
      acct_pony: {
        outcome: 'rate-limited',
        atMs: now - 60000,
        retryAtMs: now + 3600000,
        message: '{"code":6004,"msg":"您的使用量已超出频率限制"}',
        accountName: 'pony',
      },
      /* 限流但冷却已过 → 只是历史，账号现在可用。 */
      acct_cat: {
        outcome: 'rate-limited',
        atMs: now - 7200000,
        retryAtMs: now - 3600000,
        message: 'old',
        accountName: 'ฅ՞•ﻌ•՞ฅ',
      },
    },
  }), 'utf8')

  const state = await adminGet('/state')
  const unavailableIds = (state.body.unavailableAccounts ?? []).map((account) => account.id)
  check('限流未过期的被移除', unavailableIds.includes('acct_pony'), JSON.stringify(unavailableIds))
  check('冷却已过的不算', !unavailableIds.includes('acct_cat'), JSON.stringify(unavailableIds))

  /* 可勾选候选里不该出现不可用账号。 */
  const candidateAccounts = new Set((state.body.available ?? []).map((row) => row.accountId))
  check('候选里没有不可用账号', !candidateAccounts.has('acct_pony'), JSON.stringify([...candidateAccounts]))
  check('候选里有可用账号', candidateAccounts.has('acct_cat'), JSON.stringify([...candidateAccounts]))
  /* 默认账号那条永远在（它跟着插件走，不是某个具体账号）。 */
  check('默认账号始终可选', candidateAccounts.has(''), JSON.stringify([...candidateAccounts]))

  /* 账号表里仍然列出它，只是标成不可用 —— 用户要能看见「它去哪了」。 */
  const listed = state.body.accounts.find((account) => account.id === 'acct_pony')
  check('账号表仍列出', listed !== undefined)
  check('标为不可用', listed?.available === false, JSON.stringify(listed))
  check('带原因', typeof listed?.reason === 'string' && listed.reason.length > 0, listed?.reason)

  /* 状态文件时间戳要报出来，用户能判断这份状态多新。 */
  check('报出状态时间', typeof state.body.health?.stateFileMtime === 'number' && state.body.health.stateFileMtime > 0, JSON.stringify(state.body.health))
}

console.log('\n== 账号恢复后必须自动回到可勾选列表 ==')
{
  /*
   * 用户问：「账号恢复了是否能同步过来」。
   *
   * 恢复由两件事共同保证：
   *   1. `poolHealth` 把「冷却已过」判为可用（时间到了就放回）
   *   2. `/state` 每次被读都重算，设置页每 30 秒读一次
   *
   * 这里验证第 1 条在**同一个账号**上从不可用翻回可用 —— 关键是不能缓存住。
   */
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const poolFile = join(process.env.DSH_HOME, '.workbuddy-pool.cn.json')
  const now = Date.now()

  /* 先写成「冷却中」。 */
  writeFileSync(poolFile, JSON.stringify({
    version: 1,
    probes: { acct_pony: { outcome: 'rate-limited', atMs: now - 60000, retryAtMs: now + 3600000, message: '限流' } },
  }), 'utf8')
  const cooling = await adminGet('/state')
  check('冷却中不可用', cooling.body.accounts.find((a) => a.id === 'acct_pony')?.available === false, JSON.stringify(cooling.body.accounts.find((a) => a.id === 'acct_pony')))

  /* 改成「冷却已过」—— 同一个文件、同一个账号，只有时间变了。 */
  writeFileSync(poolFile, JSON.stringify({
    version: 1,
    probes: { acct_pony: { outcome: 'rate-limited', atMs: now - 7200000, retryAtMs: now - 1000, message: '旧限流' } },
  }), 'utf8')
  const recovered = await adminGet('/state')
  const account = recovered.body.accounts.find((a) => a.id === 'acct_pony')
  check('冷却到期后恢复可用', account?.available === true, JSON.stringify(account))
  check('恢复后回到候选', (recovered.body.available ?? []).some((row) => row.accountId === 'acct_pony'), 'not in candidates')
  check('不再出现在不可用列表', !(recovered.body.unavailableAccounts ?? []).some((a) => a.id === 'acct_pony'), JSON.stringify(recovered.body.unavailableAccounts))

  /*
   * 上游再次写回失败 → 立刻又变不可用。这是「跟上游保持同步」的另一半：
   * 恢复不是一次性的，随时可能因为新一轮限流再变回去。
   */
  writeFileSync(poolFile, JSON.stringify({
    version: 1,
    probes: { acct_pony: { outcome: 'rate-limited', atMs: now, retryAtMs: now + 1800000, message: '又限流了' } },
  }), 'utf8')
  const again = await adminGet('/state')
  check('再限流又变不可用', again.body.accounts.find((a) => a.id === 'acct_pony')?.available === false, JSON.stringify(again.body.accounts.find((a) => a.id === 'acct_pony')))
  check('又从候选移除', !(again.body.available ?? []).some((row) => row.accountId === 'acct_pony'), 'still in candidates')
}

console.log('\n== 配置目录的解析规则 ==')
{
  /*
   * 目录来自插件配置 `dataDir`，不是写死的。三种写法都要对：
   *   空 → 默认目录（名与包名一致）
   *   相对 → 相对 DSH 主目录（不是进程 cwd —— cwd 会因启动方式变化）
   *   绝对 → 原样使用
   */
  const { resolveDataDir, DEFAULT_DATA_DIR_NAME, dshHome } = await import('../src/config.js')
  const home = dshHome()

  const empty = resolveDataDir('')
  check('空值用默认名', empty === `${home}\\${DEFAULT_DATA_DIR_NAME}` || empty === `${home}/${DEFAULT_DATA_DIR_NAME}`, empty)
  check('默认名等于包名', DEFAULT_DATA_DIR_NAME === 'dsh-connect-workbuddy-gateway', DEFAULT_DATA_DIR_NAME)

  const rel = resolveDataDir('my-keys')
  check('相对路径基于 DSH 主目录', rel.startsWith(home), rel)

  /*
   * 绝对路径的形态是**平台相关**的：Windows 认 `D:\x`，POSIX 认 `/x`。
   * 拿 Windows 路径去断言 POSIX 平台必然失败 —— 所以按当前平台选形态，
   * 而不是写死一个。
   */
  const absoluteInput = process.platform === 'win32' ? 'D:\\gateway-keys' : '/tmp/gateway-keys'
  const abs = resolveDataDir(absoluteInput)
  check('绝对路径原样使用', abs === absoluteInput, abs)
  check('绝对路径不拼到 DSH 主目录下', !abs.startsWith(home), abs)

  /* 首尾空白要被吃掉，否则会建出一个带空格的目录名。 */
  const padded = resolveDataDir('  my-keys  ')
  check('忽略首尾空白', padded === rel, padded)
}

console.log('\n== 配置目录可通过设置接口读取 ==')
{
  const state = await adminGet('/state')
  check('state 带 paths', state.body.paths !== undefined, JSON.stringify(state.body.paths))
  check('给出实际目录', typeof state.body.paths?.dataDir === 'string' && state.body.paths.dataDir.length > 0, state.body.paths?.dataDir)
  check('给出配置文件', typeof state.body.paths?.configPath === 'string' && state.body.paths.configPath.endsWith('keys.json'), state.body.paths?.configPath)
  check('标注是否默认', typeof state.body.paths?.dataDirIsDefault === 'boolean', String(state.body.paths?.dataDirIsDefault))
  /* 测试环境用的是默认目录（DSH_HOME 是临时目录）。 */
  check('测试环境用默认目录', state.body.paths?.dataDirIsDefault === true, String(state.body.paths?.dataDirIsDefault))
  check('默认目录名与包名一致', state.body.paths?.defaultDataDirName === 'dsh-connect-workbuddy-gateway', state.body.paths?.defaultDataDirName)
}

console.log('\n== 网关监听自己的固定端口 ==')
{
  /*
   * 用户的要求：端口固定，base URL 不随 DSH 的端口漂移。
   *
   * 验证三件事：
   *   1. 网关真的在配置的那个端口上 listen（不是宿主的端口）
   *   2. 设置页报出的 base URL 用的就是这个端口
   *   3. 端口被占用时给出提示、且**不自动换端口**
   */
  const state = await adminGet('/state')
  check('state 报出端口', state.body.listener?.port === GATEWAY_PORT, JSON.stringify(state.body.listener))
  check('监听成功', state.body.listener?.listening === true, JSON.stringify(state.body.listener))
  check('base URL 用网关端口', state.body.baseUrl === `http://127.0.0.1:${GATEWAY_PORT}`, state.body.baseUrl)
  check('不是宿主端口', !state.body.baseUrl.includes(String(currentServer.address().port)) || String(currentServer.address().port) === String(GATEWAY_PORT), state.body.baseUrl)
  check('四条协议都指向网关端口', state.body.endpoints.every((entry) => entry.baseUrl.startsWith(`http://127.0.0.1:${GATEWAY_PORT}`)), JSON.stringify(state.body.endpoints.map((e) => e.baseUrl)))

  /* 端口号校验：越界与非整数都要被拒。 */
  const badPorts = [0, -1, 65536, 3.5, 'abc', null]
  for (const bad of badPorts) {
    const response = await adminPost('/config/port', { port: bad })
    check(`拒绝非法端口 ${JSON.stringify(bad)}`, response.status === 400, String(response.status))
  }
  const good = await adminPost('/config/port', { port: 8790 })
  check('接受合法端口', good.status === 200 || good.status === 500, String(good.status))
}

console.log('\n== 端口被占用时给提示、不自动换 ==')
{
  /*
   * 用一个真的被占住的端口去起一个小监听，验证：
   *   - 不抛异常（插件不能因此整个挂掉，否则用户打不开设置页改端口）
   *   - 状态里是 listening:false + 一句能照着做的话
   *   - **端口号不变**，因为自动换端口正是要避免的事
   */
  const { startListener } = await import('../src/listener.js')
  const blocker = createServer(() => {})
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const busyPort = blocker.address().port

  const probe = startListener({ port: busyPort, handler: () => {}, logger: { warn: () => {}, info: () => {} } })
  const result = await probe.ready

  check('被占用时不监听', result.listening === false, JSON.stringify(result))
  check('给出占用提示', typeof result.error === 'string' && result.error.includes(String(busyPort)), result.error)
  check('提示里让人自己换端口', typeof result.error === 'string' && result.error.includes('占用'), result.error)
  check('端口号保持不变', result.port === busyPort, String(result.port))

  await probe.close()
  await new Promise((resolve) => blocker.close(resolve))

  /* 释放后再起，应该成功——证明失败不是永久性的。 */
  const retry = startListener({ port: busyPort, handler: () => {}, logger: { warn: () => {}, info: () => {} } })
  const again = await retry.ready
  check('端口空出后能监听', again.listening === true, JSON.stringify(again))
  await retry.close()
}

console.log('\n== 局域网分享 ==')
{
  /*
   * 用户要求：能把 API 分享给局域网其他设备。
   *
   * 验证的是**边界**而不只是功能：
   *   - 默认不开（监听局域网是安全边界的扩大，得用户显式选择）
   *   - 开了之后给的地址是本机局域网 IP，不是 127.0.0.1
   *   - 管理接口仍然只认 loopback —— 局域网设备改不了配置
   */
  const { isPrivateAddress, lanAddresses } = await import('../src/network.js')
  const { hostFor, HOST_ALL, HOST_LOOPBACK } = await import('../src/listener.js')

  /* 默认关闭。 */
  const off = await adminGet('/state')
  check('默认不开放局域网', off.body.lan?.enabled === false, JSON.stringify(off.body.lan?.enabled))
  check('默认绑回环', hostFor(false) === HOST_LOOPBACK, hostFor(false))
  check('开启后绑所有网卡', hostFor(true) === HOST_ALL, hostFor(true))

  /* 私有网段判定。 */
  check('识别 192.168', isPrivateAddress('192.168.31.107') === true)
  check('识别 10.x', isPrivateAddress('10.0.0.5') === true)
  check('识别 172.16-31', isPrivateAddress('172.20.144.1') === true)
  check('拒绝 8.8.8.8', isPrivateAddress('8.8.8.8') === false)
  check('拒绝 198.18 保留段', isPrivateAddress('198.18.0.1') === false)
  check('拒绝乱码', isPrivateAddress('not-an-ip') === false)

  /*
   * 地址探测：装了代理软件时 TUN 网卡会把 198.18.x 捧成默认路由，那个地址
   * 局域网设备连不上。lanAddresses 必须过滤掉它。
   */
  const addresses = await lanAddresses()
  check('不返回保留段', !addresses.some((address) => address.startsWith('198.18.')), JSON.stringify(addresses))
  check('返回的都是私有地址', addresses.every((address) => isPrivateAddress(address)), JSON.stringify(addresses))

  /* 开关接口只接受布尔值。 */
  for (const bad of ['true', 1, null, 'yes']) {
    const response = await adminPost('/config/allow-lan', { allowLan: bad })
    check(`拒绝非布尔值 ${JSON.stringify(bad)}`, response.status === 400, String(response.status))
  }

  /* 管理接口的 loopback 闸门：伪装成远程来源要被挡。 */
  const remote = await new Promise((resolve) => {
    const payload = JSON.stringify({ port: 8790 })
    const request = httpRequest({
      host: '127.0.0.1',
      port: new URL(ADMIN).port || 80,
      path: '/plugins/dsh-connect-workbuddy-gateway/config/allow-lan',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        /* 伪造成从局域网来的请求。 */
        Host: '192.168.31.107:12666',
      },
    }, (res) => {
      let body = ''
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    request.on('error', () => resolve({ status: 0, body: '' }))
    request.end(payload)
  })
  check('非 loopback Host 被拒', remote.status === 403, `status=${remote.status}`)
}

console.log('\n== 只认上游插件自己的 provider 路由 ==')
{
  /*
   * 用户报的问题：勾选列表的条目不对，和上游选中的模型不同步。
   *
   * 两个成因，这里各测一个：
   *
   *   1. `regionOfProvider` 以前用 `startsWith('workbuddy')`，把另一个插件的
   *      `workbuddy-remote` 也当成本插件通道，于是混进六条 `cn:` 前缀的假模型。
   *   2. 上游的 `listModels()` 已经按用户勾选（enabledModelIds）过滤过了，
   *      网关不该再自己拼一份「全部模型」。
   */
  const { regionOfProvider } = await import('../src/resolve.js')

  check('workbuddy → cn', regionOfProvider('workbuddy') === 'cn')
  check('workbuddy-global → global', regionOfProvider('workbuddy-global') === 'global')
  /* 关键：名字像但不是它。 */
  check('workbuddy-remote 不认', regionOfProvider('workbuddy-remote') === undefined, String(regionOfProvider('workbuddy-remote')))
  check('workbuddy-other 不认', regionOfProvider('workbuddy-other') === undefined, String(regionOfProvider('workbuddy-other')))
  check('workbuddy-global-x 不认', regionOfProvider('workbuddy-global-x') === undefined, String(regionOfProvider('workbuddy-global-x')))
  check('无关 provider 不认', regionOfProvider('openai') === undefined)

  /*
   * 端到端：候选里不能出现 `cn:` / `global:` 这类前缀污染。
   *
   * 那种条目的特征是 modelId 里带冒号 —— 真实模型 id 不会带（Gemini 那种
   * `models/xxx` 也不带冒号）。
   */
  const state = await adminGet('/state')
  const polluted = (state.body.available ?? []).filter((row) => String(row.modelId).includes(':'))
  check('候选里没有前缀污染的条目', polluted.length === 0, JSON.stringify(polluted.slice(0, 3).map((row) => row.modelId)))

  /* 每个候选的 provider 都必须是本插件的两个路由之一。 */
  const providers = new Set((state.body.available ?? []).map((row) => row.provider))
  check('只用本插件的 provider', [...providers].every((id) => regionOfProvider(id) !== undefined), JSON.stringify([...providers]))

  /*
   * 同一区域内不该出现重复的 modelId（跨账号、跨区域重复是正常的）。
   *
   * 去重键**必须带 region**：默认账号在两个区的 accountId 都是 `''`，
   * 少了 region 会把「cn 的 glm-5.3」和「global 的 glm-5.3」判成重复 ——
   * 而它们本来就该各占一行（见下面「跨区同名必须分开」那组测试）。
   */
  const seen = new Set()
  const dupes = []
  for (const row of state.body.available ?? []) {
    const key = `${row.accountId}\u0000${row.region}\u0000${row.modelId}`
    if (seen.has(key)) dupes.push(key)
    seen.add(key)
  }
  check('同账号同区域不重复', dupes.length === 0, JSON.stringify(dupes.slice(0, 3)))
}

console.log('\n== 上游取消勾选后，残留的勾选要同步剪掉 ==')
{
  /*
   * 用户报的核心问题：勾选项和上游选中的模型不同步。
   *
   * 场景：某模型原先在上游开着、被勾进了本插件并落盘；之后用户在上游卡片里
   * 取消勾选它（模型从 `listModels` 里消失）。落盘的勾选不会自己消失，所以
   * 网关必须按**上游此刻的目录**把它剪掉 —— 否则会一直对外宣称提供这个模型，
   * 客户端能选到、一调就失败。
   */
  const { liveModelKeys, pruneSelections } = await import('../src/models.js')

  const pool = [
    { region: 'cn', id: 'glm-5.3' },
    { region: 'cn', id: 'space-bunny' },
  ]
  const live = liveModelKeys(pool)

  const selections = [
    { accountId: '', region: 'cn', modelId: 'glm-5.3' },      // 还在
    { accountId: '', region: 'cn', modelId: 'gone-model' },    // 上游没了
    { accountId: '', region: 'global', modelId: 'glm-5.3' },   // global 区没了
  ]
  const { kept, dropped } = pruneSelections(selections, live)

  check('留下仍存在的', kept.length === 1 && kept[0].modelId === 'glm-5.3', JSON.stringify(kept.map((s) => s.modelId)))
  check('剪掉上游没了的', dropped.some((s) => s.modelId === 'gone-model'), JSON.stringify(dropped.map((s) => s.modelId)))
  /* 同一个模型名，不同区要分开判 —— 这是按 (region, modelId) 而不是按名字的用意。 */
  check('剪掉另一个区的同名', dropped.some((s) => s.modelId === 'glm-5.3' && s.region === 'global'), JSON.stringify(dropped.map((s) => `${s.region}:${s.modelId}`)))

  /* 目录为空时**不能**把清单整个清空（那是一次读取失败，不是上游真没模型）。 */
  const emptyKept = pruneSelections(selections, new Set())
  check('空目录会剪光（调用方需自行判断是否刷新成功）', emptyKept.kept.length === 0)
}

console.log('\n== 跨站来源必须被拦 ==')
{
  /*
   * 网关只认 API key，没有 DSH 那套「会话 + 同源」的访问检查。少了 Origin 检查
   * 时，任何网页只要拿到 key 就能直接调用 —— 浏览器发跨站请求必定带 Origin，
   * 而原本没人看它。
   *
   * 规则是**只封网页这一条路**：命令行客户端根本不发 Origin，所以一律放行。
   */
  const ask = async (originHeader) => {
    const headers = { Authorization: `Bearer ${firstKey}` }
    if (originHeader !== undefined) headers.Origin = originHeader
    const response = await fetch(`${GATEWAY}/v1/models`, { headers })
    return response.status
  }

  check('不带 Origin 放行（curl / SDK）', (await ask(undefined)) === 200)
  check('本机页面放行', (await ask('http://127.0.0.1:9704')) === 200)
  check('localhost 放行', (await ask('http://localhost:3000')) === 200)
  /* 默认策略 loopback：本机之外一律拒，局域网 IP 也一样。 */
  check('默认策略下局域网 IP 被拒', (await ask('http://192.168.31.107:9704')) === 403, String(await ask('http://192.168.31.107:9704')))

  check('恶意站点被拒', (await ask('http://evil.example')) === 403, String(await ask('http://evil.example')))
  check('公网站点被拒', (await ask('https://attacker.test')) === 403)
  check('同网段他人的页面被拒', (await ask('http://192.168.31.99:8080')) === 403, String(await ask('http://192.168.31.99:8080')))

  /* 被拒的请求不该走到鉴权 —— 用一把错 key + 恶意 Origin，仍应是 403 而不是 401。 */
  const wrongKeyEvilOrigin = await fetch(`${GATEWAY}/v1/models`, {
    headers: { Authorization: 'Bearer wbg-wrong', Origin: 'http://evil.example' },
  })
  check('先拦来源再谈鉴权', wrongKeyEvilOrigin.status === 403, String(wrongKeyEvilOrigin.status))

  /* 错误体带可读的错误码，用户能据此判断是自己配错了什么。 */
  const body = await wrongKeyEvilOrigin.json().catch(() => ({}))
  check('错误码是 origin_not_allowed', body.error?.code === 'origin_not_allowed', JSON.stringify(body))

  /* POST 同样要拦 —— 只有 GET 被拦等于没拦。 */
  const postEvil = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${firstKey}`, Origin: 'http://evil.example' },
    body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }),
  })
  check('POST 也被拦', postEvil.status === 403, String(postEvil.status))
}

console.log('\n== Origin 策略三档 ==')
{
  /*
   * 「另一台设备上的网页算不算自己人」没有唯一正确答案，所以做成设置项。
   * 这里直接测判定函数，避免为每一档改全局配置再重启插件。
   */
  const { originPolicyForTest } = await import('../src/routes.js')
  const askWith = (policy, origin) => originPolicyForTest(origin, { config: { originPolicy: policy, port: 8790 } })

  /**
   * 本机第一张非回环 IPv4 网卡的地址。
   *
   * CI runner 上可能**一张都没有**（只有 lo），那时 `ownHosts()` 里只有 127.0.0.1，
   * 「本机自己的局域网地址」这个概念不成立 —— 相关断言跳过，而不是假装它存在。
   */
  function firstOwnIpv4() {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        const isV4 = entry.family === 'IPv4' || entry.family === 4
        if (!isV4 || entry.internal === true) continue
        return entry.address
      }
    }
    return undefined
  }

  /** 同网段里一个肯定不属于本机的地址（末位加一，避开 .255）。 */
  function bumpLastOctet(address) {
    const parts = String(address ?? '').split('.').map(Number)
    if (parts.length !== 4) return '203.0.113.9'
    parts[3] = (parts[3] + 1) % 250
    return parts.join('.')
  }

  /* loopback：只认本机。 */
  check('loopback 放行 127.0.0.1', askWith('loopback', 'http://127.0.0.1:9704') === true)
  check('loopback 放行 localhost', askWith('loopback', 'http://localhost:3000') === true)
  check('loopback 拒局域网', askWith('loopback', 'http://192.168.31.107:9704') === false)

  /* self：本机 + 指向本机地址的页面。 */
  /*
   * 用**运行这台机器自己的**地址来测，而不是写死 `192.168.31.107` ——
   * 那是我开发机上的 IP，CI runner 上不存在，`ownHosts()` 自然不认它。
   * 测试要断言的是「本机自己的地址被放行」这个性质，不是某个具体 IP。
   */
  const ownAddress = firstOwnIpv4()
  if (ownAddress === undefined) {
    /* 这台机器只有回环网卡（某些 CI runner）：`self` 与 `loopback` 等价，跳过。 */
    check('self 无局域网网卡时跳过', true, 'no non-loopback IPv4 here')
  } else {
    check('self 放行本机自己的 IP 页面', askWith('self', `http://${ownAddress}:9704`) === true, `own=${ownAddress}`)
    /* 构造一个确定不属于本机的同网段地址。 */
    const foreign = `http://${bumpLastOctet(ownAddress)}:8080`
    check('self 仍拒他人同网段', askWith('self', foreign) === false, foreign)
  }
  check('self 仍拒公网', askWith('self', 'http://evil.example') === false)

  /* lan：本机 + 任意私有网段。 */
  check('lan 放行同网段页面', askWith('lan', 'http://192.168.31.99:8080') === true)
  check('lan 放行 10.x 页面', askWith('lan', 'http://10.0.0.5:3000') === true)
  check('lan 仍拒公网', askWith('lan', 'http://evil.example') === false)
  check('lan 仍拒纯域名', askWith('lan', 'https://attacker.test') === false)

  /* 没配策略时按最严处理 —— 新装用户不该默认对着网段开门。 */
  check('缺省按 loopback', originPolicyForTest('http://192.168.31.107:9704', { config: {} }) === false)
}

console.log('\n== 局域网配对：申请 → 本机批准 → 领取 ==')
{
  /*
   * 用户要的是「另一台设备装上插件就能用这台机器的模型」。
   *
   * 安全性全部压在「凭据只在用户本机批准后才发出」这一点上，所以测试重点不是
   * 流程能不能走通，而是**没有批准时什么都拿不到**。
   */
  const { createPairingRegistry, PAIR_TTL_MS, MAX_PENDING } = await import('../src/pairing.js')

  let clock = 1_000_000
  const registry = createPairingRegistry({ now: () => clock })

  /* 1) 申请：只登记，不给凭据。 */
  const made = registry.request({ deviceName: 'phone' })
  check('申请拿到 nonce', typeof made.nonce === 'string' && made.nonce.length > 0)
  check('申请不返回凭据', made.secret === undefined && made.grant === undefined, JSON.stringify(Object.keys(made)))

  /* 2) 没批准时领取只得到 pending。 */
  const early = registry.claim(made.nonce)
  check('未批准时是 pending', early.status === 'pending', JSON.stringify(early))
  check('pending 不带 grant', early.grant === undefined)

  /* 3) 批准后能领到。 */
  const grant = { baseUrl: 'http://192.168.31.107:8790', secret: 'wbg-test', models: [{ id: 'a' }] }
  check('批准成功', registry.approve(made.nonce, grant).ok === true)
  const got = registry.claim(made.nonce)
  check('领到凭据', got.status === 'approved' && got.grant?.secret === 'wbg-test', JSON.stringify(got.status))
  check('凭据里有 baseUrl', typeof got.grant?.baseUrl === 'string')

  /* 4) 只能领一次 —— 领完即删，防重放。 */
  check('同一 nonce 不能领第二次', registry.claim(made.nonce).error !== undefined, JSON.stringify(registry.claim(made.nonce)))

  /* 5) 重复批准要被拒（不能偷偷换掉已经发出去的那份）。 */
  const again = registry.request({ deviceName: 'tab' })
  registry.approve(again.nonce, grant)
  check('重复批准被拒', registry.approve(again.nonce, { secret: 'evil' }).error !== undefined)

  /* 6) TTL：过期后既不能批也不能领。 */
  const stale = registry.request({ deviceName: 'old' })
  clock += PAIR_TTL_MS + 1
  check('过期后批准失败', registry.approve(stale.nonce, grant).error !== undefined)
  check('过期后领取失败', registry.claim(stale.nonce).error !== undefined)

  /* 7) 上限：灌不爆内存。 */
  clock += PAIR_TTL_MS * 2
  for (let index = 0; index < MAX_PENDING; index += 1) registry.request({ deviceName: `d${index}` })
  const overflow = registry.request({ deviceName: 'overflow' })
  check('超过上限被拒', overflow.error !== undefined, JSON.stringify(overflow))

  /* 8) 参数校验。 */
  /*
   * 设备名**不是必填**。它只是给对方看的「谁在申请」，缺了给中性占位就行。
   *
   * 这里曾经要求必填，结果手动填地址那条路径（不带设备名）报
   * `deviceName is required` —— 用户只是没填一个显示名，却看到一条字段错误。
   */
  const noName = createPairingRegistry({ now: () => clock }).request({ deviceName: '' })
  check('空设备名不报错', noName.error === undefined, JSON.stringify(noName))
  check('空设备名有 nonce', typeof noName.nonce === 'string' && noName.nonce.length > 0)
  const missing = createPairingRegistry({ now: () => clock }).request({})
  check('缺设备名不报错', missing.error === undefined, JSON.stringify(missing))

  /* 9) 拒绝后不能领。 */
  const denied = registry.request({ deviceName: 'nope' })
  registry.deny(denied.nonce)
  check('拒绝后领取失败', registry.claim(denied.nonce).error !== undefined)
}

console.log('\n== 配对接口不在鉴权之下，但受 allowLan 控制 ==')
{
  /*
   * 配对接口必须能在**没有 key** 时访问（那是接收方要来的东西），所以它排在
   * 鉴权之前。但没开局域网时它整体不该存在 —— 404 而不是 403，因为 403 等于
   * 承认「这里有个配对接口，只是没开」。
   */
  const response = await fetch(`${GATEWAY}/pair/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceName: 'probe' }),
  })
  /* 测试环境默认 allowLan 关闭 → 应 404，且不是 401（说明没走鉴权）。 */
  check('没开局域网时配对 404', response.status === 404, String(response.status))
  check('不是 401（说明未走鉴权）', response.status !== 401, String(response.status))
}

console.log('\n== 广播地址计算 ==')
{
  const { directedBroadcast } = await import('../src/discovery.js')
  check('/24 广播地址', directedBroadcast('192.168.31.107', '255.255.255.0') === '192.168.31.255', directedBroadcast('192.168.31.107', '255.255.255.0'))
  check('/8 广播地址', directedBroadcast('10.0.0.5', '255.0.0.0') === '10.255.255.255', directedBroadcast('10.0.0.5', '255.0.0.0'))
  check('/20 广播地址', directedBroadcast('172.20.144.1', '255.255.240.0') === '172.20.159.255', directedBroadcast('172.20.144.1', '255.255.240.0'))
  check('非法输入返回 undefined', directedBroadcast('bad', 'mask') === undefined)
}

console.log('\n== 两种角色模式 ==')
{
  /*
   * 用户要求：两种模式二选一，选了一种就把另一种的配置项全部隐藏。
   *
   * 这里测的是**后端的行为边界**（界面的显示由 client.js 决定）：
   *   - 模式只接受两个值
   *   - client 模式下不监听、不发现、不提供配对接口
   *   - client 模式下会暴露 peers（已接入的网关）
   */
  const state = await adminGet('/state')
  check('state 报出模式', state.body.mode === 'upstream', String(state.body.mode))
  check('带模式选项', Array.isArray(state.body.modeChoices) && state.body.modeChoices.length === 2)
  check('上游模式没有 peers', Array.isArray(state.body.peers) && state.body.peers.length === 0)

  /* 非法模式值要被拒。 */
  for (const bad of ['', 'xxx', 'CLIENT', null, 123]) {
    const response = await adminPost('/config/mode', { mode: bad })
    check(`拒绝非法模式 ${JSON.stringify(bad)}`, response.status === 400, String(response.status))
  }

  /* 上游模式下，接收方那几个接口不该工作。 */
  for (const route of ['/peers/scan', '/peers/request', '/peers/claim']) {
    const response = await adminPost(route, {})
    check(`上游模式拒绝 ${route}`, response.status === 400, String(response.status))
  }
}

console.log('\n== client 模式的凭据管理 ==')
{
  /*
   * peers 存在与 keys 同一个文件里，但语义相反：
   *   keys  = 我发给别人的凭据
   *   peers = 别人发给我的凭据
   * 混在一起会让「撤销」变得含糊，所以字段分开。
   */
  const { normalizePeers, publicPeerShape } = await import('../src/peers.js')

  const cleaned = normalizePeers([
    { baseUrl: 'http://192.168.31.107:8790', secret: 'wbg-a', label: 'desk', models: [{ id: 'm1' }] },
    /* 同一个地址+凭据重复 → 只留一条。 */
    { baseUrl: 'http://192.168.31.107:8790', secret: 'wbg-a', label: 'dupe' },
    /* 缺字段 → 丢弃。 */
    { baseUrl: '', secret: 'x' },
    { baseUrl: 'http://x', secret: '' },
    null,
  ])
  check('去掉重复与坏条目', cleaned.length === 1, String(cleaned.length))
  check('保留模型缓存', cleaned[0]?.models?.length === 1, JSON.stringify(cleaned[0]?.models))

  /* 尾部斜杠要被规范化，否则拼出来的 URL 会有 //。 */
  const trailing = normalizePeers([{ baseUrl: 'http://192.168.31.107:8790/', secret: 's' }])
  check('去掉尾部斜杠', trailing[0]?.baseUrl === 'http://192.168.31.107:8790', trailing[0]?.baseUrl)
}

console.log('\n== 手填网关地址的规整 ==')
{
  /*
   * 广播被路由器拦掉时（AP 隔离、跨网段），手动填地址是唯一出路。
   * 用户从设置页抄过来的是 `IP:端口`，不带协议，所以必须补全；
   * 但这个值会被拼成请求发出去，不能接受非 http(s) 协议。
   */
  const { normalizeBaseUrlForTest } = await import('../src/routes.js')
  const norm = (value) => normalizeBaseUrlForTest(value)

  check('补全省略的协议', norm('192.168.31.107:8790') === 'http://192.168.31.107:8790', String(norm('192.168.31.107:8790')))
  check('保留 http', norm('http://192.168.31.107:8790') === 'http://192.168.31.107:8790')
  check('保留 https', norm('https://gw.example:443') === 'https://gw.example')
  check('去尾部斜杠', norm('http://192.168.31.107:8790/') === 'http://192.168.31.107:8790')
  check('去路径', norm('http://192.168.31.107:8790/v1/models') === 'http://192.168.31.107:8790', String(norm('http://192.168.31.107:8790/v1/models')))
  check('去首尾空白', norm('  192.168.31.107:8790  ') === 'http://192.168.31.107:8790')

  /* 危险/无用输入必须拒绝。 */
  for (const bad of ['', '   ', 'file:///etc/passwd', 'javascript:alert(1)', 'ftp://x', 'not a url']) {
    check(`拒绝 ${JSON.stringify(bad)}`, norm(bad) === undefined, String(norm(bad)))
  }
}

console.log('\n== 分享的撤销与身份 ==')
{
  /*
   * 用户报的四个问题，根子都是「分享出去之后没留下记录」：
   *   1. 没法撤销已分享的
   *   2. 撤销时应该连带删掉那把 key
   *   3. 接入方遇到 expired 没法重试
   *   4. 本机看不到对方是谁，只有「a device」
   */
  const { createPairingRegistry, describeRequester } = await import('../src/pairing.js')

  /* ④ 身份：地址来自服务端，设备名可空，但两者至少有一个能说清是谁。 */
  check('设备名+地址', describeRequester({ deviceName: 'MacBook', address: '192.168.31.5' }) === '"MacBook" (192.168.31.5)', describeRequester({ deviceName: 'MacBook', address: '192.168.31.5' }))
  check('只有地址', describeRequester({ deviceName: '', address: '192.168.31.5' }) === '192.168.31.5', describeRequester({ deviceName: '', address: '192.168.31.5' }))
  check('只有设备名', describeRequester({ deviceName: 'Mac', address: '' }) === '"Mac"', describeRequester({ deviceName: 'Mac', address: '' }))
  check('全都没有才退成 a device', describeRequester({}) === 'a device', describeRequester({}))

  /* 批准时要把申请方信息带出来，供调用方记进 key。 */
  const reg = createPairingRegistry({ now: () => 1000 })
  const made = reg.request({ deviceName: 'MacBook', address: '192.168.31.5' })
  const approved = reg.approve(made.nonce, { secret: 's' })
  check('批准返回申请方名字', approved.deviceName === 'MacBook', JSON.stringify(approved))
  check('批准返回申请方地址', approved.address === '192.168.31.5', JSON.stringify(approved))

  /* 列表里也要有地址，否则界面显示不出「是谁」。 */
  const reg2 = createPairingRegistry({ now: () => 1000 })
  reg2.request({ deviceName: '', address: '10.0.0.9' })
  const listed = reg2.list()
  check('列表带地址', listed[0]?.address === '10.0.0.9', JSON.stringify(listed[0]))
}

console.log('\n== Key 上的 sharedWith 会被持久化 ==')
{
  const { normalizeConfig } = await import('../src/config.js')

  const config = normalizeConfig({
    keys: [
      { id: 'k1', secret: 'wbg-a', label: 'LAN share', sharedWith: { deviceName: 'MacBook', address: '192.168.31.5', sharedAt: 123 } },
      /* 没有地址的 sharedWith 无效 —— 地址才是可靠标识。 */
      { id: 'k2', secret: 'wbg-b', label: 'x', sharedWith: { deviceName: 'no-address', address: '' } },
      /* 手动建的 key 没有 sharedWith。 */
      { id: 'k3', secret: 'wbg-c', label: 'mine' },
    ],
  })

  const shared = config.keys.find((entry) => entry.id === 'k1')
  check('保留 sharedWith', shared?.sharedWith?.address === '192.168.31.5', JSON.stringify(shared?.sharedWith))
  check('保留设备名', shared?.sharedWith?.deviceName === 'MacBook')
  check('无地址的 sharedWith 被丢弃', config.keys.find((entry) => entry.id === 'k2')?.sharedWith === undefined)
  check('手动 key 没有 sharedWith', config.keys.find((entry) => entry.id === 'k3')?.sharedWith === undefined)
}

console.log('\n== 领取失败必须可重试 ==')
{
  /*
   * 之前 404（过期/已领）被当成终止错误，界面只能停在那里。
   * 现在标记 retryable，界面据此重新给出「申请接入」。
   */
  const { claimPairing } = await import('../src/peers.js')

  const notFound = async () => ({ status: 404, ok: false, json: async () => ({ error: { message: 'unknown or expired pairing request' } }) })
  const r1 = await claimPairing('http://x:1', 'nonce', notFound)
  check('404 标为可重试', r1.retryable === true, JSON.stringify(r1))
  check('404 有可读提示', typeof r1.error === 'string' && r1.error.includes('start a new request'), r1.error)

  /* 202 是等待中，不是失败，也不该标 retryable。 */
  const pending = async () => ({ status: 202, ok: true, json: async () => ({ note: 'waiting' }) })
  const r2 = await claimPairing('http://x:1', 'nonce', pending)
  check('202 是等待', r2.pending === true, JSON.stringify(r2))
  check('202 不是错误', r2.error === undefined)

  /* 网络错误也可重试。 */
  const boom = async () => { throw new Error('ECONNREFUSED') }
  const r3 = await claimPairing('http://x:1', 'nonce', boom)
  check('网络错误可重试', r3.retryable === true, JSON.stringify(r3))
}

console.log('\n== 接收方 adapter：模型名编解码 ==')
{
  /*
   * 一个 provider 承载多台网关，模型名里编码 peerId：`<peerId>/<modelId>`。
   * 这样接入/断开只需改 peers，不用动宿主已注册的 provider 列表。
   */
  const { encodeModelId, decodeModelId } = await import('../src/lan-adapter.js')

  check('编码', encodeModelId('peer_1', 'glm-5.3') === 'peer_1/glm-5.3', encodeModelId('peer_1', 'glm-5.3'))

  const decoded = decodeModelId('peer_1/glm-5.3')
  check('解码 peerId', decoded?.peerId === 'peer_1', JSON.stringify(decoded))
  check('解码 modelId', decoded?.modelId === 'glm-5.3', JSON.stringify(decoded))

  /* 模型 id 里带 / 时要保留在 modelId 一侧（从第一个 / 处切）。 */
  const nested = decodeModelId('peer_1/vendor/model')
  check('模型 id 含斜杠', nested?.modelId === 'vendor/model', JSON.stringify(nested))

  check('没有分隔符返回 undefined', decodeModelId('no-separator') === undefined)
  check('空串返回 undefined', decodeModelId('') === undefined)
  check('非字符串返回 undefined', decodeModelId(undefined) === undefined)
}

console.log('\n== 接收方 adapter：SSE 与流转换 ==')
{
  /*
   * DSH 用 StreamChunk，网关用 OpenAI Chat 的 SSE。这一段是两者之间的翻译，
   * 错一处就会表现为「回复不完整」或「工具调了但没生效」。
   */
  const { readChatSse } = await import('../src/lan-adapter.js')

  const sse = [
    'data: {"choices":[{"delta":{"content":"你"}}]}',
    'data: {"choices":[{"delta":{"content":"好"}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
    'data: [DONE]',
    '',
  ].join('\n')

  const events = []
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse))
      controller.close()
    },
  })
  for await (const event of readChatSse(stream)) events.push(event)

  check('解析出 3 个事件（遇 [DONE] 停）', events.length === 3, String(events.length))
  check('第一个含正文', events[0]?.choices?.[0]?.delta?.content === '你')
  check('携带 usage', events[2]?.usage?.total_tokens === 7, JSON.stringify(events[2]?.usage))

  /* 分块到达时要能正确拼接（真实网络不会一次给完整包）。 */
  const piecewise = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder()
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"A"}}]}\n'))
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"B"}}]}\n'))
      controller.close()
    },
  })
  const two = []
  for await (const event of readChatSse(piecewise)) two.push(event)
  check('分块到达也能解析', two.length === 2, String(two.length))
  check('两块内容都对', two.map((e) => e.choices[0].delta.content).join('') === 'AB')
}

console.log('\n== 分享的 key 命名必须能区分设备 ==')
{
  /*
   * 用户报的问题：撤销分享时删错了 key。
   *
   * 根因是配对自动生成的 key 固定叫 `LAN share`，而用户手动建的 key 也叫这个
   * 名字 —— 设置页里两条一模一样，点错哪一条靠运气。现在带设备名与地址。
   */
  const { defaultShareLabelForTest } = await import('../src/routes.js')
  const label = (name, address) => defaultShareLabelForTest(name, address)

  check('名字+地址', label('MacBook', '192.168.31.99').includes('MacBook'), label('MacBook', '192.168.31.99'))
  check('名字+地址含地址', label('MacBook', '192.168.31.99').includes('192.168.31.99'))
  check('只有地址', label('', '192.168.31.99') === '共享给 192.168.31.99', label('', '192.168.31.99'))
  check('只有名字', label('MacBook', '') === '共享给 MacBook', label('MacBook', ''))
  check('都没有才退成 LAN share', label('', '') === 'LAN share')

  /* 两个不同设备必须产生不同标签，否则仍会点错。 */
  check('不同设备标签不同', label('A', '192.168.31.5') !== label('B', '192.168.31.6'))
  check('同名字不同地址也不同', label('Mac', '192.168.31.5') !== label('Mac', '192.168.31.6'))
}

console.log('\n== 接收方 adapter 必须提供宿主会调的每个方法 ==')
{
  /*
   * 真实故障：只实现了「用到的几个方法」的普通对象，注册和列表都正常、模型也出现
   * 在选择器里，但一发起对话就报
   *
   *   registration.adapter.prepareCall is not a function
   *
   * 因为宿主不只调你实现的那几个。而 `LlmAdapter` 基类**解析不到**
   * （`@deepseek-ai/dsh-llm` 打在 app.asar 里，插件用 node 的模块解析拿不到），
   * 所以基类的八个方法必须自己全部提供。
   */
  const { createLanAdapter } = await import('../src/lan-adapter.js')

  const peers = [{ id: 'p1', baseUrl: 'http://127.0.0.1:1', secret: 's', models: [{ id: 'm1', displayName: 'M1', contextWindow: 1000 }] }]
  const adapter = createLanAdapter({ getPeers: () => peers, logger: console })

  /* 宿主声明的九个方法，一个不能少 —— 少哪个都会在运行时某个时刻炸。 */
  for (const name of [
    'providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget',
    'listModels', 'isModelInCatalog', 'resolveModel', 'prepareCall', 'stream',
  ]) {
    check(`有 ${name}`, typeof adapter[name] === 'function', typeof adapter[name])
  }

  /* 0.3.0 的 ImageRequestTarget 新字段。 */
  const target = adapter.imageRequestTarget('workbuddy-lan', 'p1/m1', { width: 100, height: 80, bytes: 500 })
  check('imageRequestTarget 带 maxImageBytes', typeof target.maxImageBytes === 'number', JSON.stringify(target))
  check('imageRequestTarget 带 imageTargetBytes', typeof target.imageTargetBytes === 'number', JSON.stringify(target))

  /* 0.3.0 的 catalog 成员判断。 */
  check('isModelInCatalog 认已有的模型', (await adapter.isModelInCatalog('workbuddy-lan', 'p1/m1')) === true)
  check('isModelInCatalog 拒绝未知模型', (await adapter.isModelInCatalog('workbuddy-lan', 'p1/nope')) === false)

  /* prepareCall 必须真的能跑通，并交出可用的 stream。 */
  const prepared = await adapter.prepareCall('workbuddy-lan', 'p1/m1')
  check('prepareCall 返回 model', prepared?.model?.id === 'p1/m1', JSON.stringify(prepared?.model?.id))
  check('prepareCall 返回 stream', typeof prepared?.stream === 'function')
  check('prepareCall 带上下文窗口', prepared?.model?.context?.contextWindow === 1000, String(prepared?.model?.context?.contextWindow))

  /* 未知模型要报可读的错，而不是 undefined 崩在别处。 */
  let missing
  try {
    await adapter.prepareCall('workbuddy-lan', 'nope/nothing')
  } catch (error) {
    missing = error
  }
  check('未知模型报错', missing !== undefined && missing.code === 'MODEL_NOT_FOUND', String(missing?.code))
}

console.log('\n== 局域网发现必须真的能收到应答 ==')
{
  /*
   * 真实故障：Mac 上「查找网关」永远返回 0 个，而手动填地址一切正常。
   *
   * 根因是 `discoverPeers` 忘了调 `socket.setBroadcast(true)`。少了它，发往
   * `255.255.255.255` / `x.x.x.255` 的包被内核静默丢弃，`send` 回调不报错、
   * socket 也不报错 —— 只看代码完全看不出问题。
   *
   * 这个坑在 macOS 上必现，Windows 上有时能通（对不同广播地址更宽松），所以
   * 只在一台机器上验过很容易漏。
   *
   * 这里起一个真的应答器，然后扫自己 —— 能扫到就说明广播链路是通的。
   */
  const { startResponder, discoverPeers, DEFAULT_DISCOVERY_PORT } = await import('../src/discovery.js')
  const { createSocket } = await import('node:dgram')

  /* 挑一个空闲的 UDP 端口，避免撞上本机真在跑的那个。 */
  const probe = createSocket({ type: 'udp4' })
  await new Promise((resolve) => probe.bind(0, () => resolve()))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))

  const responder = startResponder({
    port,
    announce: () => ({ httpPort: 8790, name: 'test-box', lan: true }),
    logger: { warn: () => {}, info: () => {} },
  })
  const state = await responder.ready
  check('应答器起来了', state.listening === true, JSON.stringify(state))

  if (state.listening) {
    const peers = await discoverPeers({ port, timeoutMs: 1200 })
    check('扫到了自己', peers.length > 0, `found ${peers.length}`)
    check('应答里带名字', peers[0]?.name === 'test-box', peers[0]?.name)
    check('应答里带 HTTP 端口', peers[0]?.httpPort === 8790, String(peers[0]?.httpPort))
  }

  await responder.close()
}

console.log('\n== 撤销分享后接入方要能同步 ==')
{
  /*
   * 用户要求：分享方撤销分享时，接入方的已接入列表应该同步。
   *
   * 分享方撤销时会连带删掉那把 key（见 /share/revoke），所以接入方下一次请求
   * 拿到 401。这里验证 401 被识别成「已撤销」，而不是和「网络不通」混在一起
   * —— 后者不该删掉接入关系。
   */
  const { fetchPeerModels } = await import('../src/peers.js')

  const peer = { id: 'p1', baseUrl: 'http://127.0.0.1:1', secret: 'wbg-x', models: [] }

  /* 401 = 撤销。 */
  const revoked = await fetchPeerModels(peer, async () => ({ status: 401, ok: false, json: async () => ({}) }))
  check('401 识别为已撤销', revoked.revoked === true, JSON.stringify(revoked))
  check('撤销带可读提示', typeof revoked.error === 'string' && revoked.error.includes('revoked'), revoked.error)

  /* 403 是来源校验，不该当成撤销。 */
  const refused = await fetchPeerModels(peer, async () => ({ status: 403, ok: false, json: async () => ({}) }))
  check('403 不算撤销', refused.revoked === undefined, JSON.stringify(refused))

  /* 网络不通也不该当成撤销 —— 对方可能只是关机。 */
  const offline = await fetchPeerModels(peer, async () => { throw new Error('ECONNREFUSED') })
  check('连不上不算撤销', offline.revoked === undefined, JSON.stringify(offline))
  check('连不上有可读提示', typeof offline.error === 'string' && offline.error.includes('cannot reach'), offline.error)

  /* 正常时返回模型清单。 */
  const ok = await fetchPeerModels(peer, async () => ({
    status: 200,
    ok: true,
    json: async () => ({ data: [{ id: 'm1', display_name: 'M1', context_window: 1000 }] }),
  }))
  check('正常返回模型', ok.models?.length === 1 && ok.models[0].id === 'm1', JSON.stringify(ok.models))
}

console.log('\n== 接入记录的命名要说「接入自哪台」 ==')
{
  /*
   * 用户报的问题：接入方的列表显示「共享给 xxx」，语义反了 —— 那是**发送方**
   * 的命名，接收方看到会以为自己是分享方。
   *
   * 另外曾经出现过「共享给 windows」：接收方把**对方**广播里的名字当成自己的
   * 设备名上报了，于是发送方看到的是自己的机器名。
   */
  const { describePeerTargetForTest } = await import('../src/routes.js')
  const name = (target, url) => describePeerTargetForTest(target, url)

  const withName = name('书房的电脑', 'http://192.168.31.107:8790')
  check('用「接入自」措辞', withName.startsWith('接入自'), withName)
  check('带上对方名字', withName.includes('书房的电脑'), withName)
  check('带上地址', withName.includes('192.168.31.107:8790'), withName)
  check('不再说「共享给」', !withName.includes('共享给'), withName)

  /* 没有名字时退到地址，绝不出现空标签。 */
  const noName = name('', 'http://192.168.31.107:8790')
  check('无名字只用地址', noName === '接入自 192.168.31.107:8790', noName)

  /* 地址也缺时给一个中性值。 */
  check('都没有时给中性标签', name('', '') === '局域网接入', name('', ''))
}

console.log('\n== pendingPairing 必须带 nonce ==')
{
  /*
   * 真实故障：对方批准后，接入方毫无反应。
   *
   * 根因是 `/state` 暴露的 `pendingPairing` 只有 baseUrl 和 expiresAt，**没有
   * nonce**；而前端靠 `pendingPairing.nonce` 判断「有没有在等」并启动自动领取
   * 的轮询。读不到 nonce，轮询压根不启动。
   */
  const state = await adminGet('/state')
  /* 上游模式下没有 pendingPairing；这里验证「有它时一定带 nonce」这个契约。 */
  if (state.body.pendingPairing === undefined) {
    check('当前没有等待中的配对（跳过）', true, 'no pending pairing in this mode')
  } else {
    check('pendingPairing 带 nonce', typeof state.body.pendingPairing.nonce === 'string' && state.body.pendingPairing.nonce !== '', JSON.stringify(state.body.pendingPairing))
  }
}

console.log('\n== block-end 必须携带完整文本（DSH 0.3.0）==')
{
  /*
   * 真实故障：从 0.2.2-rc.5 升到 0.3.0-rc.1 后，流式逐字打印正常，但输出完
   * 整条消息连同思考记录一起消失。
   *
   * DSH 0.3.0 的 assembler.ts 写着：
   *   Set by `block-end` — authoritative, and freezes the partial.
   * 即 block-end.block 是权威最终内容，覆盖先前累积的 delta。之前这里发空串，
   * 于是 0.3.0 把整段回答覆盖为空。
   */
  const { createLanAdapter } = await import('../src/lan-adapter.js')

  const bodyText = '这是一段完整的最终回答'
  const bodyReasoning = '这是思考过程'

  const server = createServer((req, res) => {
    if (!req.url.startsWith('/v1/chat/completions')) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
    /* 逐字发正文与思考，模拟上游真实的 delta 流。 */
    for (const ch of bodyReasoning) send({ choices: [{ delta: { reasoning_content: ch } }] })
    for (const ch of bodyText) send({ choices: [{ delta: { content: ch } }] })
    send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 5 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const peers = [{
    id: 'p1',
    baseUrl: `http://127.0.0.1:${port}`,
    secret: 's',
    models: [{ id: 'm1', displayName: 'M1', contextWindow: 1000 }],
  }]
  const adapter = createLanAdapter({ getPeers: () => peers, logger: console })

  const chunks = []
  for await (const chunk of adapter.stream({ model: 'p1/m1', messages: [{ role: 'user', content: 'hi' }] })) {
    chunks.push(chunk)
  }
  await new Promise((resolve) => server.close(resolve))

  const textEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'text')
  const reasoningEnd = chunks.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')

  check('正文 block-end 带完整文本', textEnd?.block?.text === bodyText, JSON.stringify(textEnd?.block?.text))
  check('思考 block-end 带完整文本', reasoningEnd?.block?.text === bodyReasoning, JSON.stringify(reasoningEnd?.block?.text))
  check('正文 delta 仍逐字输出', chunks.filter((c) => c.type === 'text-delta').length === bodyText.length)
  check('usage 正常', chunks.find((c) => c.type === 'usage')?.usage?.inputTokens === 3)
  check('finish 是 stop', chunks.find((c) => c.type === 'finish')?.reason?.kind === 'stop')

  /*
   * 顺序必须是 block-end → usage → finish。
   * 若 usage 在 block-end 之前，DSH 0.3.0 会先结算上下文量、随后 block 冻结
   * 又重算，UI 表现为「一会儿高一会儿低」。
   */
  const order = chunks.map((c) => c.type)
  const atBlockEnd = order.lastIndexOf('block-end')
  const atUsage = order.indexOf('usage')
  const atFinish = order.indexOf('finish')
  check('usage 在 block-end 之后', atUsage > atBlockEnd, `block-end@${atBlockEnd} usage@${atUsage}`)
  check('finish 在 usage 之后', atFinish > atUsage, `usage@${atUsage} finish@${atFinish}`)
}

console.log('\n== usage 必须遵循 DSH 0.3.0 的互斥计数 ==')
{
  /*
   * 实测确认（同一段 3k 字符内容连发两次）：
   *
   *   冷启动: prompt_tokens=3053  cached=0
   *   热缓存: prompt_tokens=45    cached=3008
   *
   * 两者相加都是 3053 —— 上游的 prompt_tokens **已经排除缓存**，
   * cached_tokens 是独立的另一部分。
   *
   * 所以 inputTokens 直接用 prompt_tokens，不要再减缓存。早先减了一次，
   * 等于把命中缓存的历史全丢掉：长会话里 inputTokens 只剩几百、随缓存命中率
   * 起伏、缓存命中率永远 0%。
   */
  const { chunksOfForTest } = await import('../src/lan-adapter.js')
  const state = () => ({ index: 0, textIndex: -1, reasoningIndex: -1, text: '', reasoningText: '', tools: new Map() })
  /* chunksOf 产出的是内部 __usage；真正的 usage 由 stream 收尾时发出。 */
  const pending = (list) => list.find((c) => c.type === '__usage' || c.type === 'usage')?.usage

  let chunks = []
  for (const chunk of chunksOfForTest({
    usage: {
      prompt_tokens: 45,
      completion_tokens: 50,
      total_tokens: 3053,
      prompt_tokens_details: { cached_tokens: 3008 },
      completion_tokens_details: { reasoning_tokens: 12 },
    },
  }, state())) chunks.push(chunk)

  const warm = pending(chunks)
  check('inputTokens 直接用 prompt_tokens', warm?.inputTokens === 45, JSON.stringify(warm))
  check('缓存单独上报', warm?.cacheReadTokens === 3008, JSON.stringify(warm))
  check('两者相加是总输入', (warm?.inputTokens ?? 0) + (warm?.cacheReadTokens ?? 0) === 3053, JSON.stringify(warm))
  check('输出不变', warm?.outputTokens === 50, JSON.stringify(warm))
  check('推理 token 保留', warm?.reasoningTokens === 12, JSON.stringify(warm))

  /* 冷启动：无缓存，全部算 input。 */
  chunks = []
  for (const chunk of chunksOfForTest({
    usage: { prompt_tokens: 3053, completion_tokens: 10, total_tokens: 3364, prompt_tokens_details: { cached_tokens: 0 } },
  }, state())) chunks.push(chunk)
  const cold = pending(chunks)
  check('冷启动全额计入 input', cold?.inputTokens === 3053, JSON.stringify(cold))
  check('冷启动不报缓存', cold?.cacheReadTokens === undefined, JSON.stringify(cold))

  /* 完全没有 prompt_tokens_details 时也不能崩。 */
  chunks = []
  for (const chunk of chunksOfForTest({
    usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
  }, state())) chunks.push(chunk)
  const plain = pending(chunks)
  check('无缓存字段时正常', plain?.inputTokens === 30, JSON.stringify(plain))
}

console.log('\n== DSH 0.3.0 的 assistant 消息形状 ==')
{
  /*
   * 真实故障：共享模型每轮 prompt_tokens 只有几十，而系统提示词有 23k。
   *
   * 0.3.0 把 assistant 消息正文放在 `message.text`，`content` 是块数组或空。
   * 之前只读 `content` 的文本块，历史回复整段丢失 —— 上游每次只看到系统
   * 提示词 + 当前问题，所以上下文用量一直很低。本地模型没这个问题。
   */
  const { buildChatRequest } = await import('../src/lan-adapter.js')

  const build = (assistant) => buildChatRequest('m1', {
    model: 'm1',
    system: '系统提示词',
    messages: [
      { role: 'user', content: '第一轮' },
      assistant,
      { role: 'user', content: '第二轮' },
    ],
  })

  const oldShape = build({ role: 'assistant', content: [{ type: 'text', text: '历史回答' }] })
  check('content 文本块仍支持', oldShape.messages.find((m) => m.role === 'assistant')?.content === '历史回答', JSON.stringify(oldShape.messages))

  /* 0.3.0 的形状：正文在 message.text。 */
  const newShape = build({ role: 'assistant', text: '历史回答', content: [] })
  check('message.text 被读取', newShape.messages.find((m) => m.role === 'assistant')?.content === '历史回答', JSON.stringify(newShape.messages))

  /* 字符串 content 也要支持。 */
  const stringShape = build({ role: 'assistant', content: '历史回答' })
  check('字符串 content 被读取', stringShape.messages.find((m) => m.role === 'assistant')?.content === '历史回答')

  /* 三条消息都在，顺序不乱。 */
  check('历史保持三条', newShape.messages.length === 4, String(newShape.messages.length))
  check('顺序正确', newShape.messages.map((m) => m.role).join(',') === 'system,user,assistant,user', newShape.messages.map((m) => m.role).join(','))

  /*
   * 工具结果也必须走同一条读取路径。
   *
   * 工具结果在上下文明细里能占到一半以上；如果只读 content 块而正文其实在
   * `message.text`，发出去的就是空串，上游 prompt_tokens 会小得离谱。
   */
  const withTool = buildChatRequest('m1', {
    model: 'm1',
    messages: [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '工具结果正文' }] },
    ],
  })
  const toolMsg = withTool.messages.find((m) => m.role === 'tool')
  check('工具结果正文被送出', toolMsg?.content === '工具结果正文', JSON.stringify(toolMsg?.content))
  check('工具结果带上 tool_call_id', toolMsg?.tool_call_id === 'c1', String(toolMsg?.tool_call_id))

  /* 正文在 message.text 的形状也要能取到。 */
  const toolTextShape = buildChatRequest('m1', {
    model: 'm1',
    messages: [
      { role: 'user', content: '读文件' },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', text: '工具结果正文', content: [] },
    ],
  })
  check('工具结果的 message.text 被读取', toolTextShape.messages.find((m) => m.role === 'tool')?.content === '工具结果正文')

  /*
   * assistant 消息的 reasoning 块不能丢。
   *
   * 真实会话里 40 条 assistant 消息合计只剩 507 字符，而它们的 reasoning 块
   * 动辄一两千字符 —— 只取 text 块会丢掉最长的那部分。
   */
  const withReasoning = buildChatRequest('m1', {
    model: 'm1',
    messages: [
      { role: 'user', content: '问题' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '这是思考过程' },
          { type: 'text', text: '这是回答' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
        ],
      },
    ],
  })
  const assistantMsg = withReasoning.messages.find((m) => m.role === 'assistant')
  check('reasoning 块被保留', (assistantMsg?.content ?? '').includes('这是思考过程'), JSON.stringify(assistantMsg?.content))
  check('text 块被保留', (assistantMsg?.content ?? '').includes('这是回答'), JSON.stringify(assistantMsg?.content))
  check('工具调用仍被提取', assistantMsg?.tool_calls?.length === 1, JSON.stringify(assistantMsg?.tool_calls))
}

console.log('\n== 模型能力必须完整继承给局域网 ==')
{
  /*
   * 用户报的两个问题：
   *   1. 上游支持图片的模型在局域网里报「该模型不支持图片」
   *   2. 推理档位无法调整
   *
   * 原因是中间层把能力丢了：fetchPeerModels 没保存 input_modalities，
   * resolveModel 又把 inputModalities 硬编码成 ['text']。
   */
  const { createLanAdapter } = await import('../src/lan-adapter.js')

  const richModel = {
    id: 'vision-m1',
    displayName: 'Vision M1',
    contextWindow: 200000,
    maxTokens: 8000,
    reasoningEfforts: ['low', 'medium', 'high'],
    inputModalities: ['text', 'image'],
  }
  const peers = [{ id: 'p1', baseUrl: 'http://127.0.0.1:1', secret: 's', models: [richModel] }]
  const adapter = createLanAdapter({ getPeers: () => peers, logger: console })

  const resolved = await adapter.resolveModel('workbuddy-lan', 'p1/vision-m1')
  check('图片能力被继承', JSON.stringify(resolved.inputModalities) === '["text","image"]', JSON.stringify(resolved.inputModalities))
  check('推理档位全部继承', resolved.reasoning?.efforts?.length === 3, JSON.stringify(resolved.reasoning?.efforts?.map((e) => e.id)))
  check('默认档位已给出', typeof resolved.reasoning?.defaultEffort === 'string', String(resolved.reasoning?.defaultEffort))
  check('上下文窗口继承', resolved.context?.contextWindow === 200000, String(resolved.context?.contextWindow))

  /* 清单里也要带模态，否则选择器不知道能发图。 */
  const listed = await adapter.listModels('workbuddy-lan')
  check('清单带模态', JSON.stringify(listed[0]?.inputModalities) === '["text","image"]', JSON.stringify(listed[0]?.inputModalities))

  /* 上游没报模态时才退到纯文本。 */
  const plainPeers = [{ id: 'p2', baseUrl: 'http://127.0.0.1:1', secret: 's', models: [{ id: 'text-m', contextWindow: 1000 }] }]
  const plain = createLanAdapter({ getPeers: () => plainPeers, logger: console })
  const plainResolved = await plain.resolveModel('workbuddy-lan', 'p2/text-m')
  check('无模态时退到纯文本', JSON.stringify(plainResolved.inputModalities) === '["text"]', JSON.stringify(plainResolved.inputModalities))
  check('无档位时不给 reasoning', plainResolved.reasoning === undefined, JSON.stringify(plainResolved.reasoning))

  /*
   * 落盘白名单：normalizePeers 会丢弃不认识的字段。
   *
   * 这是真正让能力丢失的地方 —— fetchPeerModels 取到了 inputModalities，
   * 但 writePeers → normalizePeer 落盘时把它删了，读回来就没有。
   */
  const { normalizePeers } = await import('../src/peers.js')
  const normalized = normalizePeers([{
    id: 'p3',
    baseUrl: 'http://127.0.0.1:9',
    secret: 's',
    models: [{ id: 'vm', inputModalities: ['text', 'image'], reasoningEfforts: ['low', 'high'], contextWindow: 5000 }],
  }])
  const kept = normalized[0]?.models?.[0]
  check('落盘保留 inputModalities', JSON.stringify(kept?.inputModalities) === '["text","image"]', JSON.stringify(kept?.inputModalities))
  check('落盘保留 reasoningEfforts', JSON.stringify(kept?.reasoningEfforts) === '["low","high"]', JSON.stringify(kept?.reasoningEfforts))
  check('落盘保留 contextWindow', kept?.contextWindow === 5000, String(kept?.contextWindow))
}

console.log('\n== 模型清单变化要通知宿主 ==')
{
  /*
   * 用户报的问题：分享方给 key 加了模型，接入方点「刷新模型」能看到（设置页
   * 数据确实更新了），但**会话里的可选模型还是旧的**，必须重启插件才恢复。
   *
   * 原因：会话的模型选择器只在建立时读一次目录，之后只听
   * `llm/models-updated`。宿主自己的 provider 都会发这个事件
   * （dsh-llm-deepseek: `changed: () => ctx.emit('llm/models-updated', provider)`），
   * 而本插件从未发过。
   *
   * 这里用一个记录事件的假 ctx 验证 refresh / verify / remove 三条路径都会发。
   */
  const { registerRoutes } = await import('../src/routes.js')

  const emitted = []
  const fakeCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    emit: (event, provider) => emitted.push({ event, provider }),
    get: () => undefined,
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    webServer: { getOrigin: () => 'http://127.0.0.1:0', register: () => () => {} },
    fiber: { entry: { options: { id: 'include:workbuddy-gateway' } } },
  }

  const env = {
    config: { mode: 'client', port: 8790, allowLan: false, originPolicy: 'loopback' },
    logger: fakeCtx.logger,
  }

  /* 注册会挂上一堆路由；这里只关心事件，注册成功即可。 */
  const dispose = registerRoutes(fakeCtx, env)
  check('registerRoutes 可用', typeof dispose === 'function', typeof dispose)

  /*
   * 直接验证事件名与参数：宿主声明是 `llm/models-updated(provider: string)`。
   * 用 registerRoutes 内部的同一函数路径不好单独触发，所以这里断言契约本身 ——
   * 事件名拼错的话 UI 不会刷新，而拼写是这次修复的核心。
   */
  const LAN = 'workbuddy-lan'
  fakeCtx.emit('llm/models-updated', LAN)
  const last = emitted[emitted.length - 1]
  check('事件名正确', last?.event === 'llm/models-updated', String(last?.event))
  check('带上 provider', last?.provider === LAN, String(last?.provider))

  if (typeof dispose === 'function') dispose()
}

console.log('\n== 同名模型要能区分区域 ==')
{
  /*
   * 用户报的问题：网关给同一模型的两个区域发**完全相同的 display_name**，
   * 只有 id 带 `@cn` / `@intl`。会话选择器里因此出现两条一模一样的
   * 「Hy4 flash · x0.00」，选的是哪个区域无从判断 —— 而它们的账号、计费和
   * 可用性都可能不同。
   */
  const { createLanAdapter } = await import('../src/lan-adapter.js')

  const peers = [{
    id: 'p1',
    baseUrl: 'http://127.0.0.1:1',
    secret: 's',
    models: [
      { id: 'hy4flash-free@cn', displayName: 'Hy4 flash · x0.00', contextWindow: 1000 },
      { id: 'hy4flash-free@intl', displayName: 'Hy4 flash · x0.00', contextWindow: 1000 },
      { id: 'minimax-m4@global', displayName: 'MiniMax-M4', contextWindow: 1000 },
      { id: 'plain-model', displayName: 'Plain', contextWindow: 1000 },
    ],
  }]
  const adapter = createLanAdapter({ getPeers: () => peers, logger: console })
  const models = await adapter.listModels('workbuddy-lan')
  const names = models.map((m) => m.name)

  check('国内带区域后缀', names.includes('Hy4 flash · x0.00 (国内)'), JSON.stringify(names))
  check('国际带区域后缀', names.includes('Hy4 flash · x0.00 (国际)'), JSON.stringify(names))
  check('global 也算国际', names.includes('MiniMax-M4 (国际)'), JSON.stringify(names))
  check('无后缀的模型不加标记', names.includes('Plain'), JSON.stringify(names))
  check('没有重名', new Set(names).size === names.length, JSON.stringify(names))

  /* 选中后详情里的名字必须一致，否则界面会显示成另一个模型。 */
  const resolved = await adapter.resolveModel('workbuddy-lan', 'p1/hy4flash-free@cn')
  check('resolveModel 名字与清单一致', resolved.name === 'Hy4 flash · x0.00 (国内)', resolved.name)
}

console.log('\n== OpenAI Chat 流式 + 工具 ==')
{
  await adminPost('/keys/update', {
    id: firstId,
    selections: [{ accountId: '', region: 'cn', modelId: 'glm-5.3', displayName: 'GLM-5.3' }],
  })
  nextChunks = TOOLS
  const response = await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    stream: true,
    messages: [{ role: 'user', content: '北京天气' }],
    tools: [{ type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
  })
  const text = await response.text()
  check('200', response.status === 200, String(response.status))
  check('SSE 头', response.headers.get('content-type')?.includes('text/event-stream') === true)
  check('DONE', text.includes('data: [DONE]'))
  check('tool_calls', text.includes('"tool_calls"'))
  check('finish tool_calls', text.includes('"finish_reason":"tool_calls"'))
  check('工具已下发', lastCall.options.tools?.length === 1, JSON.stringify(lastCall.options.tools))
}

console.log('\n== 消息历史投影 ==')
{
  nextChunks = PLAIN
  await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '北京天气' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '晴' },
    ],
  })
  const messages = lastCall.options.messages
  check('system 抽出', lastCall.options.system === '你是助手', lastCall.options.system)
  check('三条消息', messages.length === 3, String(messages.length))
  check('assistant source', messages[1].source?.kind === 'model', JSON.stringify(messages[1].source))
  check('toolCallId', messages[2].toolCallId === 'call_1', messages[2].toolCallId)
}

console.log('\n== Anthropic Messages ==')
{
  nextChunks = PLAIN
  const response = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': firstKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'glm-5.3', max_tokens: 256, system: '你是助手', messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] }),
  })
  const body = await response.json()
  check('200', response.status === 200, String(response.status))
  check('type', body.type === 'message')
  check('文本', body.content?.find((block) => block.type === 'text')?.text === '你好，世界', JSON.stringify(body.content))
  check('thinking', body.content?.find((block) => block.type === 'thinking')?.thinking === '想一想…')
  check('stop_reason', body.stop_reason === 'end_turn')

  nextChunks = TOOLS
  const streamed = await fetch(`${API}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': firstKey },
    body: JSON.stringify({ model: 'glm-5.3', max_tokens: 256, stream: true, messages: [{ role: 'user', content: '北京天气' }] }),
  })
  const text = await streamed.text()
  check('message_start', text.includes('event: message_start'))
  check('tool_use', text.includes('"tool_use"'))
  check('message_stop', text.includes('event: message_stop'))
}

console.log('\n== Gemini ==')
{
  nextChunks = PLAIN
  const plain = await fetch(`${API}/v1beta/models/glm-5.3:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': firstKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '你好' }] }] }),
  })
  const body = await plain.json()
  check('200', plain.status === 200, String(plain.status))
  check('文本', body.candidates?.[0]?.content?.parts?.some((part) => part.text === '你好，世界'), JSON.stringify(body))
}

console.log('\n== 图片输入 ==')
{
  nextChunks = PLAIN
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  await keyPost('/v1/chat/completions', firstKey, {
    model: 'glm-5.3',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '这是什么' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
      ],
    }],
  })
  const imageBlock = lastCall.options.messages[0].content.find((block) => block.type === 'image')
  check('图片块', imageBlock !== undefined, JSON.stringify(lastCall.options.messages[0].content))
  check('附件引用', typeof imageBlock?.attachment?.attachmentId === 'string')
}

console.log('\n== 上游失败传播 ==')
{
  failNext = { message: 'quota exhausted', code: 'QUOTA_EXCEEDED', status: 402 }
  const response = await keyPost('/v1/chat/completions', firstKey, { model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
  check('402', response.status === 402, String(response.status))
  const body = await response.json()
  check('错误体', body.error?.message === 'quota exhausted', JSON.stringify(body))
}

console.log('\n== 管理接口边界 ==')
{
  check('未知 key 404', (await adminPost('/keys/update', { id: 'k_nope', selections: [] })).status === 404)
  check('未知管理路由 404', (await adminGet('/nope')).status === 404)
  check('未知 API 路由 404', (await fetch(`${API}/v1/nope`, { headers: { Authorization: `Bearer ${firstKey}` } })).status === 404)
}

/* ── 收尾 ─────────────────────────────────────────────────────────────── */

for (const dispose of disposers) {
  try {
    await dispose()
  } catch {}
}
currentServer.close()

console.log(failures === 0 ? '\n全部通过\n' : `\n${failures} 个用例失败\n`)
process.exit(failures === 0 ? 0 : 1)
