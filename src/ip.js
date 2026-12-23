/**
 * IP address and hostname primitives for routing.
 *
 * Rules match literal hosts only: a domain rule is never resolved with DNS,
 * and an IP rule never matches a hostname even if it would resolve there.
 */

import net from 'node:net'
import { domainToASCII } from 'node:url'

const IPV4_BITS = 32
const IPV6_BITS = 128
const IPV4_MAPPED_TAG = 0xffffn

/** Strip surrounding brackets from an IPv6 literal. */
export function stripBrackets(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** Parse an IPv4 literal into an unsigned 32-bit value, or null. */
function parseIPv4Value(text) {
  if (!net.isIPv4(text)) return null
  const parts = text.split('.').map(Number)
  return (BigInt(parts[0]) << 24n) | (BigInt(parts[1]) << 16n) | (BigInt(parts[2]) << 8n) | BigInt(parts[3])
}

/** Parse an IPv6 literal into an unsigned 128-bit value, or null. */
function parseIPv6Value(input) {
  let text = stripBrackets(input.trim())
  if (!net.isIPv6(text)) return null
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)

  // An embedded IPv4 tail (e.g. ::ffff:192.0.2.1) becomes two hex groups.
  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':')
    if (lastColon === -1) return null
    const v4 = parseIPv4Value(text.slice(lastColon + 1))
    if (v4 === null) return null
    const high = ((v4 >> 16n) & 0xffffn).toString(16)
    const low = (v4 & 0xffffn).toString(16)
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`
  }

  const doubleColon = text.indexOf('::')
  let groups
  if (doubleColon === -1) {
    groups = text.split(':')
  } else {
    const before = text.slice(0, doubleColon)
    const after = text.slice(doubleColon + 2)
    const head = before === '' ? [] : before.split(':')
    const tail = after === '' ? [] : after.split(':')
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    groups = [...head, ...Array.from({ length: missing }, () => '0'), ...tail]
  }
  if (groups.length !== 8) return null
  let value = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null
    value = (value << 16n) | BigInt(parseInt(group, 16))
  }
  return value
}

/**
 * Parse an IPv4/IPv6 literal. Surrounding brackets and an IPv6 zone are accepted.
 * @param {string} input
 * @returns {{ family: 4 | 6, value: bigint, bits: number } | null}
 */
export function parseIP(input) {
  if (typeof input !== 'string') return null
  const text = stripBrackets(input.trim())
  if (text === '') return null
  const v4 = parseIPv4Value(text)
  if (v4 !== null) return { family: 4, value: v4, bits: IPV4_BITS }
  const v6 = parseIPv6Value(text)
  if (v6 !== null) return { family: 6, value: v6, bits: IPV6_BITS }
  return null
}

/** The IPv4 address embedded in an IPv4-mapped IPv6 address (::ffff:a.b.c.d). */
export function mappedIPv4(ip) {
  if (ip === null || ip.family !== 6) return null
  if ((ip.value >> 32n) !== IPV4_MAPPED_TAG) return null
  return ip.value & 0xffffffffn
}

/** Canonical key for comparing literal address identities (IPv4-mapped shares IPv4's key). */
export function ipIdentityKey(ip) {
  if (ip === null) return null
  const mapped = mappedIPv4(ip)
  if (mapped !== null) return `v4:${mapped.toString(16)}`
  return ip.family === 4 ? `v4:${ip.value.toString(16)}` : `v6:${ip.value.toString(16)}`
}

/** Whether an address is loopback (whole 127/8, ::1) or unspecified (0.0.0.0, ::). */
export function isLoopbackOrUnspecified(ip) {
  if (ip === null) return false
  const mapped = mappedIPv4(ip)
  if (mapped !== null) {
    return (mapped >> 24n) === 127n || mapped === 0n
  }
  if (ip.family === 4) return (ip.value >> 24n) === 127n || ip.value === 0n
  return ip.value === 0n || ip.value === 1n
}

/**
 * Parse an IP literal or CIDR block.
 * @param {string} input
 * @returns {{ family: 4 | 6, bits: number, prefix: number, network: bigint } | null}
 */
export function parseCIDR(input) {
  if (typeof input !== 'string') return null
  const text = input.trim()
  if (text === '') return null
  const slash = text.indexOf('/')
  const addressText = slash === -1 ? text : text.slice(0, slash)
  const prefixText = slash === -1 ? null : text.slice(slash + 1)
  const ip = parseIP(addressText)
  if (ip === null) return null
  let prefix = ip.bits
  if (prefixText !== null) {
    if (!/^\d+$/.test(prefixText)) return null
    prefix = Number(prefixText)
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > ip.bits) return null
  }
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(ip.bits - prefix)
  return {
    family: ip.family,
    bits: ip.bits,
    prefix,
    network: ip.value & mask,
  }
}

/** Whether an address lies inside a parsed CIDR block. */
export function cidrMatches(cidr, ip) {
  if (cidr.family !== ip.family) return false
  const shift = BigInt(ip.bits - cidr.prefix)
  return (ip.value >> shift) === (cidr.network >> shift)
}

/** Encode an IP address as the binary payload SOCKS5 expects. */
export function ipToBuffer(ip) {
  const byteLength = ip.family === 4 ? 4 : 16
  const bytes = new Array(byteLength)
  let value = ip.value
  for (let index = byteLength - 1; index >= 0; index--) {
    bytes[index] = Number(value & 0xffn)
    value >>= 8n
  }
  return Buffer.from(bytes)
}

/** Convert a domain name to lower-case ASCII (IDNA/punycode). Returns '' when invalid. */
export function toAsciiDomain(input) {
  if (typeof input !== 'string') return ''
  const trimmed = input.trim().toLowerCase()
  if (trimmed === '') return ''
  let ascii
  try {
    ascii = domainToASCII(trimmed)
  } catch {
    return ''
  }
  return (ascii ?? '').toLowerCase()
}

/** Validate and normalize a hostname used in a routing rule (no leading `*.`/`.`). */
export function normalizeRuleDomain(input) {
  if (typeof input !== 'string') return null
  let text = input.trim()
  if (text === '') return null
  if (text.startsWith('*.')) text = text.slice(2)
  else if (text.startsWith('.')) text = text.slice(1)
  if (text.includes('*')) return null
  text = text.replace(/\.+$/, '')
  if (text === '') return null
  if (parseIP(text) !== null) return null
  const ascii = toAsciiDomain(text)
  if (ascii === '' || parseIP(ascii) !== null) return null
  if (ascii.length > 253) return null
  const labels = ascii.split('.')
  for (const label of labels) {
    if (label.length < 1 || label.length > 63) return null
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null
  }
  return ascii
}

/**
 * Normalize a request hostname: strip IPv6 brackets and a trailing dot, lowercase,
 * and convert an internationalized domain to its ASCII form.
 * @returns {{ kind: 'ip', host: string, ip: ReturnType<typeof parseIP> } | { kind: 'domain', host: string, ip: null } | { kind: 'empty', host: '', ip: null }}
 */
export function normalizeHost(raw) {
  if (typeof raw !== 'string') return { kind: 'empty', host: '', ip: null }
  let text = raw.trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  text = text.replace(/\.+$/, '').toLowerCase()
  if (text === '') return { kind: 'empty', host: '', ip: null }
  const ip = parseIP(text)
  if (ip !== null) return { kind: 'ip', host: text, ip }
  const ascii = toAsciiDomain(text)
  return { kind: 'domain', host: ascii === '' ? text : ascii, ip: null }
}
