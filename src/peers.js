/**
 * 接收方（client 模式）：接入另一台设备分享出来的网关。
 *
 * ## 与发送方的区别
 *
 * `upstream` 模式下本插件是**生产者**：读本机 WorkBuddy，按 key 对外发 API。
 * `client` 模式下它是**消费者**：找到局域网里的网关，配对拿到 base URL + key，
 * 把那边的模型当成自己的模型来源。
 *
 * 两套配置项**完全不重叠**，所以界面按模式整块切换（见 client.js）。
 *
 * ## 为什么接收方不再对外分享
 *
 * 一个接收方把自己的「接入」再分享出去，等于把上游那台机器的额度二次转手，而且
 * 转手链条上没人能撤销中间那一跳。所以 client 模式下**不注册监听、不开发现
 * 应答器、不提供配对批准** —— 这些功能连同它们的配置项一起消失。
 *
 * ## 凭据存在哪
 *
 * 与发送方同一份 keys.json，但放在 `peers` 数组里，与 `keys` 并列。两者语义不同：
 *
 *   - `keys`  我对**别人**发出去的凭据（发送方用）
 *   - `peers` **别人**发给我的凭据（接收方用）
 *
 * 混在一起会让「撤销」变得含糊：撤销一把 key 是断掉别人的访问，删一条 peer 是
 * 断掉自己的访问。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { configPath } from './config.js'

/**
 * 读 peers 列表。
 *
 * 与 keys.json 同一个文件，但只取 `peers` 字段。读失败时返回空数组 —— 一条
 * 坏记录不该让整个设置页打不开。
 *
 * @returns `Array<PeerEntry>`
 */
export function readPeers() {
  const path = configPath()
  if (!existsSync(path)) return []
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return normalizePeers(parsed?.peers)
  } catch {
    return []
  }
}

/**
 * 写回 peers，**保留同一个文件里的其它字段**（keys 等）。
 *
 * @param peers 新的 peers 列表
 */
export function writePeers(peers) {
  const path = configPath()
  let current = {}
  if (existsSync(path)) {
    try {
      current = JSON.parse(readFileSync(path, 'utf8')) ?? {}
    } catch {
      /* 文件坏了：只覆盖 peers，别把它整个清掉之外还丢别的字段。 */
      current = {}
    }
  }
  const next = { ...current, peers: normalizePeers(peers) }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2), 'utf8')
}

/**
 * 规整一条 peer 记录。
 *
 * 只保留真正需要的字段：地址、凭据、以及一个缓存下来的模型清单。缓存是为了让
 * 设置页在没有网络时也能显示「我接入过什么」，而不是一片空白。
 */
function normalizePeer(value) {
  if (value === null || typeof value !== 'object') return undefined
  const baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl.trim().replace(/\/+$/u, '') : ''
  const secret = typeof value.secret === 'string' ? value.secret.trim() : ''
  if (baseUrl === '' || secret === '') return undefined

  const models = Array.isArray(value.models)
    ? value.models
      .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string')
      .map((model) => ({
        id: model.id,
        ...(typeof model.displayName === 'string' ? { displayName: model.displayName } : {}),
        ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
        ...(typeof model.maxTokens === 'number' ? { maxTokens: model.maxTokens } : {}),
        ...(Array.isArray(model.reasoningEfforts) ? { reasoningEfforts: model.reasoningEfforts.filter((e) => typeof e === 'string') } : {}),
        /*
         * 这里是**白名单**，漏掉的字段会被静默丢弃。
         *
         * `inputModalities` 之前就漏在这里：`fetchPeerModels` 明明取到了
         * 「text,image」，经 `writePeers` → `normalizePeer` 落盘时被删掉，于是
         * 接收方永远只当它是纯文本模型，发图报「该模型不支持图片」。
         */
        ...(Array.isArray(model.inputModalities)
          ? { inputModalities: model.inputModalities.filter((entry) => typeof entry === 'string') }
          : {}),
      }))
    : []

  return {
    id: typeof value.id === 'string' && value.id !== '' ? value.id : `peer_${Math.random().toString(36).slice(2, 10)}`,
    label: typeof value.label === 'string' ? value.label.slice(0, 64) : '',
    baseUrl,
    secret,
    ...(typeof value.addedAt === 'number' ? { addedAt: value.addedAt } : {}),
    models,
  }
}

/** 规整整张表：丢坏条目、去重（同一个 baseUrl + secret 只留一条）。 */
export function normalizePeers(value) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(value) ? value : []) {
    const peer = normalizePeer(entry)
    if (peer === undefined) continue
    const key = `${peer.baseUrl}\u0000${peer.secret}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(peer)
  }
  return out
}

/**
 * 查一台已接入网关的模型清单（在线刷新）。
 *
 * 失败时**不抛**：把错误作为结果返回，让界面显示「这台现在连不上」，而不是让
 * 整个设置页崩掉。这也是为什么要把 model 清单缓存在 peers 里。
 *
 * @param peer 一条 peer 记录
 * @param fetchImpl 注入的 fetch（测试用）
 */
export async function fetchPeerModels(peer, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${peer.baseUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${peer.secret}` },
      signal: AbortSignal.timeout(5000),
    })
    /*
     * 401 是**凭据被撤销**的确定信号：分享方在它那边点了「撤销分享」，那把 key
     * 就被删了。这时必须标记 `revoked`，调用方据此把本地 peer 也移除 —— 用户的
     * 要求是「撤销后接入方的列表要同步」。
     *
     * 403 不算：那是来源校验（Origin 策略），改个设置就能恢复，不该删掉接入关系。
     */
    if (response.status === 401) {
      return { error: 'this share was revoked by the other device', revoked: true }
    }
    if (response.status === 403) return { error: 'the gateway refused this device (origin check)' }
    if (!response.ok) return { error: `the gateway answered ${response.status}` }
    const body = await response.json()
    const data = Array.isArray(body?.data) ? body.data : []
    return {
      models: data.map((row) => ({
        id: row.id,
        ...(typeof row.display_name === 'string' ? { displayName: row.display_name } : {}),
        ...(typeof row.context_window === 'number' ? { contextWindow: row.context_window } : {}),
        ...(typeof row.max_output_tokens === 'number' ? { maxTokens: row.max_output_tokens } : {}),
        ...(Array.isArray(row.reasoning_efforts) ? { reasoningEfforts: row.reasoning_efforts.filter((e) => typeof e === 'string') } : {}),
        /*
         * 输入模态必须一起存下来。
         *
         * 上游支持图片的模型，网关在 `/v1/models` 里报 `input_modalities:
         * ['text','image']`。不保存的话接收方只能按「只收文本」处理，用户拿
         * 支持图片的模型发图就会被告知「该模型不支持图片」——能力被中间层丢了。
         */
        ...(Array.isArray(row.input_modalities)
          ? { inputModalities: row.input_modalities.filter((m) => typeof m === 'string') }
          : {}),
      })),
    }
  } catch (error) {
    if (error?.name === 'TimeoutError') return { error: 'the gateway did not answer within 5 seconds' }
    return { error: `cannot reach the gateway: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 向一台网关申请配对。
 *
 * 只发申请、拿 nonce，**不拿凭据** —— 凭据要等那台机器的用户在设置页批准。
 *
 * @param baseUrl 网关地址
 * @param deviceName 本机名称（对方在批准界面看到的就是它）
 * @param fetchImpl 注入的 fetch（测试用）
 */
export async function requestPairing(baseUrl, deviceName, fetchImpl = fetch) {
  const root = String(baseUrl ?? '').trim().replace(/\/+$/u, '')
  if (root === '') return { error: 'baseUrl is required' }
  try {
    const response = await fetchImpl(`${root}/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName }),
      signal: AbortSignal.timeout(8000),
    })
    if (response.status === 404) {
      /* 那台机器没开局域网访问，或者根本没装这个插件。 */
      return { error: 'that machine is not accepting pairings; make sure LAN access is on there' }
    }
    const body = await response.json().catch(() => ({}))
    if (!response.ok) return { error: body?.error?.message ?? `the gateway answered ${response.status}` }
    if (typeof body?.nonce !== 'string') return { error: 'the gateway did not return a pairing nonce' }
    return { nonce: body.nonce, expiresAt: body.expiresAt }
  } catch (error) {
    if (error?.name === 'TimeoutError') return { error: 'the gateway did not answer within 8 seconds' }
    return { error: `cannot reach the gateway: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 领取被批准的结果。
 *
 * @param baseUrl 网关地址
 * @param nonce 申请的 nonce
 * @param fetchImpl 注入的 fetch
 */
export async function claimPairing(baseUrl, nonce, fetchImpl = fetch) {
  const root = String(baseUrl ?? '').trim().replace(/\/+$/u, '')
  if (root === '' || typeof nonce !== 'string' || nonce === '') return { error: 'baseUrl and nonce are required', retryable: true }
  try {
    const response = await fetchImpl(`${root}/pair/claim?nonce=${encodeURIComponent(nonce)}`, {
      signal: AbortSignal.timeout(8000),
    })
    /* 202 = 还没批，这是正常中间态，不是错误。 */
    if (response.status === 202) {
      const body = await response.json().catch(() => ({}))
      return { pending: true, note: body?.note }
    }
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      /*
       * 404 = 这个 nonce 已经没用了：要么过了 5 分钟有效期，要么本机刚取消过、
       * 要么已经被领过。
       *
       * **这必须是可重试的。** 之前它被当成终止错误，界面就只能停在那里，用户
       * 除了重装没有别的办法。现在标记 `retryable`，界面据此把「重新申请」的
       * 入口重新给出来 —— 重新申请会拿一个新 nonce，流程照走。
       */
      if (response.status === 404) {
        return {
          error: 'this pairing request expired or was already claimed; start a new request',
          retryable: true,
        }
      }
      return { error: body?.error?.message ?? `the gateway answered ${response.status}` }
    }
    if (typeof body?.secret !== 'string' || typeof body?.baseUrl !== 'string') {
      return { error: 'the gateway returned an incomplete grant', retryable: true }
    }
    return {
      grant: {
        baseUrl: String(body.baseUrl).replace(/\/+$/u, ''),
        secret: body.secret,
        label: typeof body.keyLabel === 'string' ? body.keyLabel : '',
        models: Array.isArray(body.models) ? body.models : [],
      },
    }
  } catch (error) {
    if (error?.name === 'TimeoutError') return { error: 'the gateway did not answer within 8 seconds', retryable: true }
    return { error: `cannot reach the gateway: ${error instanceof Error ? error.message : String(error)}`, retryable: true }
  }
}
