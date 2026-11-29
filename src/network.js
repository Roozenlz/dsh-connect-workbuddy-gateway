/**
 * 本机在局域网里的地址。
 *
 * 用户开「允许局域网访问」之后，真正要填进别的设备的是**这台机器在局域网里的
 * IP**，不是 `127.0.0.1` —— 后者在手机上指向手机自己。所以设置页要把这个地址
 * 直接算出来给出去，而不是让用户自己去 ipconfig 里找。
 *
 * ## 为什么用 UDP connect 而不是枚举网卡
 *
 * `os.networkInterfaces()` 会把所有网卡都列出来：虚拟网卡、Hyper-V、WSL、
 * Docker、VPN、蓝牙、已断开的适配器……通常有七八个 192.168.x.x，用户没法判断
 * 哪个是本机真正用来上内外网的那个。
 *
 * 连一个外部地址（UDP，不发包）会让系统按路由表选源地址，选出来的那个就是默认
 * 出口网卡 —— 正是同一网段的其他设备能访问到的那个。没有网络时它会失败，那时
 * 退回枚举结果。
 */

import { networkInterfaces } from 'node:os'
import { createSocket } from 'node:dgram'

/** 用来「问路」的地址。不需要可达，只要能让系统挑出口路由。 */
const ROUTE_PROBE_HOST = '223.5.5.5'
const ROUTE_PROBE_PORT = 80
const PROBE_TIMEOUT_MS = 300

/**
 * 本机局域网地址，按可能性排序。
 *
 * @returns `Promise<string[]>`，第一项最可能是用户要的
 */
export async function lanAddresses() {
  const preferred = await probeRouteAddress()
  const enumerated = enumeratePrivateAddresses()

  /*
   * 探测结果只有在**本身是 RFC1918 私有地址**时才可信。
   *
   * 这台机器上实测：装了代理软件（Clash 之类）时，TUN 网卡会接管默认路由，
   * 探测拿到的是 `198.18.0.1` —— RFC2544 保留段，局域网里的手机根本连不上。
   * 那种情况必须退回枚举结果，否则用户会拿到一个永远连不通的地址。
   */
  const routes = []
  if (preferred !== undefined && isPrivateAddress(preferred)) routes.push(preferred)

  for (const address of sortByLikelihood(enumerated)) {
    if (!routes.includes(address)) routes.push(address)
  }
  return routes
}

/**
 * 按「用户大概想要哪个」排序。
 *
 * 家用路由器几乎都是 192.168.0.0/16，公司网络常见 10/8，172.16/12 多虚拟机。
 * 排在前面的先试，用户通常第一项就对。
 */
function sortByLikelihood(addresses) {
  const rank = (address) => {
    const [a, b] = address.split('.').map(Number)
    if (a === 192 && b === 168) return 0
    if (a === 10) return 1
    if (a === 172 && b >= 16 && b <= 31) return 2
    if (a === 100 && b >= 64 && b <= 127) return 3
    return 4
  }
  return [...addresses].sort((left, right) => rank(left) - rank(right))
}

/**
 * 用一次 UDP connect 让系统告诉我们默认出口是谁。
 * @returns 地址，或 undefined（无网络时）
 */
function probeRouteAddress() {
  return new Promise((resolve) => {
    let settled = false
    const socket = createSocket('udp4')
    const done = (value) => {
      if (settled) return
      settled = true
      try {
        socket.close()
      } catch {
        /* 已经关了 */
      }
      resolve(value)
    }

    /* 连不上也不会阻塞（UDP 不握手），只在取不到时兜底超时。 */
    socket.once('error', () => done(undefined))
    const timer = setTimeout(() => done(undefined), PROBE_TIMEOUT_MS)
    timer.unref?.()

    try {
      socket.connect(ROUTE_PROBE_PORT, ROUTE_PROBE_HOST, () => {
        clearTimeout(timer)
        try {
          const address = socket.address()
          done(typeof address?.address === 'string' ? address.address : undefined)
        } catch {
          done(undefined)
        }
      })
    } catch {
      clearTimeout(timer)
      done(undefined)
    }
  })
}

/** 枚举私有网段地址（IPv4），排除回环与链路本地。 */
function enumeratePrivateAddresses() {
  const out = []
  let interfaces
  try {
    interfaces = networkInterfaces()
  } catch {
    return out
  }
  for (const entries of Object.values(interfaces)) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      /* Node 18+ 才有 family 字符串形式，两者都认。 */
      const isV4 = entry.family === 'IPv4' || entry.family === 4
      if (!isV4) continue
      if (entry.internal === true) continue
      if (typeof entry.address !== 'string') continue
      if (!isPrivateAddress(entry.address)) continue
      out.push(entry.address)
    }
  }
  return out
}

/** 是否私有网段（RFC1918 + CGNAT）。 */
export function isPrivateAddress(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('.').map((piece) => Number(piece))
  if (parts.length !== 4 || parts.some((piece) => !Number.isInteger(piece) || piece < 0 || piece > 255)) return false
  const [a, b] = parts
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  /* 100.64/10 运营商 NAT —— 也是「同网段可达」的常见情况。 */
  if (a === 100 && b >= 64 && b <= 127) return true
  return false
}
