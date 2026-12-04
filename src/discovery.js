/**
 * 局域网发现：让另一台设备装上同一个插件后自动找到这台机器。
 *
 * ## 协议设计
 *
 * UDP 广播，一次请求一次应答，**不引入任何依赖**（`node:dgram` 就够）：
 *
 * ```
 * 接收方 → 255.255.255.255:port   "WBGW1 ?"           （广播询问）
 * 发送方 → 单播回来源               "WBGW1 ! <json>"    （应答自己的地址与状态）
 * ```
 *
 * 为什么用广播而不是 mDNS：mDNS 要处理多播组成员、TTL、跨网卡，服务名还要走
 * DNS-SD 编码，零依赖手写容易出细节错误。UDP 广播在同一个二层网络里是可靠的，
 * 而「另一台设备」本来就在同一个网段。
 *
 * ## 为什么应答里不含 key
 *
 * 广播能被同网段任何机器收到。应答里只放「我是谁、要不要配对」，**凭据必须走
 * 后续的一次性 HTTP 配对请求**，由发送方在本机确认后才发出。这样即使有人在监听
 * 广播，他拿到的也只是「这里有个网关」。
 *
 * ## 为什么每次广播换一个 nonce
 *
 * 应答回到一个随机端口，只有发出广播的那个 socket 知道自己的端口。nonce 让接收方
 * 能确认这是针对自己这次询问的应答，而不是别处广播的残留。
 */

import { createSocket } from 'node:dgram'
import { networkInterfaces } from 'node:os'

/** 协议标记与版本。应答方据此忽略不相干的广播。 */
export const DISCOVERY_MAGIC = 'WBGW1'
/** 默认发现端口。与网关的 HTTP 端口故意不同，避免两者抢绑定。 */
export const DEFAULT_DISCOVERY_PORT = 8791
/** 广播包的最大长度；应答里只有一条 JSON，几百字节足够。 */
const MAX_PACKET = 4096

/**
 * 广播询问，收集一段时间内的应答。
 *
 * @param options 配置
 * @param options.port 发现端口
 * @param options.timeoutMs 收集时长（默认 1.2 秒）
 * @param options.logger 日志
 * @returns `Promise<Array<{ host, port, httpPort, name, paired }>>`
 */
export async function discoverPeers({ port = DEFAULT_DISCOVERY_PORT, timeoutMs = 1200, logger } = {}) {
  const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const replies = new Map()
  const socket = createSocket({ type: 'udp4', reuseAddr: true })

  await new Promise((resolve) => {
    socket.on('error', () => resolve())
    socket.bind(0, () => resolve())
  })

  /*
   * **必须显式打开广播权限。**
   *
   * 少了这一句，发往 `255.255.255.255` / `x.x.x.255` 的包会被内核静默丢弃
   * （`EACCES`），但 `send` 的回调不会报错、socket 也不报错 —— 表现为「扫描永远
   * 返回 0 个，而手动填地址一切正常」。
   *
   * 这个坑在 macOS 上必现，在 Windows 上有时能通（对不同广播地址更宽松），所以
   * 只在一台机器上测过的话很容易漏掉。
   */
  try {
    socket.setBroadcast(true)
  } catch (error) {
    logger?.warn?.(`workbuddy-gateway: could not enable broadcast: ${error instanceof Error ? error.message : String(error)}`)
  }

  socket.on('message', (buffer, remote) => {
    const reply = parseAnnouncement(buffer)
    if (reply === undefined) return
    /* 只认对这次询问的应答。 */
    if (reply.nonce !== nonce) return
    const key = `${remote.address}:${reply.httpPort}`
    replies.set(key, {
      host: remote.address,
      httpPort: reply.httpPort,
      name: typeof reply.name === 'string' ? reply.name : '',
      lan: reply.lan === true,
    })
  })

  const packet = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, kind: 'query', nonce, port }), 'utf8')

  /* 逐个网卡向它的广播地址发；只发 255.255.255.255 在有多个网卡时会漏。 */
  for (const address of broadcastAddresses()) {
    try {
      socket.send(packet, 0, packet.length, port, address, () => {})
    } catch {
      /* 这条网卡发不出去就算了 */
    }
  }

  await new Promise((resolve) => setTimeout(resolve, timeoutMs))
  try {
    socket.close()
  } catch {
    /* 已经关了 */
  }

  logger?.info?.(`workbuddy-gateway: discovery found ${String(replies.size)} peer(s)`)

  /*
   * 排序：让接收方优先选中「真能连上」的那个地址。
   *
   * 实测本机会同时收到 `192.168.128.1` 和 `192.168.31.107`。前者是 Hyper-V 的
   * 默认交换机 —— 它也在 192.168 段，**单看地址看不出来**，所以判据必须换成
   * 「这个地址是不是挂在一张虚拟网卡上」。
   */
  return [...replies.values()].sort((left, right) => rankHost(left.host) - rankHost(right.host))
}

/** 名字里带这些词的网卡通常是虚拟交换机，其地址真实设备连不上。 */
const VIRTUAL_INTERFACE = /vethernet|hyper-v|docker|vmware|virtualbox|wsl|loopback|tap|tun|vpn|zerotier|tailscale|clash/i

/**
 * 地址的可信度排序，越小越可能真能连上。
 *
 * 先看它是否属于虚拟网卡（决定性），再看网段的常见程度。
 * @param host IPv4 地址
 */
function rankHost(host) {
  const base = rankSegment(host)
  if (base >= 9) return base
  return isVirtualInterfaceAddress(host) ? base + 100 : base
}

/** 网段的常见程度。 */
function rankSegment(host) {
  const parts = String(host).split('.').map(Number)
  if (parts.length !== 4) return 9
  const [a, b] = parts
  if (a === 192 && b === 168) return 0
  if (a === 10) return 1
  if (a === 100 && b >= 64 && b <= 127) return 2
  if (a === 172 && b >= 16 && b <= 31) return 5
  return 9
}

/**
 * 这个地址是不是挂在一张虚拟网卡上。
 *
 * 遍历网卡时**同时**看名字与地址：虚拟交换机往往和真实网卡在不同网段，但
 * Hyper-V 默认交换机恰好也用 192.168.x，所以只能靠网卡名判断。
 */
function isVirtualInterfaceAddress(host) {
  let interfaces
  try {
    interfaces = networkInterfaces()
  } catch {
    return false
  }
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!VIRTUAL_INTERFACE.test(name)) continue
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.address === host) return true
    }
  }
  return false
}

/**
 * 开一个发现应答器。
 *
 * 只在**允许局域网访问**时开：没开的话别人不该知道这台机器上有网关。
 *
 * @param options 配置
 * @param options.port 发现端口
 * @param options.announce 返回应答内容的函数 `() => ({ httpPort, name, lan })`
 * @param options.logger 日志
 * @returns `{ state, ready, close }`
 */
export function startResponder({ port = DEFAULT_DISCOVERY_PORT, announce, logger }) {
  const state = { port, listening: false, error: undefined }
  const socket = createSocket({ type: 'udp4', reuseAddr: true })

  socket.on('message', (buffer, remote) => {
    const query = parseQuery(buffer)
    if (query === undefined) return
    const info = announce()
    if (info === undefined) return
    const packet = Buffer.from(JSON.stringify({
      magic: DISCOVERY_MAGIC,
      kind: 'announce',
      nonce: query.nonce,
      httpPort: info.httpPort,
      name: info.name ?? '',
      lan: info.lan === true,
    }), 'utf8')
    try {
      socket.send(packet, 0, packet.length, remote.port, remote.address, () => {})
    } catch {
      /* 回不出去就算了 */
    }
  })

  const ready = new Promise((resolve) => {
    socket.once('error', (error) => {
      state.listening = false
      state.error = error?.code === 'EADDRINUSE'
        ? `发现端口 ${port} 已被占用；局域网发现不可用（不影响网关本身）`
        : `局域网发现启动失败：${error instanceof Error ? error.message : String(error)}`
      logger?.warn?.(`workbuddy-gateway: ${state.error}`)
      resolve(state)
    })
    socket.bind(port, () => {
      state.listening = true
      logger?.info?.(`workbuddy-gateway: LAN discovery listening on udp:${port}`)
      resolve(state)
    })
  })

  return {
    state,
    ready,
    close: () => new Promise((resolve) => {
      try {
        socket.close(() => resolve())
      } catch {
        resolve()
      }
    }),
  }
}

/** 解析一条应答。 */
function parseAnnouncement(buffer) {
  const value = parseJson(buffer)
  if (value === undefined) return undefined
  if (value.magic !== DISCOVERY_MAGIC) return undefined
  if (value.kind === 'announce') return {
    nonce: typeof value.nonce === 'string' ? value.nonce : '',
    httpPort: Number.isInteger(value.httpPort) ? value.httpPort : undefined,
    name: value.name,
    lan: value.lan,
  }
  return undefined
}

/** 解析一条询问。 */
function parseQuery(buffer) {
  const value = parseJson(buffer)
  if (value === undefined) return undefined
  if (value.magic !== DISCOVERY_MAGIC) return undefined
  if (value.kind !== 'query') return undefined
  if (typeof value.nonce !== 'string' || value.nonce === '') return undefined
  return { nonce: value.nonce }
}

function parseJson(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_PACKET) return undefined
  try {
    const value = JSON.parse(buffer.toString('utf8'))
    return value !== null && typeof value === 'object' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 各网卡的广播地址。
 *
 * 只发 `255.255.255.255` 在有多张网卡时会漏（系统只从默认路由那张发出去），
 * 而我们要的是「哪些网段上都问一遍」。所以按每个 IPv4 网卡的地址与掩码算定向
 * 广播地址，再补上全局广播。
 */
export function broadcastAddresses() {
  const out = new Set(['255.255.255.255'])
  let interfaces
  try {
    interfaces = networkInterfaces()
  } catch {
    return [...out]
  }
  for (const entries of Object.values(interfaces)) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry.internal === true) continue
      const isV4 = entry.family === 'IPv4' || entry.family === 4
      if (!isV4) continue
      const broadcast = directedBroadcast(entry.address, entry.netmask)
      if (broadcast !== undefined) out.add(broadcast)
    }
  }
  return [...out]
}

/**
 * 由地址与掩码算定向广播地址。
 * @param address 例如 `192.168.31.107`
 * @param netmask 例如 `255.255.255.0`
 */
export function directedBroadcast(address, netmask) {
  if (typeof address !== 'string' || typeof netmask !== 'string') return undefined
  const ip = address.split('.').map(Number)
  const mask = netmask.split('.').map(Number)
  if (ip.length !== 4 || mask.length !== 4) return undefined
  if (ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  if (mask.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
  return ip.map((n, i) => (n | (~mask[i] & 0xff))).join('.')
}
