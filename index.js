/**
 * WorkBuddy Gateway —— 把 dsh-connect-workbuddy 提供的模型开放成本机可调用的
 * HTTP API。
 *
 * 四种协议共用一个 base_url：
 *
 *   OpenAI Chat Completions   POST {base}/v1/chat/completions
 *   OpenAI Responses          POST {base}/v1/responses
 *   Anthropic Messages        POST {base}/v1/messages
 *   Gemini generateContent    POST {base}/v1beta/models/{model}:generateContent
 *
 * **每把 key 勾选自己要对外提供的模型。** 用户直接勾哪些 (账号, 模型) 组合，
 * `/v1/models` 就返回哪些；客户端选哪个模型由它自己决定，插件只负责照单发货。
 * 见 src/catalog.js 与 src/resolve.js。
 * （跟随 DSH 默认 / 跟随活跃会话 / 固定模型 / 固定账号 / 目录第一个），在
 * 设置 → WorkBuddy Gateway 里管理。请求体不写 `model` 时就用这把 key 的策略。
 */

import { registerRoutes, baseUrlOf } from './src/routes.js'
import { isValidPort } from './src/listener.js'
import { workbuddyProviders } from './src/backend.js'
import { closeDirect } from './src/direct.js'
import { readConfig, writeConfig, makeKey, normalizeSelections, configPath, useDataDir } from './src/config.js'
import { catalogForSettings } from './src/models.js'
import { LAN_PROVIDER, createLanAdapter } from './src/lan-adapter.js'
import { readPeers } from './src/peers.js'

export const name = 'workbuddy-gateway'

/** 必须先有 webServer 才能挂路由；llm 由 workbuddy 插件提供，按需读取。 */
export const inject = ['webServer']

const DEFAULTS = {
  /**
   * 运行模式。两种角色的配置项**完全不重叠**，所以选了一种就把另一种整体隐藏。
   *
   *   - `upstream`（默认）从本机的 dsh-connect-workbuddy 取模型，按 key 对外提供
   *     HTTP API。这是「发送方」，全功能：端口、局域网、配对批准、来源校验。
   *   - `client`        接入另一台设备分享出来的网关，把它当成模型来源。这是
   *     「接收方」，只保留：找网关、申请配对、查看已接入的网关。**不提供**任何
   *     对外分享功能 —— 一个接收方再往外分享既没有意义，也会把别人的额度转手。
   */
  mode: 'upstream',
  /**
   * 网关监听端口。
   *
   * **固定值，不跟随 DSH 的端口。** base URL 要填进别的应用（Codex、Claude Code、
   * Cline……）的配置里，端口一变用户就得挨个改。所以插件自己 listen 一个端口，
   * 与宿主解耦。
   *
   * 占用时**不会自动换**：自动换会让 base URL 又变了，正是要避免的事。改为在
   * 设置页显示"端口被占用"，让用户自己改一个。
   */
  port: 8790,
  /**
   * 是否允许局域网其他设备访问。
   *
   * **默认关闭。** 打开后网关从 `127.0.0.1` 改绑 `0.0.0.0`，同一网段的设备就能
   * 用本机 IP 调这套 API。默认关着是因为「监听到局域网」是一个安全边界的扩大，
   * 应该由用户显式选择，而不是装好就对着整个网段开门。
   *
   * 注意打开后仍然**只认 API key**：管理接口（设置页那些）另有 loopback 闸门，
   * 局域网设备改不了配置、看不到 key 明文。
   */
  allowLan: false,
  /**
   * 浏览器来源（Origin）校验策略。
   *
   * 网关只认 API key，没有 DSH 的「会话 + 同源」检查。所以对**带了 Origin 头**的
   * 请求（也就是浏览器发起的）要额外判一下来源。命令行客户端不发这个头，一律放行。
   *
   *   - `loopback` 只放行本机页面（默认，最严）
   *   - `self`     本机 + 指向本机地址的页面（任意端口）
   *   - `lan`      本机 + 任意私有网段页面（最宽松）
   *
   * 默认取最严的那档：需要放宽时由用户在设置页显式选择，而不是装好就替他把门
   * 开到整个网段。
   */
  originPolicy: 'loopback',
  /**
   * 局域网发现端口（UDP）。
   *
   * 与 HTTP 端口分开：同一个端口号不能同时被 TCP 和 UDP 的不同用途绑，而且用户
   * 改 HTTP 端口时不该顺带把发现也弄坏。
   */
  discoveryPort: 8791,
  /**
   * 在局域网发现应答里显示的机器名。
   *
   * 留空时接收方只看到 IP。填一个短名字（例如「书房的电脑」）能帮用户在列表里
   * 认出该连哪一台。
   */
  shareName: '',
  /**
   * 配置目录。
   *
   * 空字符串表示「用默认」——`$DSH_HOME/dsh-connect-workbuddy-gateway/`，目录名与
   * 包名一致，用户找得到。相对路径相对 `$DSH_HOME`，绝对路径原样使用。
   *
   * `keys.json` 落在这个目录里。改它会换一个数据文件——**旧目录里的 key 不会跟
   * 过来**，所以设置页在保存后会把这件事说清楚。
   */
  dataDir: '',
  /** 关闭国际版区域（只服务国内区）。 */
  enableGlobal: true,
  /**
   * 模型目录里是否把「接受图片」标为支持。
   *
   * 客户端会把这个标记填进它自己的表单。WorkBuddy 上游的图片能力按模型区分，
   * 但目录接口不逐个声明，所以这里给一个总开关：默认 `true`（多数模型确实能
   * 看图），遇到纯文本模型时用户可以在客户端里自己取消勾选。
   */
  images: true,
}

/**
 * 插件入口。
 * @param ctx Cordis 上下文
 * @param config 行配置
 */
export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }

  /*
   * 端口必须是合法整数。用户把 patch 手改成字符串或越界值时**钳回默认**，
   * 而不是带着一个不能 listen 的值继续跑——后者只会得到一个莫名其妙的
   * `ERR_SOCKET_BAD_PORT`，看不出是自己写错了配置。
   */
  if (!isValidPort(settings.port)) {
    ctx.logger.warn(`workbuddy-gateway: port ${String(settings.port)} is not a valid TCP port, falling back to ${String(DEFAULTS.port)}`)
    settings.port = DEFAULTS.port
  }

  /*
   * **第一件事：定下数据目录。** 后面所有 readConfig / writeConfig 都用它。
   * 必须在建默认 key 之前，否则会先往默认目录写一份、再切到用户指定的目录，
   * 用户看到的就是「设了目录但里面是空的」。
   */
  const dataDir = useDataDir(settings.dataDir)
  settings.resolvedDataDir = dataDir

  /*
   * 首次启动建一把默认 key，并**把所有可见模型都勾上** —— 用户拿到的 key 立刻
   * 能用，不必先去勾选。只在 key 表为空时做，所以手动删光 key 之后重启会重新给
   * 一把，那正是「我不小心删没了」的恢复路径。
   *
   * 勾选清单要等 provider 注册完才能读，所以放到异步里，失败只记一条日志。
   */
  try {
    const stored = readConfig()
    if (stored.keys.length === 0) {
      writeConfig({ ...stored, keys: [makeKey({ label: 'default' })] })
      ctx.logger.info(`workbuddy-gateway: created the first API key in ${configPath()}`)
    }
  } catch (error) {
    ctx.logger.warn(`workbuddy-gateway: could not prepare the key file: ${error instanceof Error ? error.message : String(error)}`)
  }

  const env = {
    ctx,
    config: settings,
    logger: ctx.logger,
    /*
     * 本插件在 profile 里的 Loader 条目 id。
     *
     * 设置页要保存 `dataDir` 时，`settings.update(ns, ...)` 用的就是这个 id ——
     * 宿主按**精确匹配**查表（`include:workbuddy-gateway` 这种，不是包名）。
     * 取不到时留空，让保存路径老实报错，而不是写到别的条目上。
     */
    entryId: ctx.fiber?.entry?.options?.id ?? '',
    /*
     * provider 路由每次请求现读：用户可能在设置里关掉一个区域，或让
     * dsh-connect-workbuddy 重新注册（HMR）。采样一次会把「刚启用」的区域
     * 一直当不存在。
     */
    providers: () => workbuddyProviders(ctx, []),
    /* 路由层在读到空清单时调它，见 {@link ensureSeeded}。 */
    ensureSeeded: () => ensureSeeded(env),
  }

  /*
   * 首次启动建一把默认 key。**勾选清单不在这里补** —— 建 key 时 provider 往往
   * 还没注册完，此处去读目录只能拿到空表。真正补选的时机是「第一次有人读它」：
   * `/state` 与 `/v1/models` 都会在拿到清单为空时调 {@link ensureSeeded}，那时
   * provider 一定已经就绪。
   */
  try {
    const stored = readConfig()
    if (stored.keys.length === 0) {
      writeConfig({ ...stored, keys: [makeKey({ label: 'default' })] })
      ctx.logger.info(`workbuddy-gateway: created the first API key in ${configPath()}`)
    }
  } catch (error) {
    ctx.logger.warn(`workbuddy-gateway: could not prepare the key file: ${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.effect(() => {
    const dispose = registerRoutes(ctx, env)
    ctx.logger.info(`workbuddy-gateway: serving ${baseUrlOf(ctx, env)}`)
    return () => {
      dispose()
      void closeDirect()
    }
  })

  /*
   * **client 模式：把已接入的网关注册成 DSH 的模型来源。**
   *
   * 这是「装上插件就能在会话里用那台机器的模型」的落点。只存 peers 是不够的 ——
   * 宿主要先认识那个 provider，模型选择器里才会出现它。
   *
   * `LlmAdapter` 从 `@deepseek-ai/dsh-llm` 取（上游插件同样从那里取符号，DSH 会把
   * 这些包注入插件的解析路径）。用**动态 import**：静态 import 一旦解析不到，
   * 整个插件都加载不起来；动态的只让「接入共享模型」这一项失败，并给出原因。
   */
  if (settings.mode === 'client') {
    ctx.effect(() => {
      const llm = ctx.get('llm')
      if (llm === undefined) {
        ctx.logger.warn('workbuddy-gateway: no llm service, so shared models cannot be offered')
        return () => {}
      }

      let disposed = false
      let handle

      /* 异步就位，所以注册结果只能在这里拿到；卸载前要等到它。 */
      void import('@deepseek-ai/dsh-llm').then((module) => {
        if (disposed) return
        const Adapter = module.LlmAdapter
        if (typeof Adapter !== 'function') {
          ctx.logger.warn('workbuddy-gateway: this DSH build does not export LlmAdapter, so shared models cannot be offered')
          return
        }
        handle = llm.registerAdapter([LAN_PROVIDER], createLanAdapter({
          getPeers: readPeers,
          logger: ctx.logger,
          Adapter,
        }))
        ctx.logger.info(`workbuddy-gateway: registered provider "${LAN_PROVIDER}" for shared models`)
      }).catch((error) => {
        /*
         * 重复注册（插件被热重载两次）只意味着这个 provider 已经有人服务；
         * 解析不到 `dsh-llm` 则说明宿主太旧。两种都不该把插件搞崩。
         */
        ctx.logger.warn(`workbuddy-gateway: could not register the LAN provider: ${error instanceof Error ? error.message : String(error)}`)
      })

      return () => {
        disposed = true
        try {
          handle?.()
        } catch {
          /* 已经卸载了 */
        }
      }
    })
  }
}

/**
 * 惰性补选：某把 key 的清单为空、而本机确实有可用模型时，把它填满。
 *
 * 只在「从未补过 且 清单为空」时动手，所以用户主动清空的意图不会被覆盖（他清空
 * 之后要么立刻再勾，要么就是想让这把 key 停用）。为了区分「刚建好还没勾」与
 * 「用户故意清空」，落盘时给补过的 key 打 `seeded` 标记。
 *
 * @returns 是否写入了配置
 */
export async function ensureSeeded(env) {
  const config = readConfig()
  const target = config.keys.find((entry) => entry.seeded !== true && (entry.selections ?? []).length === 0)
  if (target === undefined) return false
  if (env.providers().length === 0) return false
  let available
  try {
    available = await catalogForSettings(env)
  } catch {
    return false
  }
  if (available.length === 0) return false
  target.selections = normalizeSelections(available)
  target.seeded = true
  writeConfig(config)
  env.logger.info(`workbuddy-gateway: pre-selected ${String(target.selections.length)} models on key "${target.label || target.id}"`)
  return true
}

export { baseUrlOf }
