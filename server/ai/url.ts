import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { AI_LIMITS } from '../../shared/ai'

export interface AiHostAddress {
  address: string
  family: number
}

export type AiHostLookup = (hostname: string) => Promise<AiHostAddress[]>

export class AiBaseUrlError extends Error {
  readonly code = 'AI_BASE_URL_INVALID'
}

export interface ValidateBaseUrlOptions {
  /** 开发环境可显式允许 http://127.0.0.1；其它 loopback/私网地址始终拒绝。 */
  development: boolean
  /** 测试可注入 DNS 结果；生产使用真实解析。 */
  lookup?: AiHostLookup
}

const defaultLookup: AiHostLookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true }).then((rows) =>
    rows.map((row) => ({ address: row.address, family: row.family })),
  )

function ipv4Number(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const number = Number(part)
    if (number > 255) return null
    value = value * 256 + number
  }
  return value
}

const ipv4Blocked: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]

/** 公网单播以外的 IPv4（环回、私网、链路本地、云元数据、保留/多播）一律拒绝。 */
export function isPublicIpv4(address: string): boolean {
  const value = ipv4Number(address)
  if (value === null) return false
  for (const [base, prefix] of ipv4Blocked) {
    const start = ipv4Number(base)!
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    if ((value & mask) === (start & mask)) return false
  }
  return true
}

function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase()
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':')
    const tail = text.slice(lastColon + 1)
    const value = ipv4Number(tail)
    if (value === null || lastColon < 0) return null
    text = `${text.slice(0, lastColon + 1)}${((value >>> 16) & 0xffff).toString(16)}:${(value & 0xffff).toString(16)}`
  }
  const double = text.indexOf('::')
  if (double !== -1 && text.indexOf('::', double + 1) !== -1) return null
  let head: string[] = []
  let tail: string[] = []
  if (double === -1) head = text.split(':')
  else {
    const left = text.slice(0, double)
    const right = text.slice(double + 2)
    head = left ? left.split(':') : []
    tail = right ? right.split(':') : []
  }
  const missing = 8 - head.length - tail.length
  if (double === -1 && missing !== 0) return null
  if (double !== -1 && missing < 0) return null
  const groups = [
    ...head,
    ...Array.from({ length: double === -1 ? 0 : missing }, () => '0'),
    ...tail,
  ]
  if (groups.length !== 8) return null
  const numbers: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    numbers.push(parseInt(group, 16))
  }
  return numbers
}

/**
 * 只在 2000::/3 全球单播范围内放行，并额外排除文档、6to4、Teredo 等特殊用途段。
 * 这样会同时拒绝 ::1、::（未指定）、fc00::/7、fe80::/10、ff00::/8、IPv4 映射地址等。
 */
export function isPublicIpv6(address: string): boolean {
  const groups = ipv6Groups(address)
  if (!groups) return false
  const first = groups[0]
  if ((first & 0xe000) !== 0x2000) return false
  if (first === 0x2001) {
    // 2001:db8::/32 文档；2001::/32 Teredo；2001:10::/28 ORCHID；2001:20::/28 ORCHIDv2
    const second = groups[1]
    if (second === 0x0db8 || second === 0x0000) return false
    if (second >= 0x0010 && second <= 0x002f) return false
  }
  if (first === 0x2002) return false
  return true
}

function hostBlockedError(hostname: string): AiBaseUrlError {
  return new AiBaseUrlError(
    `接口地址 ${hostname} 指向环回、私网、链路本地或保留地址，已拒绝（防止服务端请求伪造）。`,
  )
}

/**
 * 校验并规范化模型连接的基础地址。
 * 只允许 HTTPS（开发环境可显式 http://127.0.0.1），拒绝 URL 凭据、片段、查询参数、
 * 私网/环回/链路本地/云元数据目标与无法解析的主机。调用上游前必须再次调用本函数。
 */
export async function validateProviderBaseUrl(
  raw: string,
  options: ValidateBaseUrlOptions,
): Promise<{ baseUrl: string; hostname: string }> {
  if (typeof raw !== 'string') throw new AiBaseUrlError('接口地址必须是字符串')
  const trimmed = raw.trim()
  if (!trimmed) throw new AiBaseUrlError('接口地址不能为空')
  if (trimmed.length > AI_LIMITS.baseUrl) throw new AiBaseUrlError('接口地址过长')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new AiBaseUrlError('接口地址不是合法的绝对 URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new AiBaseUrlError('接口地址必须使用 HTTPS')
  if (url.username || url.password) throw new AiBaseUrlError('接口地址不能包含用户名或密码')
  if (url.hash) throw new AiBaseUrlError('接口地址不能包含 # 片段')
  if (url.search) throw new AiBaseUrlError('接口地址不能包含查询参数')
  if (!url.hostname) throw new AiBaseUrlError('接口地址缺少主机名')
  let hostname = url.hostname.toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1)
  if (hostname.includes('%')) throw new AiBaseUrlError('接口地址不能包含 IPv6 区域标识')
  const developmentLoopback =
    options.development && url.protocol === 'http:' && hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !developmentLoopback)
    throw new AiBaseUrlError('接口地址必须使用 HTTPS；仅本地开发环境可显式使用 http://127.0.0.1。')
  const pathname = url.pathname.replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(pathname) || /\/models$/.test(pathname))
    throw new AiBaseUrlError(
      '接口地址应填写基础地址（如 https://api.deepseek.com），不要包含 /chat/completions 或 /models',
    )
  const version = isIP(hostname)
  if (version === 4) {
    if (developmentLoopback && hostname === '127.0.0.1') {
      // 开发环境显式允许的本地 mock provider。
    } else if (!isPublicIpv4(hostname)) {
      throw hostBlockedError(hostname)
    }
  } else if (version === 6) {
    if (!isPublicIpv6(hostname)) throw hostBlockedError(hostname)
  } else {
    if (hostname === 'localhost' || hostname.endsWith('.localhost'))
      throw hostBlockedError(hostname)
    let rows: AiHostAddress[]
    try {
      rows = await (options.lookup ?? defaultLookup)(hostname)
    } catch {
      throw new AiBaseUrlError(`无法解析接口地址的主机名 ${hostname}，请检查地址后重试。`)
    }
    if (!rows.length) throw new AiBaseUrlError(`无法解析接口地址的主机名 ${hostname}。`)
    for (const row of rows) {
      const ok =
        row.family === 4
          ? isPublicIpv4(row.address)
          : row.family === 6
            ? isPublicIpv6(row.address)
            : false
      if (!ok) throw hostBlockedError(hostname)
    }
  }
  const normalized = `${url.protocol}//${url.host}${pathname}`
  return { baseUrl: normalized, hostname }
}
