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
import { startListener, describeListenError, isValidPort, hostFor, HOST_ALL } from './listener.js'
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
 * 某把 key 对外提供的模型清单。
 *
 * `env.liveModels` 是上一次读到的上游目录（`region\0modelId` 集合）。有它时先把
 * 勾选收窄到「上游仍然提供」的那些——上游取消勾选/下架之后，本插件不该继续对外
 * 宣称提供那个模型。没有它（还没读过目录）时按原样投影，不能因为一次读失败就把
 * 用户的清单清空。
 */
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

export { PREFIX, ADMIN_PREFIX, normalizeConfig }
