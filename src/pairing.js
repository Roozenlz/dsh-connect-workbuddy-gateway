/**
 * 局域网配对：让另一台设备拿到访问本机网关的凭据。
 *
 * ## 流程（三段，缺一不可）
 *
 * ```
 * ① 接收方 → 发送方    POST /pair/request   { deviceName, nonce }
 * ② 发送方（本机）     ↑ 用户在设置页看到请求，选一把 key、勾要分享的模型，批准
 * ③ 接收方 → 发送方    GET  /pair/claim?nonce=…    取回 url + secret + 模型清单
 * ```
 *
 * 为什么拆成 request / claim 两段而不是一次来回：
 *
 * **批准必须是人做的。** 收到请求就自动发凭据，等于任何同网段的机器都能自助领取
 * key。拆开之后，中间那段时间由用户在本机界面上决定「批不批、给哪些模型」，接收方
 * 只能反复来问「批了没」。没批的请求过了 TTL 就作废。
 *
 * ## 为什么 claim 用 nonce 而不是让发送方反向推送
 *
 * 推送要求发送方主动连接收方 —— 接收方可能在 NAT 后、可能防火墙只出不进，而且
 * 要让发送方记住对方地址，成为一个可被滥用的出站跳板。轮询不引入任何主动连接。
 *
 * ## nonce 的性质
 *
 * 一次性、短时（默认 5 分钟）、只存在内存里。它**不是**凭据：拿到 nonce 只能
 * 领取一个已经被本机批准过的结果。所以即使同网段有人猜到别人的 nonce，他能做的
 * 只是提前把那份已经批准的结果取走 —— 而那份结果本来就是要发给那个 nonce 的
 * 主人的。为把这一点做实，同一 nonce 只允许成功领取一次。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

/** 配对请求的存活时间。够用户在设置页点几下，又不会让旧请求堆着。 */
export const PAIR_TTL_MS = 5 * 60 * 1000
/** 同时挂起的请求上限，防止有人拿随机 nonce 把内存灌满。 */
export const MAX_PENDING = 32

/**
 * 内存里的配对登记簿。
 *
 * 全部在内存：重启即失效，不落盘。配对是一次性的短暂状态，写进配置文件只会在
 * 磁盘上留下「谁曾经想连我」这种既没用又敏感的历史。
 */
export function createPairingRegistry({ logger, now = () => Date.now() } = {}) {
  /** @type {Map<string, PendingRequest>} */
  const pending = new Map()

  /** 丢掉过期的，并返回当前挂起的列表。 */
  function sweep() {
    const at = now()
    for (const [nonce, entry] of pending) {
      if (entry.expiresAt <= at) pending.delete(nonce)
    }
    return [...pending.values()]
  }

  /**
   * 接收方发起配对请求。
   *
   * `deviceName` **不是必填**：它只是给对方看的「谁在申请」，缺了给个中性占位
   * 就行，不该让一次配对因为一个显示名而失败。之前这里返回 400，结果手动填地址
   * 那条路径（不带设备名）直接报 `deviceName is required` —— 用户什么都没做错。
   *
   * `address` 是**服务端从 socket 拿到的对端地址**，不用客户端上报（上报的值可以
   * 随便填）。它和设备名一起构成「这是谁」的唯一可靠标识：设备名可能为空、
   * 可能两台机器同名，而 IP 至少能对上网络里的哪一台。
   *
   * @param input `{ deviceName?, address? }`
   * @returns `{ nonce, expiresAt }` 或 `{ error }`
   */
  function request(input) {
    sweep()
    const raw = typeof input?.deviceName === 'string' ? input.deviceName.trim() : ''
    const deviceName = raw === '' ? '' : raw.slice(0, 64)
    const address = typeof input?.address === 'string' ? input.address.trim().replace(/^::ffff:/u, '') : ''

    if (pending.size >= MAX_PENDING) {
      /* 满了就不收新的：拒绝比静默丢更诚实，接收方知道要等人处理。 */
      return { error: 'too many pending pairing requests; approve or ignore the existing ones first' }
    }

    /*
     * nonce 由**发送方**生成，不采信接收方给的值 —— 对方给的东西不能成为
     * 之后领取凭据的凭据。接收方只拿到它，用来轮询。
     */
    const nonce = randomBytes(16).toString('base64url')
    const entry = {
      nonce,
      deviceName,
      address,
      createdAt: now(),
      expiresAt: now() + PAIR_TTL_MS,
      /* 'pending' → 用户批准 → 'approved'；批准后带一份要交出去的东西。 */
      status: 'pending',
      grant: undefined,
    }
    pending.set(nonce, entry)
    logger?.info?.(`workbuddy-gateway: pairing request from ${describeRequester(entry)}`)
    return { nonce, expiresAt: entry.expiresAt }
  }

  /**
   * 本机批准一个请求，把「要交给对方的东西」挂上去。
   *
   * 返回值带上**申请方是谁**，好让调用方把它记进那把新 key 里 —— 否则分享出去
   * 之后就再也说不清「这把 key 给了谁」，也就无从撤销。
   *
   * @param nonce 请求 id
   * @param grant `{ baseUrl, secret, keyLabel, models }`
   * @returns `{ ok, deviceName, address }` 或 `{ error }`
   */
  function approve(nonce, grant) {
    const entry = pending.get(nonce)
    if (entry === undefined) return { error: 'no such pairing request' }
    if (entry.expiresAt <= now()) {
      pending.delete(nonce)
      return { error: 'this pairing request has expired' }
    }
    if (entry.status === 'approved') return { error: 'this pairing request was already approved' }
    entry.status = 'approved'
    entry.grant = grant
    entry.approvedAt = now()
    return { ok: true, deviceName: entry.deviceName, address: entry.address }
  }

  /**
   * 接收方领取被批准的结果。
   *
   * 成功后立刻销毁这条记录 —— 同一 nonce 只能领一次。
   *
   * @param nonce 请求 id
   * @returns `{ status: 'pending' }` / `{ status: 'approved', grant }` / `{ error }`
   */
  function claim(nonce) {
    sweep()
    if (typeof nonce !== 'string' || nonce === '') return { error: 'nonce is required' }
    const entry = pending.get(nonce)
    if (entry === undefined) return { error: 'unknown or expired pairing request' }
    if (entry.status !== 'approved') return { status: 'pending' }
    /* 先删再返回：即使后面出错，这个 nonce 也不会被第二次领走。 */
    pending.delete(nonce)
    return { status: 'approved', grant: entry.grant }
  }

  /** 用户拒绝（或忽略）。 */
  function deny(nonce) {
    return pending.delete(nonce) ? { ok: true } : { error: 'no such pairing request' }
  }

  /** 设置页要看的列表。 */
  function list() {
    return sweep().map((entry) => ({
      nonce: entry.nonce,
      deviceName: entry.deviceName,
      address: entry.address,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      status: entry.status,
    }))
  }

  /**
   * 查一条请求的申请方信息（不改变状态）。
   *
   * 给「批准时怎么命名那把 key」用：批准流程要**先**知道是谁，才能建出可区分的
   * 标签，而不是等 approve 的返回值。
   *
   * @param nonce 请求 id
   * @returns `{ deviceName, address }` 或 undefined
   */
  function describe(nonce) {
    const entry = pending.get(nonce)
    if (entry === undefined) return undefined
    return { deviceName: entry.deviceName, address: entry.address }
  }

  return { request, approve, claim, deny, list, describe }
}

/**
 * 「这是谁」的一行可读描述：设备名 + 地址。
 *
 * 设备名可能为空（对方没填、或取不到主机名），地址是我们自己从 socket 看到的，
 * 所以至少有它。两者都缺时才退成 `a device`。
 *
 * @param entry 一条配对记录
 */
export function describeRequester(entry) {
  const name = typeof entry?.deviceName === 'string' ? entry.deviceName.trim() : ''
  const address = typeof entry?.address === 'string' ? entry.address.trim() : ''
  if (name !== '' && address !== '') return `"${name}" (${address})`
  if (name !== '') return `"${name}"`
  if (address !== '') return address
  return 'a device'
}

/**
 * 常量时间比较两个字符串，避免按字节泄露时序。
 *
 * 用在比较 nonce 这类「知道就能取东西」的值上。长度不同直接返回 false —— 长度
 * 本身不是秘密。
 *
 * @param left 来自请求
 * @param right 服务端保存的值
 */
export function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}
