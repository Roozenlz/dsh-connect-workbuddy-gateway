/**
 * HTTP 路由与鉴权。
 *
 * 两类路由，前缀分开，互不打扰：
 *
 *   `/workbuddy-gateway/*`        对外 API（四种协议），靠 API key 鉴权
 *   `/plugins/dsh-connect-workbuddy-gateway/*`  设置页用的管理接口，靠 DSH 自己的 loopback 闸门
 *
 * 对外 API 用 `kind:'prefix'` 的 node 原生 handler（`(req,res)`）而不是 `resource`
 * 形式：SSE 必须边收边写，`resource` 要求先把完整 `Response` 攒出来，等于把流式
 * 变成一次性缓冲。
 *
 * 鉴权收四个位置（各 SDK 各用一种）：`Authorization: Bearer`、`x-api-key`、
 * `x-goog-api-key`、`?key=`。比对的是设置页里那些 key 的 secret。
 */

import { networkInterfaces, hostname } from 'node:os'
import { startResponder, discoverPeers, broadcastAddresses, DEFAULT_DISCOVERY_PORT } from './discovery.js'
import { createPairingRegistry, PAIR_TTL_MS } from './pairing.js'
import { LAN_PROVIDER } from './lan-adapter.js'
import { sendJson, failureOf } from './util.js'
import { handleChat } from './openai-chat.js'
import { handleResponses } from './openai-responses.js'
import { handleMessages } from './anthropic.js'
import { handleGenerate, parseGeminiPath, geminiCatalog } from './gemini.js'
import { collectModels, directModelsByRegion, openAiCatalog, anthropicCatalog, catalogForSettings, liveModelKeys, pruneSelections } from './models.js'
import {
  readConfig,
  writeConfig,
  makeKey,
  normalizeSelections,
  normalizeConfig,
  newSecret,
  maskSecret,
  configPath,
  activeDataDirPath,
  isDefaultDataDir,
  DEFAULT_DATA_DIR_NAME,
} from './config.js'
import { buildCatalog, safeSuffixOf } from './catalog.js'
import { allAccounts } from './accounts.js'
import { regionOfProvider, providerOfRegion } from './resolve.js'
import { describeEndpoints, stripApiPrefix } from './endpoints.js'
import { allPoolHealth, poolStateMtime } from './health.js'
import { startListener, describeListenError, isValidPort, hostFor, HOST_ALL, HOST_LOOPBACK } from './listener.js'
import {
  readPeers,
  writePeers,
  normalizePeers,
  fetchPeerModels,
  requestPairing,
  claimPairing,
} from './peers.js'
import { lanAddresses } from './network.js'

const PREFIX = '/workbuddy-gateway'
const ADMIN_PREFIX = '/plugins/dsh-connect-workbuddy-gateway'

/**
 * 注册全部路由。
 * @param ctx 已注入 `webServer` 的上下文
 * @param env `{config, logger, providers}`；`providers` 每次请求现读
 * @returns 释放函数
 */
/**
 * 注册路由。
 *
 * **对外 API 直接挂在根路径上**（`/v1/chat/completions` 这种），因为那是所有
 * OpenAI / Anthropic / Gemini 客户端默认期待的形状 —— 让用户填一个带
 * `/workbuddy-gateway` 的 base 是没必要的负担，而且有些客户端根本不接受带路径
 * 前缀的 base URL。
 *
 * 但根路径不能整段接管：DSH 自己占着 `/api`、`/plugins` 以及前端静态资源。所以
 * 这里只精确匹配**协议自己的那几个路径**，不注册宽 prefix，避免和宿主抢请求。
 * 旧前缀 `/workbuddy-gateway` 保留为别名，已经填了它的客户端不会失效。
 *
 * @param ctx 已注入 `webServer` 的上下文
 * @param env `{config, logger, providers}`
 * @returns 释放函数
 */
/**
 * 告诉宿主：局域网 provider 的模型清单变了，请重读目录。
 *
 * ## 为什么必须发这个事件
 *
 * 会话页的模型选择器不会自己去问 adapter —— 它在会话建立时读一次目录，之后
 * 只听 `llm/models-updated`。分享方给 key 加了模型、接入方点了「刷新模型」，
 * 数据确实更新了（设置页能看到），但会话里的可选列表还是旧的，**只有重启
 * 插件（重新注册 adapter）才恢复**。
 *
 * 宿主自己的 provider 就是这么通知的（`dsh-llm-deepseek` 里
 * `changed: () => ctx.emit('llm/models-updated', provider)`）。
 *
 * @param ctx 宿主上下文（可能没有 emit，测试环境常见）
 */
function notifyModelsChanged(ctx) {
  try {
    ctx?.emit?.('llm/models-updated', LAN_PROVIDER)
  } catch {
    /* 老宿主或测试环境：没有事件总线就算了，不影响数据本身。 */
  }
}

/**
 * 一个模型清单的稳定指纹，用来判断它有没有变。
 *
 * 只比 id 顺序：显示名或窗口大小变了不影响用户能不能选到它，但**新增/删除
 * 一个模型**必须让会话里的选择器重读。
 *
 * @param models peer 上缓存的模型数组
 */
function modelIdsOf(models) {
  return (Array.isArray(models) ? models : []).map((m) => m?.id ?? '').join('\u0000')
}

export function registerRoutes(ctx, env) {
  const disposers = []

  /*
   * **设置页仍然挂在宿主的 webServer 上。** 它必须跟着 DSH 的前端一起走 ——
   * DSH 的页面从哪个 origin 加载，管理接口就得在哪个 origin，否则浏览器直接
   * 被同源策略挡掉。
   */
  disposers.push(ctx.webServer.register({
    kind: 'prefix',
    path: ADMIN_PREFIX,
    handler: (req, res) => {
      void dispatchAdmin(req, res, ctx, env)
    },
  }))

  /*
   * **client 模式不监听、不对外提供 API。**
   *
   * 接收方只是「接入别人的网关」，它自己再开一个端口既没人用，还会让同一台机器上
   * 出现两个网关。所以这一整块（监听、配对登记簿、发现应答器）只在上游模式下
   * 存在，client 模式下连状态都填成「未启用」，界面据此整块隐藏。
   */
  const upstreamMode = env.config.mode !== 'client'

  if (!upstreamMode) {
    env.listener = { port: env.config.port, host: HOST_LOOPBACK, listening: false, error: undefined, disabled: true }
    env.listenerReady = Promise.resolve(env.listener)
    env.pairing = undefined
    env.discovery = { port: env.config.discoveryPort ?? DEFAULT_DISCOVERY_PORT, listening: false, error: undefined, disabled: true }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }

  /*
   * **对外 API 走自己的监听端口**（见 src/listener.js），所以这里不再向宿主
   * 注册 `/v1/...`。
   *
   * 早期版本把 API 也挂在宿主上，于是 base URL 跟着 DSH 的端口跑：宿主换端口
   * （或被占用后自动挪位），用户就得改所有下游应用的配置。现在端口是插件自己的
   * 配置项，固定下来。
   */
  const listener = startListener({
    port: env.config.port,
    host: hostFor(env.config.allowLan),
    handler: (req, res) => dispatchApi(req, res, ctx, env),
    logger: ctx.logger,
  })

  /* 把监听状态交给路由层：设置页要显示"正在监听 / 端口被占用"。 */
  env.listener = listener.state
  env.listenerReady = listener.ready

  /*
   * 配对登记簿。
   *
   * 一直在，但接口本身只在 allowLan 时可达（见 handlePairing）。建在这里而不是
   * 按需创建，是因为设置页无论开关状态都要能显示「有哪些待批准请求」。
   */
  env.pairing = createPairingRegistry({ logger: ctx.logger })

  /*
   * **局域网发现只在「允许局域网访问」时开。**
   *
   * 没开这个开关意味着用户不想让别人知道这台机器上有网关，那么在局域网里应答
   * 广播就是自相矛盾的。开不开由 `allowLan` 决定，与 HTTP 监听同一个开关。
   */
  if (env.config.allowLan === true) {
    const responder = startResponder({
      port: env.config.discoveryPort ?? DEFAULT_DISCOVERY_PORT,
      announce: () => ({
        httpPort: env.config.port,
        name: env.config.shareName ?? '',
        lan: true,
      }),
      logger: ctx.logger,
    })
    env.discovery = responder.state
    env.discoveryReady = responder.ready
    disposers.push(() => { void responder.close() })
  } else {
    env.discovery = { port: env.config.discoveryPort ?? DEFAULT_DISCOVERY_PORT, listening: false, error: undefined }
  }

  return () => {
    for (const dispose of disposers) dispose()
    void listener.close()
  }
}

/* ── 对外 API ─────────────────────────────────────────────────────────── */

async function dispatchApi(req, res, ctx, env) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = normalizeApiPath(url.pathname)
  const method = req.method ?? 'GET'

  /*
   * **跨站来源先拦掉，再谈鉴权。**
   *
   * 网关只认 API key，没有 DSH 那套「会话 + 同源」的访问检查。少了 Origin 检查
   * 时，任何一个网页只要拿到 key（从剪贴板、从泄露的配置、从用户手滑粘贴到
   * 网页里）就能直接调用 —— 浏览器会带上 Origin 头，而这里原本没人看它。
   *
   * 顺序放在鉴权之前：被挡的请求不该耗尽一次 key 比对，也不该因为 key 的
   * 对错而给出不同的回应（那本身就是个探测信道）。
   */
  if (!originAllowed(req, env) ) {
    sendJson(res, 403, {
      error: {
        message: 'this gateway is called from a non-browser client; requests carrying an Origin header must come from a loopback page',
        type: 'invalid_request_error',
        code: 'origin_not_allowed',
      },
    })
    return
  }

  /*
   * 配对接口在**鉴权之前**处理：接收方此时还没有 key，那是它要来的东西。
   *
   * 这条路径的安全性不靠 key，靠三件事（见 src/pairing.js）：
   *   1. 请求只是「登记」，不返回任何凭据
   *   2. 凭据只在用户在**本机设置页**批准后才挂上
   *   3. 同一 nonce 只能领一次，且 5 分钟过期
   *
   * 也正因为如此，它必须**只在允许局域网访问时**才存在 —— 没开这个开关时，
   * 这台机器上不该有任何人能来申请配对。
   */
  if (path === '/pair/request' || path === '/pair/claim') {
    await handlePairing(req, res, url, path, env)
    return
  }

  const keyEntry = authenticate(req.headers, url)
  if (keyEntry === undefined) {
    sendJson(res, 401, {
      error: {
        message: 'invalid gateway api key: copy the key’s secret with the Copy button in Settings → WorkBuddy 模型网关 (masked values ending in … are not usable)',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      },
    })
    return
  }

  const scoped = { ...env, key: keyEntry }
  /*
   * `/v1`、`/anthropic`、`/openai` 三个前缀只是方便客户端填写，语义与根路径
   * 相同；归一到路由表那一层，下面只写一套。
   */
  const route = stripApiPrefix(path)
  /*
   * 模型列表有两个语义相同的入口，但**响应体形状必须按客户端来**：
   * Anthropic SDK 请求 `/v1/models` 时期待 `{data:[{type,id,display_name,…}]}`，
   * 给它 OpenAI 的 `{object:'list',data:[…]}` 会被判成"响应格式不兼容"。
   *
   * 判据是「请求里带没带 anthropic-version」——那是 Anthropic SDK 的固定行为，
   * 也是三家鉴权头里唯一能区分调用方的信号。没带就当 OpenAI 处理。
   */
  const wantsAnthropicShape = typeof req.headers['anthropic-version'] === 'string'

  /*
   * 接收方主动断开时来通知。
   *
   * 放在这里而不是 `/pair/*` 那段：它**需要 key 鉴权**（用对方持有的那把），
   * 而配对接口是按「还没有 key」设计的。也不走协议路由 —— 它不属于任何协议。
   */
  if (path === '/peer/disconnect') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: { message: 'use POST', type: 'invalid_request_error', code: 'method_not_allowed' } })
      return
    }
    /*
     * 只允许断开「通过配对分享出去的」key。自己手动建的 key 不该被远端
     * 一句话删掉 —— 它可能被别的用途在用。
     */
    if (keyEntry.sharedWith === undefined) {
      sendJson(res, 400, {
        error: {
          message: 'this key was not issued through pairing, so it cannot be disconnected remotely',
          type: 'invalid_request_error',
          code: 'not_a_shared_key',
        },
      })
      return
    }
    const config = readConfig()
    config.keys = config.keys.filter((entry) => entry.id !== keyEntry.id)
    writeConfig(config)
    ctx.logger.info('workbuddy-gateway: a device disconnected; its shared key was removed')
    sendJson(res, 200, { ok: true, removed: keyEntry.id })
    return
  }

  try {
    if (route === '/healthz' || route === '/') {
      const info = describeEndpoints(originOf(ctx, env))
      sendJson(res, 200, {
        ok: true,
        root: info.root,
        endpoints: info.endpoints.map((entry) => ({ id: entry.id, name: entry.name, baseUrl: entry.baseUrl })),
        key: { id: keyEntry.id, label: keyEntry.label, models: keyCatalog(keyEntry, env).map((entry) => entry.name) },
        protocols: info.endpoints.map((entry) => entry.id),
      })
      return
    }
    if (method === 'GET' && route === '/models') {
      /*
       * 先补一次选：客户端常常比设置页更早被打开，那时默认 key 还没勾过任何
       * 模型，列表会是空的 —— 对用户来说就是「网关没起来」。
       */
      await env.ensureSeeded?.()
      /*
       * **再刷一次上游目录。** 客户端不一定打开过设置页，而清单必须反映上游此刻
       * 提供的模型 —— 否则上游下架/取消勾选的模型会一直留在这把 key 的清单里。
       * 刷新失败时 `liveModels` 保持上一次的值，不会把清单清空。
       */
      await refreshLiveModels(env)
      const fresh = authenticate(req.headers, url) ?? keyEntry
      const catalog = keyCatalog(fresh, env)
      sendJson(res, 200, wantsAnthropicShape ? anthropicCatalog(catalog) : openAiCatalog(catalog))
      return
    }
    if (method === 'GET' && route === '/accounts') {
      sendJson(res, 200, { accounts: publicAccounts(env) })
      return
    }
    if (method === 'GET' && (route === '/v1beta/models' || route === '/models/gemini')) {
      const catalog = keyCatalog(keyEntry, env)
      sendJson(res, 200, geminiCatalog(catalog.map((entry) => ({
        id: entry.name,
        name: entry.displayName === '' ? entry.name : entry.displayName,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxTokens,
        reasoningEfforts: entry.reasoningEfforts,
      }))))
      return
    }
    if (method === 'POST' && route === '/chat/completions') {
      await handleChat(req, res, scoped)
      return
    }
    if (method === 'POST' && route === '/responses') {
      await handleResponses(req, res, scoped)
      return
    }
    if (method === 'POST' && route === '/messages') {
      await handleMessages(req, res, scoped)
      return
    }
    if (method === 'POST' && route === '/messages/count_tokens') {
      sendJson(res, 200, { input_tokens: 0 })
      return
    }
    const gemini = parseGeminiPath(path)
    if (method === 'POST' && gemini !== undefined) {
      await handleGenerate(req, res, scoped, gemini)
      return
    }
    sendJson(res, 404, {
      error: { message: `no such route: ${method} ${path}`, type: 'invalid_request_error', code: 'not_found' },
    })
  } catch (error) {
    const failure = failureOf(error)
    if (!res.headersSent) {
      sendJson(res, failure.status, { error: { message: failure.message, type: failure.code, code: failure.code } })
      return
    }
    res.end()
  }
}

/* ── 管理接口（设置页用） ─────────────────────────────────────────────── */

async function dispatchAdmin(req, res, ctx, env) {
  if (!loopbackOnly(req)) {
    sendJson(res, 403, { error: 'the gateway admin routes only accept loopback requests' })
    return
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = normalizePath(url.pathname, ADMIN_PREFIX)
  const method = req.method ?? 'GET'
  try {
    if (method === 'GET' && path === '/state') {
      /* 设置页打开是最可靠的「provider 肯定就绪」时机：顺手补选。 */
      await env.ensureSeeded?.()
      /*
       * 刷新目录并把失效的勾选清掉 —— 设置页读的是落盘配置，只忽略不清理的话，
       * 画面上仍会列出上游已经没有的模型。
       */
      if (await refreshLiveModels(env)) pruneStoredSelections(env)
      sendJson(res, 200, await adminState(ctx, env))
      return
    }
    if (method === 'POST' && path === '/state/reseed') {
      /*
       * 用户主动要求「把某把 key 填满」时用。清掉 seeded 标记再跑一次，
       * 于是 ensureSeeded 会认它。
       */
      const body = await readJsonBody(req)
      const config = readConfig()
      const target = config.keys.find((entry) => entry.id === body?.id)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such key: ${String(body?.id)}` })
        return
      }
      delete target.seeded
      target.selections = []
      writeConfig(config)
      await env.ensureSeeded?.()
      sendJson(res, 200, { keys: publicKeys(readConfig(), env) })
      return
    }
    if (method === 'POST' && path === '/keys') {
      const body = await readJsonBody(req)
      const config = readConfig()
      const entry = makeKey({
        label: typeof body?.label === 'string' ? body.label : '',
        selections: body?.selections,
      })
      config.keys.push(entry)
      writeConfig(config)
      sendJson(res, 200, { keys: publicKeys(config, env), created: { id: entry.id, secret: entry.secret } })
      return
    }
    if (method === 'POST' && path === '/keys/update') {
      const body = await readJsonBody(req)
      const config = readConfig()
      const target = config.keys.find((entry) => entry.id === body?.id)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such key: ${String(body?.id)}` })
        return
      }
      if (typeof body.label === 'string') target.label = body.label.slice(0, 80)
      if (typeof body.enabled === 'boolean') target.enabled = body.enabled
      if (body.selections !== undefined) target.selections = normalizeSelections(body.selections)
      writeConfig(config)
      sendJson(res, 200, { keys: publicKeys(config, env) })
      return
    }
    if (method === 'POST' && path === '/keys/delete') {
      const body = await readJsonBody(req)
      const config = readConfig()
      const before = config.keys.length
      config.keys = config.keys.filter((entry) => entry.id !== body?.id)
      if (config.keys.length === before) {
        sendJson(res, 404, { error: `no such key: ${String(body?.id)}` })
        return
      }
      writeConfig(config)
      sendJson(res, 200, { keys: publicKeys(config, env) })
      return
    }
    if (method === 'POST' && path === '/keys/reveal') {
      const body = await readJsonBody(req)
      const config = readConfig()
      const target = config.keys.find((entry) => entry.id === body?.id)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such key: ${String(body?.id)}` })
        return
      }
      sendJson(res, 200, { id: target.id, secret: target.secret })
      return
    }
    if (method === 'POST' && path === '/keys/rotate') {
      const body = await readJsonBody(req)
      const config = readConfig()
      const target = config.keys.find((entry) => entry.id === body?.id)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such key: ${String(body?.id)}` })
        return
      }
      target.secret = newSecret()
      writeConfig(config)
      sendJson(res, 200, { keys: publicKeys(config, env), secret: target.secret })
      return
    }
    if (method === 'POST' && path === '/config/data-dir') {
      /*
       * 改配置目录。
       *
       * **不能只写进 keys.json** —— 那个文件就在被指向的目录里，改它等于让一个新
       * 文件去描述「以后该读哪个文件」，自相矛盾。所以这项写进插件配置
       * （`cordis.patch.yml` 的那一行）。
       */
      const body = await readJsonBody(req)
      const requested = typeof body?.dataDir === 'string' ? body.dataDir.trim() : ''

      /* 相对路径要能被解析成绝对路径，否则运行时会拼出一个诡异位置。 */
      if (requested !== '' && !isResolvablePath(requested)) {
        sendJson(res, 400, { error: `"${requested}" is not a usable directory path` })
        return
      }

      const saved = await savePluginConfig(ctx, env, { dataDir: requested }, 'dataDir')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }

      /*
       * 如实告诉用户发生了什么：新目录**不会**自动继承旧 key。与其让他下次打开
       * 设置页发现 key 全空，不如现在就说。
       */
      sendJson(res, 200, {
        ok: true,
        requested,
        via: saved.via,
        note: 'the plugin reloads to apply this; keys in the previous directory are not copied over',
      })
      return
    }
    if (method === 'POST' && path === '/pair/approve') {
      /*
       * 本机批准一个配对请求。
       *
       * 这是整个流程里**唯一**会把凭据交出去的一步，所以它做三件事而不是一件：
       *
       *   1. 为这次配对**新建一把 key**（不复用现有 key）—— 对方拿到的是一把
       *      独立、可单独撤销的凭据，撤销它不影响用户自己的 key。
       *   2. 把这把 key 的勾选限定在用户选的模型上 —— 分享的是「这几个模型」，
       *      不是「整把 key 的全部权限」。
       *   3. 把 base URL（局域网地址）一起交给对方。
       *
       * 只在 loopback 可达（本函数入口有闸门），所以局域网设备改不了这个决定。
       */
      const body = await readJsonBody(req)
      const nonce = typeof body?.nonce === 'string' ? body.nonce.trim() : ''
      const sourceKeyId = typeof body?.keyId === 'string' ? body.keyId.trim() : ''
      if (nonce === '') {
        sendJson(res, 400, { error: 'nonce is required' })
        return
      }

      /* 找到用户选的那把 key，用它的勾选作为「能分享什么」的上限。 */
      const config = readConfig()
      const source = config.keys.find((entry) => entry.id === sourceKeyId)
      if (source === undefined) {
        sendJson(res, 404, { error: `no such key: ${sourceKeyId}` })
        return
      }

      /*
       * 分享哪些模型：用户显式勾的（modelList），且必须落在源 key 的勾选之内。
       * 这样即使界面被绕过，也无法分享出源 key 本身没有的模型。
       */
      const allowed = new Map()
      for (const selection of source.selections ?? []) {
        const live = env.liveModels
        if (live !== undefined && !live.has(`${selection.region ?? ''}\u0000${selection.modelId}`)) continue
        const name = buildCatalog([selection], publicAccounts(env))[0]
        if (name !== undefined) allowed.set(name.name, selection)
      }

      const requested = Array.isArray(body?.models) ? body.models.filter((m) => typeof m === 'string') : []
      const picked = requested.length === 0
        ? [...allowed.values()]
        : requested.map((name) => allowed.get(name)).filter((entry) => entry !== undefined)
      if (picked.length === 0) {
        sendJson(res, 400, { error: 'none of the requested models are served by that key' })
        return
      }

      /*
       * 新 key：独立凭据，撤销它不影响源 key。
       *
       * **标签必须能区分是哪个设备。** 之前固定叫 `LAN share`，结果用户手动建的
       * key 也叫这个名字时，设置页里出现两条一模一样的「LAN share」—— 撤销时
       * 点错哪一条完全靠运气，删掉了不该删的那把。现在带上设备名或地址。
       */
      const requester = env.pairing?.describe(nonce)
      const sharedLabel = typeof body?.label === 'string' && body.label.trim() !== ''
        ? body.label.trim()
        : defaultShareLabel(requester?.deviceName, requester?.address)
      const created = makeKey({ label: sharedLabel })
      created.selections = normalizeSelections(picked)
      created.seeded = true
      config.keys.push(created)
      writeConfig(config)

      /* 交给对方的地址：优先用探测到的局域网地址，那是对方真能连上的那个。 */
      const addresses = await lanAddresses()
      const baseUrl = addresses.length === 0
        ? `http://127.0.0.1:${env.config.port}`
        : `http://${addresses[0]}:${env.config.port}`

      const grant = {
        baseUrl,
        secret: created.secret,
        keyLabel: created.label,
        keyId: created.id,
        endpoints: describeEndpoints(baseUrl).endpoints.map((entry) => ({
          id: entry.id,
          name: entry.name,
          baseUrl: entry.baseUrl,
        })),
        models: buildCatalog(created.selections, publicAccounts(env)).map((entry) => ({
          id: entry.name,
          displayName: entry.displayName,
          contextWindow: entry.contextWindow,
          maxTokens: entry.maxTokens,
          reasoningEfforts: entry.reasoningEfforts,
        })),
      }

      const approved = env.pairing?.approve(nonce, grant)
      if (approved?.error !== undefined) {
        /*
         * 批准失败时把刚建的 key 撤掉 —— 否则配置里会留下一把没人知道的
         * key，而它是有权限的。
         */
        const rollback = readConfig()
        rollback.keys = rollback.keys.filter((entry) => entry.id !== created.id)
        writeConfig(rollback)
        sendJson(res, 400, { error: approved.error })
        return
      }

      /*
       * **把这把 key 分享给了谁记下来。**
       *
       * 不记的话，分享出去之后就看不出「哪把 key 在哪台设备上」，于是既没法在
       * 界面上撤销某一次分享（不知道删哪个），也没法在撤销时连带删掉那把 key。
       *
       * 记在批准成功之后：批准失败时上面已经把 key 删了，不该留下一条指向空
       * key 的分享记录。
       */
      const record = readConfig()
      const target = record.keys.find((entry) => entry.id === created.id)
      if (target !== undefined) {
        target.sharedWith = {
          deviceName: approved.deviceName ?? '',
          address: approved.address ?? '',
          sharedAt: Date.now(),
        }
        writeConfig(record)
      }

      sendJson(res, 200, {
        ok: true,
        keyId: created.id,
        models: grant.models.length,
        baseUrl,
        sharedWith: target?.sharedWith,
      })
      return
    }
    if (method === 'POST' && path === '/share/revoke') {
      /*
       * 撤销一次分享。
       *
       * **同时删掉那把 key** —— 用户的要求是「撤销了分享，绑定的 key 一起删」。
       * 这不是快捷方式而是语义问题：那把 key 的存在意义就是「给那台设备用」，
       * 留着它等于留一把没人管的凭据。想只停用不删除，用 key 自己的「停用」。
       */
      const body = await readJsonBody(req)
      const keyId = typeof body?.keyId === 'string' ? body.keyId.trim() : ''
      if (keyId === '') {
        sendJson(res, 400, { error: 'keyId is required' })
        return
      }
      const config = readConfig()
      const target = config.keys.find((entry) => entry.id === keyId)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such key: ${keyId}` })
        return
      }
      config.keys = config.keys.filter((entry) => entry.id !== keyId)
      writeConfig(config)
      sendJson(res, 200, {
        ok: true,
        revoked: { id: target.id, label: target.label, sharedWith: target.sharedWith },
        keys: publicKeys(readConfig(), env),
      })
      return
    }
    if (method === 'POST' && path === '/pair/cancel') {
      /*
       * 本机取消一个**待批准**的请求。
       *
       * 之前只能「拒绝」，而拒绝只对还没批准的请求有意义；批准之后那条记录已经
       * 变成「等对方来领」，界面上还挂着，用户看着像卡住了。这里让两种状态都能
       * 清掉：待批准的丢弃，已批准但还没领的也丢弃（对方再来领会拿到 404，
       * 重新申请即可）。
       */
      const body = await readJsonBody(req)
      const nonce = typeof body?.nonce === 'string' ? body.nonce.trim() : ''
      const cancelled = env.pairing?.deny(nonce)
      if (cancelled?.error !== undefined) {
        sendJson(res, 404, { error: cancelled.error })
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'POST' && path === '/pair/deny') {
      const body = await readJsonBody(req)
      const nonce = typeof body?.nonce === 'string' ? body.nonce.trim() : ''
      const denied = env.pairing?.deny(nonce)
      if (denied?.error !== undefined) {
        sendJson(res, 404, { error: denied.error })
        return
      }
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'POST' && path === '/config/share-name') {
      /* 本机在局域网发现应答里的显示名。纯展示信息，但仍限长限字符。 */
      const body = await readJsonBody(req)
      const raw = typeof body?.shareName === 'string' ? body.shareName.trim() : ''
      if (raw.length > 64) {
        sendJson(res, 400, { error: 'shareName must be 64 characters or fewer' })
        return
      }
      const saved = await savePluginConfig(ctx, env, { shareName: raw }, 'shareName')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }
      sendJson(res, 200, { ok: true, shareName: raw, via: saved.via })
      return
    }
    /* ── client 模式：接入其他设备 ─────────────────────────────────── */

    if (method === 'GET' && path === '/peers') {
      const peers = readPeers()
      sendJson(res, 200, { peers: peers.map(publicPeer) })
      return
    }
    if (method === 'POST' && path === '/peers/scan') {
      /*
       * 扫描局域网里的网关。
       *
       * 走 UDP 广播（见 src/discovery.js）。**只在 client 模式可用** —— 上游
       * 模式下用户要找的是「谁来接入我」，那是配对批准，不是扫描。
       */
      if (env.config.mode !== 'client') {
        sendJson(res, 400, { error: 'scanning is only available in client mode' })
        return
      }
      const found = await discoverPeers({
        port: env.config.discoveryPort ?? DEFAULT_DISCOVERY_PORT,
        timeoutMs: 1500,
        logger: ctx.logger,
      })
      sendJson(res, 200, {
        peers: found.map((entry) => ({
          host: entry.host,
          httpPort: entry.httpPort,
          baseUrl: `http://${entry.host}:${entry.httpPort}`,
          name: entry.name,
        })),
      })
      return
    }
    if (method === 'POST' && path === '/peers/diagnose') {
      /*
       * 「找不到网关」自助诊断。
       *
       * 广播跨不过路由器、跨不过 AP 隔离、跨不过不同网段 —— 这些失败在接收方
       * 看来都是同一句「没找到」，而原因完全不同，处理方式也不同。所以把能查的
       * 都查一遍，逐条给出结论。
       *
       * **同时测 TCP**：UDP 广播被拦但 TCP 通，是 AP 隔离最典型的表现 —— 那种
       * 情况手动填地址就能用，值得单独指出来。
       */
      const port = env.config.discoveryPort ?? DEFAULT_DISCOVERY_PORT
      const addresses = await lanAddresses()
      const found = await discoverPeers({ port, timeoutMs: 1500, logger: ctx.logger })
      /*
       * 请求体只读一次 —— 流只能消费一遍，读第二次会拿到空对象。
       */
      const body = await readJsonBody(req)
      const manual = normalizeBaseUrl(typeof body?.baseUrl === 'string' ? body.baseUrl : '')

      /* 若用户手填了地址，顺带测一下 TCP 是否通。 */
      let reachable
      if (manual !== undefined) {
        reachable = await probeTcp(manual, 2500)
      }

      sendJson(res, 200, {
        localAddresses: addresses,
        broadcastTargets: broadcastAddresses(),
        discoveryPort: port,
        found: found.map((entry) => ({
          host: entry.host,
          httpPort: entry.httpPort,
          baseUrl: `http://${entry.host}:${entry.httpPort}`,
          name: entry.name,
        })),
        ...(manual === undefined ? {} : { manual, reachable }),
        checks: [
          {
            id: 'broadcast-possible',
            ok: addresses.length > 0,
            label: '本机有局域网地址',
            detail: addresses.length > 0
              ? `本机在 ${addresses.join(', ')}`
              : '本机没有局域网地址，UDP 广播发不出去',
          },
          {
            id: 'found-any',
            ok: found.length > 0,
            label: '广播扫描到了网关',
            detail: found.length > 0
              ? `找到 ${found.length} 个`
              : '广播一个都没收到。若下面「手动地址」是通的，就是广播被拦（AP 隔离最常见），用手动地址即可',
          },
          ...(manual === undefined
            ? []
            : [{
              id: 'tcp-reachable',
              ok: reachable === true,
              label: `TCP 能连到 ${manual}`,
              detail: reachable === true
                ? 'TCP 通，可以直接用这个地址申请接入'
                : 'TCP 也不通：两台机器不在同一网络，或对方没开网关/被防火墙拦',
            }]),
        ],
        hints: [
          '两台机器必须在同一个二层网络（同一个路由器的同一网段，例如都是 192.168.31.x）',
          '很多路由器/访客 WiFi 默认开启「AP 隔离」，它会拦掉设备之间的广播 —— 换成主网络再试',
          'Windows 首次开启局域网访问可能需要在防火墙里放行 UDP 8791 与 TCP 8790',
          '广播被拦时直接用手动地址：http://<对方IP>:8790',
        ],
      })
      return
    }
    if (method === 'POST' && path === '/peers/request') {
      /* 向选中的网关申请配对。只拿 nonce，不拿凭据。 */
      if (env.config.mode !== 'client') {
        sendJson(res, 400, { error: 'pairing requests are only available in client mode' })
        return
      }
      const body = await readJsonBody(req)
      /*
       * 支持**手动填地址**：广播被路由器拦掉时（AP 隔离、跨网段），这是唯一
       * 还能用的路径。规整掉用户可能多敲的斜杠与空格。
       */
      const baseUrl = normalizeBaseUrl(body?.baseUrl)
      if (baseUrl === undefined) {
        sendJson(res, 400, { error: 'baseUrl must look like http://192.168.31.107:8790' })
        return
      }
      /*
       * `deviceName` 允许缺省，也允许是空串 —— 那是「用户没填名字」，不是错误。
       *
       * **不能用 `??`**：它只在 null/undefined 时兜底，而手动填地址那条路径传的
       * 是空字符串，`??` 会放过它，于是 '' 一路走到 pairing.request 被拒成
       * 「deviceName is required」。用户什么都没做错，却看到一个字段名报错。
       */
      const deviceName = typeof body?.deviceName === 'string' && body.deviceName.trim() !== ''
        ? body.deviceName.trim()
        : defaultDeviceName()
      const result = await requestPairing(baseUrl, deviceName)
      if (result.error !== undefined) {
        sendJson(res, 400, { error: result.error })
        return
      }
      /*
       * 记下「正在等哪一个」，领取时不用让用户再输一遍地址。
       *
       * `targetName` 是**对方**在广播/手填时给出的名字。领取成功后用它给这条
       * 接入记录命名（「接入自 书房的电脑」），比显示对方的「共享给 xxx」更
       * 符合接收方的视角。
       */
      env.pendingPairing = {
        baseUrl,
        nonce: result.nonce,
        expiresAt: result.expiresAt,
        targetName: typeof body?.targetName === 'string' ? body.targetName.trim().slice(0, 64) : '',
      }
      sendJson(res, 200, {
        nonce: result.nonce,
        expiresAt: result.expiresAt,
        note: 'approve this on the gateway machine, then press "I have approved it"',
      })
      return
    }
    if (method === 'POST' && path === '/peers/reset') {
      /*
       * 放弃本机当前这次等待，回到「可以重新申请」的状态。
       *
       * 用在申请失效之后：nonce 过期、被对方取消、或已经被领过。没有这个接口
       * 时，界面会一直挂着「等待批准」，而那个 nonce 已经没用了 —— 用户除了重装
       * 没有别的办法。
       */
      env.pendingPairing = undefined
      sendJson(res, 200, { ok: true })
      return
    }
    if (method === 'POST' && path === '/peers/claim') {
      /*
       * 领取被批准的结果并保存成一个 peer。
       *
       * `pending` 是正常中间态：那台机器上还没人去点批准。返回 202 让界面继续等，
       * 而不是显示一个错误。
       */
      if (env.config.mode !== 'client') {
        sendJson(res, 400, { error: 'claiming is only available in client mode' })
        return
      }
      const body = await readJsonBody(req)
      const baseUrl = typeof body?.baseUrl === 'string' && body.baseUrl !== ''
        ? body.baseUrl
        : env.pendingPairing?.baseUrl
      const nonce = typeof body?.nonce === 'string' && body.nonce !== ''
        ? body.nonce
        : env.pendingPairing?.nonce
      if (baseUrl === undefined || nonce === undefined) {
        sendJson(res, 400, { error: 'no pairing request in progress; start one first' })
        return
      }
      const result = await claimPairing(baseUrl, nonce)
      if (result.pending === true) {
        sendJson(res, 202, { pending: true, note: result.note ?? 'waiting for approval on the gateway machine' })
        return
      }
      if (result.error !== undefined) {
        /*
         * **失败时把这次等待清掉。**
         *
         * 否则界面会一直停在「等待批准」，而那个 nonce 已经没用了 —— 用户唯一
         * 能做的就是重装。清掉之后设置页会重新给出「申请接入」的入口，重新申请
         * 会拿到新 nonce，流程照走。
         */
        env.pendingPairing = undefined
        sendJson(res, 400, { error: result.error, retryable: result.retryable === true })
        return
      }

      /* 存下来。同一台网关重复接入就覆盖，避免 peers 里堆一串重复项。 */
      const grant = result.grant
      const peers = readPeers().filter((entry) => entry.baseUrl !== grant.baseUrl)
      peers.push({
        baseUrl: grant.baseUrl,
        secret: grant.secret,
        /*
         * **对接收方来说，标签该说「接入自哪台设备」。**
         *
         * `grant.label` 是发送方那边的命名（「共享给 xxx」），从接收方看语义是
         * 反的 —— 用户看到「共享给 RoozenMacBook」会以为自己是分享方。
         *
         * 优先用对方广播里报的名字（申请时已拿到），没有就用地址。地址总是有的，
         * 所以永远不会出现空标签。
         */
        label: describePeerTarget(env.pendingPairing?.targetName, grant.baseUrl),
        addedAt: Date.now(),
        models: grant.models.map((model) => ({
          id: model.id,
          ...(typeof model.displayName === 'string' ? { displayName: model.displayName } : {}),
          ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
          ...(typeof model.maxTokens === 'number' ? { maxTokens: model.maxTokens } : {}),
          ...(Array.isArray(model.reasoningEfforts) ? { reasoningEfforts: model.reasoningEfforts } : {}),
          /* 图片能力也要带过来，否则接入方按纯文本处理，发图会被拒。 */
          ...(Array.isArray(model.inputModalities)
            ? { inputModalities: model.inputModalities.filter((m) => typeof m === 'string') }
            : {}),
        })),
      })
      writePeers(peers)
      env.pendingPairing = undefined
      /*
       * 刚接入一台网关：它的模型必须立刻出现在会话的选择器里，不必重启插件。
       */
      notifyModelsChanged(ctx)
      sendJson(res, 200, { ok: true, peer: publicPeer(peers.find((entry) => entry.baseUrl === grant.baseUrl)), peers: readPeers().map(publicPeer) })
      return
    }
    if (method === 'POST' && path === '/peers/remove') {
      /*
       * 接收方断开一台网关。
       *
       * **要通知对方。** 只删自己这边的 peer，分享方那边的 key 和分享记录还在，
       * 界面显示「共享给某某」却没人用了 —— 用户报的就是这个不同步。
       *
       * 通知走一次尽力而为的请求：对方可能已经关机、可能撤销了。**通知失败不能
       * 阻止本地断开**，否则用户会被一台连不上的机器卡住。所以先删本地，再通知。
       */
      const body = await readJsonBody(req)
      const id = typeof body?.id === 'string' ? body.id : ''
      const before = readPeers()
      const target = before.find((entry) => entry.id === id)
      const after = before.filter((entry) => entry.id !== id)
      if (after.length === before.length) {
        sendJson(res, 404, { error: `no such peer: ${id}` })
        return
      }
      writePeers(after)
      /* 移除后它的模型必须从会话选择器里消失。 */
      notifyModelsChanged(ctx)

      /* 尽力通知对方：让它在自己那边把这次分享收回。 */
      let notified = false
      if (target !== undefined) {
        notified = await notifyDisconnect(target, ctx.logger)
      }
      sendJson(res, 200, {
        ok: true,
        peers: after.map(publicPeer),
        notified,
        ...(notified ? {} : { note: 'the other device could not be told; revoke the share there if you want it gone' }),
      })
      return
    }

    if (method === 'POST' && path === '/peers/refresh') {
      /* 拉一次某台网关的实时模型清单，顺便把它缓存回 peers。 */
      const body = await readJsonBody(req)
      const id = typeof body?.id === 'string' ? body.id : ''
      const peers = readPeers()
      const target = peers.find((entry) => entry.id === id)
      if (target === undefined) {
        sendJson(res, 404, { error: `no such peer: ${id}` })
        return
      }
      const result = await fetchPeerModels(target)
      /*
       * **被撤销了就把本地这条也删掉。**
       *
       * 分享方点「撤销分享」时会连带删掉那把 key，这边下一次请求就是 401。
       * 留着这条 peer 只会让列表里挂一个点了就失败的条目 —— 用户要求「撤销后
       * 接入方的已接入列表应该同步」。
       */
      if (result.revoked === true) {
        writePeers(peers.filter((entry) => entry.id !== id))
        notifyModelsChanged(ctx)
        sendJson(res, 200, {
          ok: false,
          revoked: true,
          removed: id,
          error: result.error,
          peers: readPeers().map(publicPeer),
        })
        return
      }
      if (result.error !== undefined) {
        sendJson(res, 502, { error: result.error })
        return
      }
      target.models = result.models
      writePeers(peers)
      /*
       * 清单可能新增/删除了模型（分享方给 key 加了模型）。不通知的话会话里的
       * 选择器还是旧列表，用户只能重启插件。
       */
      notifyModelsChanged(ctx)
      sendJson(res, 200, { ok: true, peer: publicPeer(target) })
      return
    }
    if (method === 'POST' && path === '/peers/verify') {
      /*
       * 检查所有已接入的网关是否还有效，把被撤销的清掉。
       *
       * 接入方定时跑它 —— 分享方撤销之后，这边最多一个周期就能看到那条消失，
       * 不必等用户手动点「刷新模型」。
       */
      const peers = readPeers()
      const removed = []
      const kept = []
      let modelsChanged = false
      for (const peer of peers) {
        const result = await fetchPeerModels(peer)
        if (result.revoked === true) {
          removed.push({ id: peer.id, label: peer.label, baseUrl: peer.baseUrl })
          modelsChanged = true
          continue
        }
        /* 只是暂时连不上（对方关机/断网）：保留，不清模型缓存。 */
        if (result.models !== undefined) {
          /* 只在清单真的变了才记「需要通知」，否则每 30 秒白刷一次 UI。 */
          if (modelIdsOf(peer.models) !== modelIdsOf(result.models)) modelsChanged = true
          peer.models = result.models
        }
        kept.push(peer)
      }
      if (removed.length > 0) writePeers(kept)
      /*
       * 定时校验里如果发现模型清单变了（分享方加了模型、或某台被撤销），
       * 同样要通知宿主 —— 用户不该为了看到新模型去重启插件。
       */
      if (modelsChanged) notifyModelsChanged(ctx)
      sendJson(res, 200, {
        ok: true,
        removed,
        peers: kept.map(publicPeer),
      })
      return
    }

    if (method === 'POST' && path === '/lan/probe') {
      /*
       * 自检：宿主能不能真的用这个 provider 发起一次调用。
       *
       * 起因是一个真实故障 —— adapter 只是「方法名相同」的普通对象时，注册和
       * 列表都正常（模型出现在选择器里），但第一次对话就崩：
       *
       *   registration.adapter.prepareCall is not a function
       *
       * 因为这个方法是 `LlmAdapter` 基类提供的。只看「注册成功」不够，必须让
       * 宿主真的解析一个模型，才能证明整条路径可用。
       *
       * 这里用 `resolveModelInfo`（它会走到 adapter 的 resolveModel），不发起
       * 真实对话 —— 那个要花钱，用户自己会试。
       */
      const body = await readJsonBody(req)
      const llm = ctx.get('llm')
      if (llm === undefined) {
        sendJson(res, 503, { error: 'no llm service' })
        return
      }
      const modelId = typeof body?.modelId === 'string' && body.modelId !== ''
        ? body.modelId
        : (await llm.listModels(LAN_PROVIDER).catch(() => []))[0]?.id
      if (modelId === undefined) {
        sendJson(res, 400, { error: 'no model to probe; connect a gateway first' })
        return
      }
      try {
        const info = await llm.resolveModelInfo(LAN_PROVIDER, modelId)
        sendJson(res, 200, {
          ok: true,
          modelId,
          name: info?.name,
          contextWindow: info?.context?.contextWindow,
          maxTokens: info?.defaultMaxTokens,
        })
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          modelId,
          error: error instanceof Error ? error.message : String(error),
          code: error?.code,
        })
      }
      return
    }
    if (method === 'GET' && path === '/lan/status') {
      /*
       * 接收方的接入状态：宿主认识 `workbuddy-lan` 吗、它现在能列出哪些模型。
       *
       * 这是「设置页能看到模型、会话里却没有」这类问题的判断依据 —— 两种情况
       * 各有明确原因，看一眼就知道该修哪。
       */
      const llm = ctx.get('llm')
      const providers = llm === undefined ? [] : llm.listProviders().map((entry) => entry.id)
      const registered = providers.includes(LAN_PROVIDER)
      let models = []
      let error
      if (registered) {
        try {
          models = (await llm.listModels(LAN_PROVIDER)).map((model) => ({ id: model.id, name: model.name }))
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught)
        }
      }
      const peers = readPeers()
      sendJson(res, 200, {
        mode: env.config.mode === 'client' ? 'client' : 'upstream',
        provider: LAN_PROVIDER,
        registered,
        providers,
        peers: peers.map((peer) => ({ id: peer.id, label: peer.label, baseUrl: peer.baseUrl, models: (peer.models ?? []).length })),
        models,
        ...(error === undefined ? {} : { error }),
        hints: buildLanHints({ mode: env.config.mode, registered, peers, models }),
      })
      return
    }

    if (method === 'POST' && path === '/config/mode') {
      /*
       * 切换运行模式。
       *
       * 这是一次**整体角色切换**，两套配置项互不相干，所以切换后插件要重启，
       * 界面也会整块换成另一套。
       */
      const body = await readJsonBody(req)
      const mode = typeof body?.mode === 'string' ? body.mode.trim() : ''
      if (mode !== 'upstream' && mode !== 'client') {
        sendJson(res, 400, { error: 'mode must be "upstream" or "client"' })
        return
      }
      const saved = await savePluginConfig(ctx, env, { mode }, 'mode')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }
      sendJson(res, 200, { ok: true, mode, via: saved.via, note: 'the plugin reloads with the other role' })
      return
    }

    if (method === 'POST' && path === '/config/origin-policy') {
      /*
       * 改浏览器来源策略。
       *
       * 只接受三个已知值：这是个安全检查，模糊取值（拼错、大小写不对）应当被拒，
       * 而不是「不认识的就当最宽松」。
       */
      const body = await readJsonBody(req)
      const policy = typeof body?.policy === 'string' ? body.policy.trim() : ''
      if (!['loopback', 'self', 'lan'].includes(policy)) {
        sendJson(res, 400, { error: 'originPolicy must be one of: loopback, self, lan' })
        return
      }
      const saved = await savePluginConfig(ctx, env, { originPolicy: policy }, 'originPolicy')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }
      sendJson(res, 200, {
        ok: true,
        policy,
        via: saved.via,
        note: 'the plugin reloads to apply this; requests without an Origin header are unaffected',
      })
      return
    }
    if (method === 'POST' && path === '/config/allow-lan') {
      /*
       * 开关局域网访问。
       *
       * 这是**安全边界的变更**，所以只接受 loopback 调用（本函数入口已有闸门），
       * 并且要求显式传布尔值 —— 不靠「真值即开」，免得一次误会性的 `"false"`
       * 把网关对着整个网段打开。
       */
      const body = await readJsonBody(req)
      if (typeof body?.allowLan !== 'boolean') {
        sendJson(res, 400, { error: 'allowLan must be true or false' })
        return
      }
      const saved = await savePluginConfig(ctx, env, { allowLan: body.allowLan }, 'allowLan')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }
      sendJson(res, 200, {
        ok: true,
        allowLan: body.allowLan,
        via: saved.via,
        note: body.allowLan
          ? 'the gateway rebinds to all interfaces; other devices still need an API key, and the settings routes stay loopback-only'
          : 'the gateway rebinds to 127.0.0.1; other devices can no longer reach it',
      })
      return
    }
    if (method === 'POST' && path === '/config/port') {
      /*
       * 改监听端口。
       *
       * 端口是**固定**的：占用时不自动换（换了 base URL 又得改下游配置），
       * 所以这里只接受用户明确给的值，并在保存前把「新端口可能也被占用」这件事
       * 说清楚——真正的占用检测只能等重启后 listen 才知道。
       */
      const body = await readJsonBody(req)
      const raw = body?.port
      const requested = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw
      if (!isValidPort(requested)) {
        sendJson(res, 400, {
          error: `端口必须是 1–65535 之间的整数，收到 ${JSON.stringify(raw)}`,
        })
        return
      }

      const saved = await savePluginConfig(ctx, env, { port: requested }, 'port')
      if (saved.ok !== true) {
        sendJson(res, saved.status, saved.error)
        return
      }
      sendJson(res, 200, {
        ok: true,
        requested,
        via: saved.via,
        note: `the plugin reloads and listens on ${requested}; if that port is taken, the settings page will say so and you pick another`,
      })
      return
    }
    if (method === 'POST' && path === '/config/reset') {
      const config = readConfig()
      if (config.keys.length === 0) {
        const entry = makeKey({ label: 'default' })
        /* 首次建 key 时把所有可见模型都勾上，用户拿到的 key 立刻能用。 */
        entry.selections = normalizeSelections(await catalogForSettings(env))
        config.keys.push(entry)
        writeConfig(config)
      }
      sendJson(res, 200, { keys: publicKeys(config, env) })
      return
    }
    sendJson(res, 404, { error: `no such admin route: ${method} ${path}` })
  } catch (error) {
    const failure = failureOf(error)
    sendJson(res, failure.status, { error: failure.message, code: failure.code })
  }
}

/**
 * 设置页需要的一次性快照：可选模型全表、账号（含可用性）、key 表、协议地址。
 *
 * **可用性是活的**：每次读 `/state` 都重新读上游插件的池状态，所以账号被限流后
 * 刷新设置页就能看到它变灰、并且不再出现在可勾选列表里。用户要的是「跟上游保持
 * 同步」，而不是一份启动时拍下来的快照。
 */
async function adminState(ctx, env) {
  const config = readConfig()
  const origin = originOf(ctx, env)
  const accounts = publicAccounts(env)
  const regions = env.config.enableGlobal === false ? ['cn'] : ['cn', 'global']
  const health = allPoolHealth(regions)

  /* 只把「上游判定现在可用」的账号算进候选；不可用的单独列出供说明。 */
  const usable = accounts.filter((account) => health.get(account.id)?.available !== false)
  const unavailable = accounts
    .filter((account) => health.get(account.id)?.available === false)
    .map((account) => {
      const state = health.get(account.id)
      return {
        id: account.id,
        name: account.name,
        region: account.region,
        outcome: state?.outcome ?? 'unknown',
        reason: state?.reason ?? '',
        ...(state?.retryAtMs === undefined ? {} : { retryAtMs: state.retryAtMs }),
      }
    })

  /* 勾选界面的候选：全量目录 × 每个**可用**账号。 */
  const available = await catalogForSettings(env, accounts, usable)

  /*
   * 局域网访问时要额外给出「别的设备该填什么」。
   *
   * 只有真在监听所有网卡时才去探测地址 —— 没开这个功能就不该多做一次网络
   * 探测，也不用给用户一堆无关的 IP。
   */
  const allowLan = env.config.allowLan === true
  const lan = allowLan
    ? {
      enabled: true,
      addresses: await lanAddresses(),
    }
    : { enabled: false, addresses: [] }

  return {
    origin,
    /*
     * 运行模式。界面按它整块切换：两种角色的配置项完全不重叠。
     */
    mode: env.config.mode === 'client' ? 'client' : 'upstream',
    modeChoices: [
      {
        id: 'upstream',
        label: '从上游插件获取（本机分享出去）',
        detail: '读本机的 dsh-connect-workbuddy，按 API key 对外提供 HTTP API。',
      },
      {
        id: 'client',
        label: '接入其他设备分享的模型',
        detail: '连另一台电脑上的本插件，用它的模型；不对外分享任何东西。',
      },
    ],
    /* client 模式：已接入的网关。上游模式下为空数组。 */
    peers: env.config.mode === 'client' ? readPeers().map(publicPeer) : [],
    /*
     * 正在等待批准的那一次配对（client 模式）。
     *
     * **必须带 `nonce`**：设置页靠它判断「有没有正在等」并据此启动自动领取的
     * 轮询。之前只给了 baseUrl 和 expiresAt，前端的 `pendingPairing.nonce` 永远
     * 是 undefined，轮询压根不会启动 —— 表现为「对方批准了，这边毫无反应」。
     */
    pendingPairing: env.pendingPairing === undefined
      ? undefined
      : {
        nonce: env.pendingPairing.nonce,
        baseUrl: env.pendingPairing.baseUrl,
        expiresAt: env.pendingPairing.expiresAt,
      },
    /*
     * 根地址是**网关自己的监听端口**，不是宿主的。端口固定，下游应用配置一次
     * 就不用再改。
     */
    baseUrl: origin,
    endpoints: describeEndpoints(origin).endpoints,
    /*
     * 监听状态。
     *
     * `listening: false` + `error` 是「端口被占用」的正常表现——插件不自动换端口
     * （换了 base URL 又变），而是把原因和该怎么办交给用户。
     */
    listener: {
      port: env.config.port,
      host: env.listener?.host ?? hostFor(allowLan),
      listening: env.listener?.listening === true,
      ...(env.listener?.error === undefined ? {} : { error: env.listener.error }),
    },
    /*
     * 已经分享出去的凭据（每把带 `sharedWith` 的 key 一条）。
     *
     * 用户要能看到「我把模型分享给了谁」，并且能撤销。撤销连带删除那把 key。
     */
    shares: readConfig().keys
      .filter((entry) => entry.sharedWith !== undefined)
      .map((entry) => ({
        keyId: entry.id,
        label: entry.label,
        enabled: entry.enabled !== false,
        deviceName: entry.sharedWith.deviceName,
        address: entry.sharedWith.address,
        sharedAt: entry.sharedWith.sharedAt,
        models: buildCatalog(entry.selections ?? [], publicAccounts(env)).map((model) => model.name),
      })),
    /*
     * 局域网发现与配对。
     *
     * **只在 upstream 模式下有意义** —— client 模式不对外分享，也就不接受任何
     * 配对请求，`available` 直接为 false，界面据此整块隐藏。
     */
    pairing: {
      available: env.config.mode !== 'client' && env.config.allowLan === true,
      upstreamMode: env.config.mode !== 'client',
      discoveryListening: env.discovery?.listening === true,
      discoveryPort: env.config.discoveryPort ?? 8791,
      ...(env.discovery?.error === undefined ? {} : { discoveryError: env.discovery.error }),
      shareName: env.config.shareName ?? '',
      pending: env.pairing?.list() ?? [],
    },
    /*
     * 浏览器来源校验策略。
     *
     * 网关只认 API key，没有 DSH 的「会话 + 同源」检查，所以对带 Origin 头的请求
     * 额外判来源。三档由用户选：不同人对「另一台设备上的网页算不算自己人」的答案
     * 不一样。
     */
    origin: {
      policy: env.config.originPolicy ?? 'loopback',
      choices: [
        {
          id: 'loopback',
          label: '只放行本机页面',
          detail: '其他设备即使拿到 key，网页也调不了，只能用 curl / SDK。',
        },
        {
          id: 'self',
          label: '本机 + 指向本机地址的页面',
          detail: '这台机器上任意端口的网页都能用，其他设备仍被拦。',
        },
        {
          id: 'lan',
          label: '本机 + 任意局域网页面',
          detail: '同网段页面都放行，最方便也最宽松：公共 WiFi 里别人的机器也能调。',
        },
      ],
    },
    /*
     * 局域网分享信息。
     *
     * `addresses` 已按「用户大概想要哪个」排序，第一项拿来做示例地址。
     * 开了但一个地址都探测不到时（没连网络），界面要提示用户自己填。
     */
    lan: {
      ...lan,
      /* 别的设备该用的完整地址；没开或没地址时为 null。 */
      endpoints: lan.addresses.length === 0
        ? []
        : describeEndpoints(`http://${lan.addresses[0]}:${env.config.port}`).endpoints,
    },
    paths: configPathOf(env),
    providers: env.providers().map((provider) => ({
      id: provider,
      region: regionOfProvider(provider) ?? null,
      label: regionOfProvider(provider) === 'global' ? 'WorkBuddy 国际版' : 'WorkBuddy 国内版',
    })),
    accounts: accounts.map((account) => {
      const state = health.get(account.id)
      return {
        region: account.region,
        id: account.id,
        name: account.name === '' ? account.id.slice(0, 8) : account.name,
        enterprise: account.enterprise,
        safeSuffix: account.safeSuffix,
        available: state?.available !== false,
        ...(state?.outcome === undefined ? {} : { outcome: state.outcome }),
        ...(state?.reason === undefined ? {} : { reason: state.reason }),
        ...(state?.retryAtMs === undefined ? {} : { retryAtMs: state.retryAtMs }),
      }
    }),
    unavailableAccounts: unavailable,
    available,
    keys: publicKeys(config, env),
    health: {
      stateFileMtime: poolStateMtime(regions),
      usableAccounts: usable.length,
      unavailableAccounts: unavailable.length,
    },
    defaults: {
      dsh: describeSelection(defaultSelectionOf(ctx)),
      session: describeSelection(sessionSelectionOf(ctx)),
    },
  }
}

/**
 * key 表对外投影：secret 默认打码，只有 reveal / rotate 才回明文。
 *
 * 同时给出 `catalog`：这把 key 实际会暴露给客户端的模型名（含重名后缀）。
 * 设置页据此显示「用户会看到哪些名字」，用户不必自己推算后缀规则。
 */
function publicKeys(config, env) {
  const accounts = env === undefined ? [] : publicAccounts(env)
  return config.keys.map((entry) => ({
    id: entry.id,
    label: entry.label,
    masked: maskSecret(entry.secret),
    enabled: entry.enabled,
    createdAt: entry.createdAt,
    selections: entry.selections,
    catalog: buildCatalog(entry.selections ?? [], accounts).map((model) => ({
      name: model.name,
      modelId: model.modelId,
      displayName: model.displayName,
      region: model.region ?? null,
      accountId: model.accountId,
      reasoningEfforts: model.reasoningEfforts,
    })),
  }))
}

/**
 * 把请求路径归一到「协议路由」那一层。
 *
 * 两个入口的路径不同（根 `/v1/chat/completions` 与旧前缀
 * `/workbuddy-gateway/v1/chat/completions`），归一到同一套路由表之后，下面的
 * 分发逻辑只写一份。
 *
 * @param pathname 原始 pathname
 */
function normalizeApiPath(pathname) {
  let path = pathname
  /* 旧前缀先剥掉。 */
  if (path === PREFIX) path = '/'
  else if (path.startsWith(`${PREFIX}/`)) path = path.slice(PREFIX.length)
  if (path === '') path = '/'
  if (!path.startsWith('/')) path = `/${path}`
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/** 对外路径去前缀（管理接口用）。 */
function normalizePath(pathname, prefix) {
  let path = pathname
  if (path.startsWith(prefix)) path = path.slice(prefix.length)
  if (path === '') path = '/'
  if (!path.startsWith('/')) path = `/${path}`
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/* ── 鉴权 ─────────────────────────────────────────────────────────────── */

/**
 * 按请求头找对应的 key。
 *
 * 关闭鉴权的写法是「表里放一把 `enabled:false` 的全通 key」——不，这里不提供
 * 关鉴权：网关监听的是 DSH 的 loopback 端口，而 DSH 自己可以 `--trusted-host`
 * 暴露到局域网。少一个开关，少一个「忘了开」的洞。
 *
 * @returns key 条目，或 undefined（未授权 / 已停用）
 */
export function authenticate(headers, url) {
  const config = readConfig()
  if (config.keys.length === 0) return undefined
  const presented = [
    bearerOf(headers.authorization),
    headerValue(headers['x-api-key']),
    headerValue(headers['api-key']),
    headerValue(headers['x-goog-api-key']),
    url.searchParams.get('key'),
    url.searchParams.get('api_key'),
  ].filter((candidate) => typeof candidate === 'string' && candidate !== '')
  if (presented.length === 0) return undefined
  for (const candidate of presented) {
    const hit = config.keys.find((entry) => entry.enabled && entry.secret === candidate)
    if (hit !== undefined) return hit
  }
  return undefined
}

function bearerOf(header) {
  if (typeof header !== 'string') return undefined
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : undefined
}

function headerValue(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

/** 管理接口只接受 loopback（与 dsh-connect-workbuddy 的卡片路由同一条边界）。 */
function loopbackOnly(req) {
  const remote = req.socket?.remoteAddress ?? ''
  if (remote !== '' && !isLoopbackAddress(remote)) return false
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  if (host === '') return true
  const bare = host.replace(/:\d+$/u, '').replace(/^\[|\]$/gu, '')
  return bare === 'localhost' || isLoopbackAddress(bare)
}

function isLoopbackAddress(value) {
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1' || value.startsWith('127.')
}

/* ── 杂项 ─────────────────────────────────────────────────────────────── */

/** 某个 key 的模型清单（勾选 → 客户端看到的模型）。 */
/**
 * 刷新 `env.liveModels`（上游此刻提供的模型键集合）。
 *
 * 失败时**不动**上一次的值：一次上游不可达不等于「上游没有模型」，把它当成后者
 * 会让所有 key 的清单瞬间变空，比显示一份稍旧的清单糟得多。
 *
 * @param env 插件环境
 * @returns 刷新成功时返回 `true`
 */
async function refreshLiveModels(env) {
  try {
    const entries = await collectModels(env)
    const pool = entries.length > 0 ? entries : await directModelsByRegion(env)
    if (pool.length === 0) return false
    env.liveModels = liveModelKeys(pool)
    return true
  } catch {
    /* 保持上一次的值 */
    return false
  }
}

/**
 * 把各 key 上「上游已经没有」的勾选从配置里清掉。
 *
 * 光在投影时忽略不够：设置页读的是落盘配置，脏条目会一直显示在勾选界面里，
 * 用户以为它还生效。这里在确认目录已刷新之后才动手，并且只写回真正变了的情况
 * —— 否则每次读 state 都会重写一次文件。
 *
 * @param env 插件环境
 */
function pruneStoredSelections(env) {
  const live = env.liveModels
  if (live === undefined) return
  const config = readConfig()
  let changed = false
  for (const entry of config.keys) {
    const { kept, dropped } = pruneSelections(entry.selections ?? [], live)
    if (dropped.length === 0) continue
    entry.selections = kept
    changed = true
  }
  if (changed) writeConfig(config)
}

/**
 * 是否允许这个来源调用对外 API。
 *
 * ## 规则
 *
 * | 请求里的 Origin | 判定 |
 * |---|---|
 * | 没有这个头 | **放行** —— curl、SDK、CLI 客户端都不发它 |
 * | `null` | 放行（sandboxed iframe / file:// 会发 `null`，无从判断来源） |
 * | 本机回环页面 | 放行 |
 * | 其他 | 取决于 `originPolicy` 设置，见 {@link matchesOriginPolicy} |
 *
 * ## 为什么「没有 Origin 就放行」
 *
 * 这个检查只管得住浏览器。浏览器发跨站请求**必定**带 Origin，所以能拦下恶意
 * 网页；而命令行客户端从来不带这个头，拦它只会把正常用法挡在门外，还完全挡不住
 * 真正的攻击者（他也可以干脆不发）。
 *
 * 所以它是一个**纯粹的净收益**：不为难任何正常客户端，只封掉网页这一条路。
 *
 * ## 为什么允许 `null`
 *
 * `Origin: null` 出现在 sandboxed iframe、`file://` 页面和某些重定向之后。它
 * 不能告诉我们是哪个站点，但同样的理由反过来也成立：真正的跨站攻击者**不需要**
 * 用 `null`，他可以伪造一个正常来源。把 `null` 一并拒掉只会伤到本地工具页面，
 * 不增加任何防护。
 *
 * @param req Node 请求
 * @param env 插件环境
 */
function originAllowed(req, env) {
  const raw = headerValue(req.headers.origin)
  if (raw === undefined) return true
  const origin = raw.trim()
  if (origin === '') return true
  if (origin === 'null') return true

  /* 本机回环页面对任何策略都放行 —— 它就是这道检查原本要保护的那一侧。 */
  if (loopbackOriginHost(origin)) return true
  return matchesOriginPolicy(origin, env)
}

/** `http://127.0.0.1:1234` / `http://localhost:5233` / `https://[::1]:1` 这类来源。 */
function loopbackOriginHost(origin) {
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, '')
  if (host === 'localhost') return true
  return isLoopbackAddress(host)
}

/**
 * 非回环来源 -> 按用户的 `originPolicy` 判定。
 *
 * 三种策略，因为「另一台设备上的网页算不算自己人」没有唯一正确答案：
 *
 *   - `loopback`（默认，最严）  只放行本机页面。另一台设备即使拿到 key，网页也调
 *                              不了，只能用 curl / SDK。
 *   - `self`                    本机 + **指向本机地址**的页面（任意端口）。同一台
 *                              机器上的网页都能用，其他设备仍被拦。
 *   - `lan`                     本机 + 任意私有网段页面。同网段页面都放行，最方便
 *                              也最宽松：公共 WiFi 里别人的机器也能调。
 *
 * @param origin 请求的 Origin
 * @param env 插件环境
 */
function matchesOriginPolicy(origin, env) {
  const policy = env?.config?.originPolicy ?? 'loopback'
  if (policy === 'loopback') return false

  let host
  try {
    host = new URL(origin).hostname.replace(/^\[|\]$/gu, '')
  } catch {
    return false
  }

  if (policy === 'lan') {
    /* 只认私有网段：公网来源在任何策略下都不放行。 */
    return isPrivateHost(host)
  }

  /* `self`：必须指向**本机自己的某个地址**。 */
  return ownHosts(env).has(host.toLowerCase())
}

/**
 * 本机自己的地址集合（回环 + 各网卡地址）。
 *
 * 每次现算：换了网络（插网线、切 WiFi）之后 IP 会变，缓存住就会在用户最需要
 * 它的时候拒绝正确的来源。
 */
function ownHosts(env) {
  const hosts = new Set(['127.0.0.1', 'localhost', '::1', env?.listener?.host ?? ''])
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (typeof entry?.address === 'string') hosts.add(entry.address.toLowerCase())
      }
    }
  } catch {
    /* 枚举失败就只认回环 —— 保守方向是对的。 */
  }
  hosts.delete('')
  hosts.delete('0.0.0.0')
  return hosts
}

/** 私有网段（RFC1918 + CGNAT）。与 src/network.js 的判定保持一致。 */
function isPrivateHost(host) {
  const parts = host.split('.').map((piece) => Number(piece))
  if (parts.length !== 4 || parts.some((piece) => !Number.isInteger(piece))) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}

/**
 * 某把 key 对外提供的模型清单。
 *
 * `env.liveModels` 是上一次读到的上游目录（`region\0modelId` 集合）。有它时先把
 * 勾选收窄到「上游仍然提供」的那些——上游取消勾选/下架之后，本插件不该继续对外
 * 宣称提供那个模型。没有它（还没读过目录）时按原样投影，不能因为一次读失败就把
 * 用户的清单清空。
 */
/**
 * 规整用户手填的网关地址。
 *
 * 允许省略协议（`192.168.31.107:8790` → 补 `http://`），因为用户从设置页抄的是
 * 一串 `IP:端口`。拒绝其他协议与空值 —— 这个地址会被拼成请求发出去，不能是
 * `file://` 或别的什么。
 *
 * @param value 用户输入
 * @returns 规整后的地址，或 undefined
 */
function normalizeBaseUrl(value) {
  let raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return undefined
  /* 省略协议时补上（用户多半只填 IP:端口）。 */
  if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) raw = `http://${raw}`
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.hostname === '') return undefined
  /* 只保留 origin：路径对网关没有意义，带着反而会拼出错误的请求地址。 */
  return `${parsed.protocol}//${parsed.host}`
}

/**
 * 一条 peer 的对外投影。
 *
 * `secret` 打码，与 keys 的做法一致：设置页只需要知道「有凭据」，要明文得走
 * 单独的 reveal。区别在于 peers 的凭据**是别人给的**，泄露的后果是把别人授权给
 * 你的额度转手，所以更不能随手整表返回。
 */
function publicPeer(peer) {
  return {
    id: peer.id,
    label: peer.label,
    baseUrl: peer.baseUrl,
    masked: maskSecret(peer.secret),
    ...(peer.addedAt === undefined ? {} : { addedAt: peer.addedAt }),
    models: peer.models ?? [],
  }
}

/**
 * 测一个网关地址的 TCP 是否可达。
 *
 * 用 HTTP 请求而不是裸 TCP 连接：能顺带确认「端口通但上面不是网关」这种情况，
 * 那是另一个需要区别对待的失败。
 *
 * 任何 HTTP 响应（包括 401/404）都算「通」—— 能应答就说明网络是通的。
 *
 * @param baseUrl 已规整的网关地址
 * @param timeoutMs 超时
 */
async function probeTcp(baseUrl, timeoutMs = 2500) {
  try {
    await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
    return true
  } catch {
    /*
     * 走到这里说明连 HTTP 响应都没拿到：DNS 失败、ECONNREFUSED、超时。
     * 都属于「不通」—— 能应答的服务器至少会返回 401 或 404。
     */
    return false
  }
}

/**
 * 接收方断开时通知分享方。
 *
 * 用**那把 key 自己的 secret** 认证：它就是这台设备持有的凭据，撤销自己天经地义。
 * 不需要额外的身份机制。
 *
 * 尽力而为：超时短（3 秒）、失败不抛。对方可能已经关机、已经撤销，这些都不该
 * 阻止本地断开。
 *
 * @param peer 要断开的网关
 * @param logger 日志
 * @returns 是否通知成功
 */
async function notifyDisconnect(peer, logger) {
  try {
    const response = await fetch(`${peer.baseUrl}/peer/disconnect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${peer.secret}`,
      },
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) {
      logger?.info?.(`workbuddy-gateway: the gateway answered ${response.status} to the disconnect notice`)
      return false
    }
    return true
  } catch (error) {
    logger?.info?.(`workbuddy-gateway: could not tell the gateway we disconnected: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/**
 * 「接入的模型为什么没出现在会话里」的逐条判断。
 *
 * 三种情况各有明确原因，混在一起只会让人猜：
 *   1. 不在 client 模式 → 根本没注册 provider
 *   2. 注册了但一个 peer 都没有 → 还没接入
 *   3. 有 peer 但模型数为 0 → 接入时的模型清单是空的，刷新一下
 *
 * @param input `{ mode, registered, peers, models }`
 */
function buildLanHints({ mode, registered, peers, models }) {
  const hints = []
  if (mode !== 'client') {
    hints.push('当前是「从上游插件获取」模式；切到「接入其他设备」后本机才会注册局域网 provider')
    return hints
  }
  if (!registered) {
    hints.push('provider 没有注册成功，检查日志里有没有 "could not register the LAN provider"')
    return hints
  }
  if (peers.length === 0) {
    hints.push('还没有接入任何网关；在下方「接入其他设备的网关」里申请一次')
    return hints
  }
  if (models.length === 0) {
    hints.push('已接入网关但它的模型清单是空的；点该网关的「刷新模型」')
  }
  return hints
}

/**
 * 给一条接入记录起名，从**接收方视角**描述「我接到了哪台设备」。
 *
 * 为什么不直接用发送方给的 `grant.label`：那是发送方的命名（「共享给 xxx」），
 * 在接收方的列表里语义是反的 —— 用户看到「共享给 RoozenMacBook」会以为自己是
 * 分享方，而他其实是被分享的那一方。
 *
 * @param targetName 对方在广播里报的名字（可能为空）
 * @param baseUrl 对方的地址
 */
function describePeerTarget(targetName, baseUrl) {
  const name = typeof targetName === 'string' ? targetName.trim() : ''
  const host = String(baseUrl ?? '').replace(/^https?:\/\//u, '').replace(/\/+$/u, '')
  if (name !== '' && host !== '') return `接入自 ${name} (${host})`.slice(0, 80)
  if (host !== '') return `接入自 ${host}`.slice(0, 80)
  return '局域网接入'
}

/**
 * 分享生成的 key 用来自动命名。
 *
 * 目标是**在设置页里一眼能分出来**，所以优先用设备名，其次地址。两者都没有时
 * 才退成 `LAN share` —— 那种情况说明对方既没报名字、我们也没拿到地址，极少见。
 *
 * @param deviceName 对方自报的名字
 * @param address 服务端看到的对端地址
 */
function defaultShareLabel(deviceName, address) {
  const name = typeof deviceName === 'string' ? deviceName.trim() : ''
  const host = typeof address === 'string' ? address.trim() : ''
  if (name !== '' && host !== '') return `共享给 ${name} (${host})`.slice(0, 80)
  if (name !== '') return `共享给 ${name}`.slice(0, 80)
  if (host !== '') return `共享给 ${host}`.slice(0, 80)
  return 'LAN share'
}

/**
 * 对端地址（去掉 IPv6 映射前缀）。
 *
 * `::ffff:192.168.31.5` 这种是 IPv4 映射到 IPv6 的形式，剥掉前缀用户才认得。
 *
 * @param req Node 请求
 */
function peerAddressOf(req) {
  const raw = req?.socket?.remoteAddress
  if (typeof raw !== 'string') return ''
  return raw.replace(/^::ffff:/u, '').trim()
}

/**
 * 本机在配对申请里自报的名字。
 *
 * 对方在批准界面看到的就是它。取不到主机名时给一个中性值，不要因为这个失败。
 */
function defaultDeviceName() {
  try {
    return hostname().slice(0, 64)
  } catch {
    return 'dsh device'
  }
}

/**
 * 配对：接收方在没有 key 的情况下申请、领取。
 *
 * 只登记与领取，**不发凭据** —— 发不发、发什么，由用户在本机设置页决定
 * （见 `adminApprovePairing`）。
 *
 * @param req Node 请求
 * @param res Node 响应
 * @param url 解析后的 URL
 * @param path 归一化路径
 * @param env 插件环境
 */
async function handlePairing(req, res, url, path, env) {
  /*
   * 没开局域网访问时，这个接口整体不存在。
   *
   * 返回 404 而不是 403：403 等于告诉对方「这里有配对接口，只是没开」，
   * 那本身就是一条不该泄露的信息。
   */
  if (env.config.allowLan !== true) {
    sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error', code: 'not_found' } })
    return
  }

  const registry = env.pairing
  if (registry === undefined) {
    sendJson(res, 503, { error: { message: 'pairing is not available on this gateway', type: 'api_error', code: 'pairing_unavailable' } })
    return
  }

  const method = req.method ?? 'GET'

  if (path === '/pair/request') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: { message: 'use POST', type: 'invalid_request_error', code: 'method_not_allowed' } })
      return
    }
    const body = await readJsonBody(req)
    /*
     * 来源地址由**服务端从 socket 取**，不接受客户端自报 —— 自报的值想填什么都行，
     * 而 IP 是唯一能对上「网络里哪一台」的标识。
     */
    const created = registry.request({
      deviceName: body?.deviceName,
      address: peerAddressOf(req),
    })
    if (created.error !== undefined) {
      sendJson(res, 400, { error: { message: created.error, type: 'invalid_request_error', code: 'pairing_rejected' } })
      return
    }
    sendJson(res, 200, {
      nonce: created.nonce,
      expiresAt: created.expiresAt,
      ttlMs: PAIR_TTL_MS,
      note: 'approve this on the machine running the gateway; then claim with this nonce',
    })
    return
  }

  if (method !== 'GET') {
    sendJson(res, 405, { error: { message: 'use GET', type: 'invalid_request_error', code: 'method_not_allowed' } })
    return
  }
  const nonce = url.searchParams.get('nonce') ?? ''
  const claimed = registry.claim(nonce)
  if (claimed.error !== undefined) {
    sendJson(res, 404, { error: { message: claimed.error, type: 'invalid_request_error', code: 'pairing_unknown' } })
    return
  }
  if (claimed.status === 'pending') {
    /* 还没批。接收方据此继续等，而不是当成失败。 */
    sendJson(res, 202, { status: 'pending', note: 'waiting for approval on the gateway machine' })
    return
  }
  sendJson(res, 200, { status: 'approved', ...claimed.grant })
}

function keyCatalog(keyEntry, env) {
  const selections = keyEntry.selections ?? []
  const live = env.liveModels
  const usable = live === undefined ? selections : pruneSelections(selections, live).kept
  return buildCatalog(usable, publicAccounts(env))
}

/** 本机账号表（不含 token），供清单解析与设置页共用。 */
function publicAccounts(env) {
  const regions = env.config.enableGlobal === false ? ['cn'] : ['cn', 'global']
  return allAccounts(regions).map((account) => ({
    region: account.region,
    id: account.id,
    name: account.name,
    enterprise: account.enterprise,
    safeSuffix: safeSuffixOf(account.name) ?? null,
    ...(account.expiresAtMs === undefined ? {} : { expiresAtMs: account.expiresAtMs }),
  }))
}

async function catalogEntries(env) {
  const host = await collectModels(env)
  const entries = host.length > 0 ? host : await directModelsByRegion(env)
  if (env.config.enableGlobal !== false) return entries
  return entries.filter((entry) => entry.region !== 'global')
}

/**
 * 网关自己的地址。
 *
 * **不再是宿主的 origin**：对外 API 现在监听独立端口（见 src/listener.js），
 * base URL 就固定在这个端口上，不随 DSH 的端口漂移。
 *
 * 端口一旦定下就不再变，即使监听失败也照常显示配置里的那个数——用户要看到的是
 * "我配的是 8790"，配合旁边那条占用提示自己去改，而不是一个 0。
 */
export function originOf(ctx, env) {
  const port = env?.config?.port
  if (isValidPort(port)) return `http://127.0.0.1:${port}`
  /* 兜底：没拿到配置时退回宿主 origin（正常流程走不到这里）。 */
  try {
    return ctx.webServer.getOrigin()
  } catch {
    return 'http://127.0.0.1:0'
  }
}

/** 不带协议后缀的基址，保留给需要「一条根地址」的场景。 */
export function baseUrlOf(ctx, env) {
  return originOf(ctx, env)
}

/**
 * 设置页展示用的路径信息。
 *
 * 同时给出三样东西，因为用户问的是不同的问题：
 *   - `configPath`：实际读写的那个文件（最长的那串）
 *   - `dataDir`：它所在的目录（可自定义的那一项）
 *   - `dataDirIsDefault`：这个目录是不是「跟随默认」——是的话界面显示默认名，
 *     而不是把一长串绝对路径当成用户输入回填到输入框里
 */
function configPathOf(env) {
  return {
    configPath: configPath(),
    dataDir: activeDataDirPath(),
    dataDirIsDefault: isDefaultDataDir(env?.config?.dataDir),
    defaultDataDirName: DEFAULT_DATA_DIR_NAME,
  }
}

/**
 * 定位本插件在 settings 服务里的命名空间。
 *
 * 候选顺序：env 里读到的条目 id → 该 id 加 `include:` 前缀 → 按包名在
 * describe() 里反查。**每个候选都要在 describe() 的输出里真实存在才采用** ——
 * `settings.update` 对不存在的 ns 会抛错，而写错条目比报错更糟。
 *
 * @returns 可用的 ns，或 undefined
 */
function resolveSettingsNs(settings, env, packageName) {
  let descriptors
  try {
    descriptors = settings.describe?.() ?? []
  } catch {
    return undefined
  }
  const known = new Set(
    (Array.isArray(descriptors) ? descriptors : [])
      .map((descriptor) => descriptor?.ns)
      .filter((ns) => typeof ns === 'string'),
  )
  if (known.size === 0) return undefined

  const candidates = []
  if (typeof env?.entryId === 'string' && env.entryId !== '') {
    candidates.push(env.entryId)
    candidates.push(`include:${env.entryId}`)
  }
  /* 按包名/条目名反查：`include:dsh-connect-workbuddy-gateway` 这类。 */
  for (const ns of known) {
    if (ns === packageName || ns.includes(packageName)) candidates.push(ns)
  }
  /* 最后按本插件条目 id 的常见拼法兜底。 */
  for (const ns of known) {
    if (/workbuddy-gateway/u.test(ns)) candidates.push(ns)
  }

  for (const candidate of candidates) {
    if (known.has(candidate)) return candidate
  }
  return undefined
}

/** 本插件的包名，用于在 settings 目录里认出自己那一行。 */
const PACKAGE_NAME = 'dsh-connect-workbuddy-gateway'

/**
 * 把一项配置写进本插件的 profile 条目。
 *
 * 两条路，顺序有讲究：
 *
 *   1. `configEditor.edit(entry, ...)` —— 本插件最该用的那条。它认得这一行，
 *      保留 patch 里其它内容与注释，并且会重启插件让改动生效。
 *   2. `settings.update(ns, ...)` —— 只在插件注册了设置页时可用。本插件
 *      **没有**注册（`describe()` 里找不到它），所以这条基本走不通，保留是为了
 *      将来加了设置页时自动能用上。
 *
 * 都不行就如实报错，让用户去改 patch —— 绝不自己去重写 cordis.patch.yml，
 * 那个文件属于用户，里面有别人的行和注释。
 *
 * @param ctx Cordis 上下文
 * @param env 插件环境
 * @param patch 要合并进配置的字段（例如 `{ port: 8790 }`）
 * @param field 字段名，只用于错误信息
 * @returns `{ ok: true, via }` 或 `{ ok: false, status, error }`
 */
async function savePluginConfig(ctx, env, patch, field) {
  const ownEntry = ctx.fiber?.entry
  const editor = ctx.get('configEditor')
  if (ownEntry !== undefined && editor?.edit !== undefined) {
    try {
      await editor.edit(ownEntry, (current) => ({ ...current, ...patch }))
      return { ok: true, via: 'configEditor' }
    } catch (error) {
      return {
        ok: false,
        status: 500,
        error: {
          error: `could not save ${field}: ${error instanceof Error ? error.message : String(error)}`,
          via: 'configEditor',
        },
      }
    }
  }

  const configService = ctx.get('settings')
  if (configService === undefined) {
    return {
      ok: false,
      status: 503,
      error: { error: `this profile cannot save plugin configuration; set ${field} in the profile patch instead` },
    }
  }
  const ns = resolveSettingsNs(configService, env, PACKAGE_NAME)
  if (ns === undefined) {
    return {
      ok: false,
      status: 503,
      error: {
        error: `this plugin is not registered as a configurable entry in this profile; set ${field} in the profile patch by hand`,
        entryId: env.entryId ?? null,
      },
    }
  }
  try {
    await configService.update(ns, patch)
    return { ok: true, via: 'settings' }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      error: { error: `could not save ${field}: ${error instanceof Error ? error.message : String(error)}`, via: 'settings' },
    }
  }
}

/** 跨平台的「这是个可用路径」判断（不含盘符以外的怪字符）。 */
function isResolvablePath(value) {
  if (value === '') return false
  /* Windows 不允许这些字符出现在路径里；POSIX 只禁 NUL。 */
  if (/[\u0000<>"|?*]/u.test(value)) return false
  return true
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

/* ── 供 adminState 用的两个「当前默认」快照 ───────────────────────────── */

function defaultSelectionOf(ctx) {
  return ctx.get('agentDefaultModel')?.currentSelection?.()
}

function sessionSelectionOf(ctx) {
  const agents = ctx.get('agents')
  const live = agents?.list?.() ?? []
  for (let index = live.length - 1; index >= 0; index -= 1) {
    const header = live[index]?.session?.requestHeader?.()
    if (header?.config?.provider !== undefined) return header.config
  }
  return undefined
}

function describeSelection(selection) {
  if (selection === undefined || selection === null) return null
  return { provider: selection.provider, model: selection.model }
}

/**
 * 测试用入口：直接问「这个来源在某档策略下是否放行」。
 *
 * 不经过 HTTP，所以测试不必为每一档策略改全局配置再重启插件。生产代码不走它。
 *
 * @param origin 页面来源
 * @param env 只需 `config.originPolicy`
 */
export function originPolicyForTest(origin, env) {
  if (loopbackOriginHost(origin)) return true
  return matchesOriginPolicy(origin, env)
}

/**
 * 测试用入口：手填地址的规整。生产代码不走它。
 * @param value 用户输入
 */
export function normalizeBaseUrlForTest(value) {
  return normalizeBaseUrl(value)
}

/**
 * 测试用入口：分享 key 的自动命名。生产代码不走它。
 * @param deviceName 对方名字
 * @param address 对方地址
 */
export function defaultShareLabelForTest(deviceName, address) {
  return defaultShareLabel(deviceName, address)
}

/**
 * 测试用入口：接入记录的命名。生产代码不走它。
 * @param targetName 对方名字
 * @param baseUrl 对方地址
 */
export function describePeerTargetForTest(targetName, baseUrl) {
  return describePeerTarget(targetName, baseUrl)
}

export { PREFIX, ADMIN_PREFIX, normalizeConfig }
