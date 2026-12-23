/**
 * Configuration parsing and validation for DSNet Proxy.
 *
 * The plugin config is all-or-nothing: any invalid proxy URL, CIDR, domain,
 * reference or unknown field rejects the whole configuration with a message
 * naming the offending field. No partial rule table is ever installed.
 */

import { parseCIDR, normalizeRuleDomain, parseIP, ipIdentityKey, stripBrackets } from './ip.js'

const CONFIG_KEYS = new Set(['defaultProxy', 'proxies', 'rules'])
const RULE_KEYS = new Set(['domains', 'ips', 'proxy'])
const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])
const SOCKS_PROTOCOLS = new Set(['socks5:', 'socks5h:'])

export class ConfigError extends Error {
  /**
   * @param {string} field - Config path (never includes proxy credentials).
   * @param {string} detail
   */
  constructor(field, detail) {
    super(`dsnet-proxy: ${field}: ${detail}`)
    this.name = 'ConfigError'
    this.field = field
  }
}

function fail(field, detail) {
  throw new ConfigError(field, detail)
}

function decodeCredential(text, field) {
  try {
    return decodeURIComponent(text)
  } catch {
    fail(field, 'proxy credentials contain invalid percent-encoding')
  }
}

function defaultPort(protocol) {
  if (protocol === 'socks5:' || protocol === 'socks5h:') return 1080
  if (protocol === 'https:') return 443
  return 80
}

/**
 * Parse one named proxy endpoint. Error messages never echo the raw URL because
 * it may hold a password.
 * @param {string} name
 * @param {unknown} raw
 */
function parseProxy(name, raw) {
  const field = `proxies[${JSON.stringify(name)}]`
  if (name.trim() === '' || name.trim() !== name) {
    fail(field, 'proxy name must be non-empty without leading or trailing whitespace')
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(field, 'proxy URL must be a non-empty string')
  }
  let url
  try {
    url = new URL(raw.trim())
  } catch {
    fail(field, 'invalid proxy URL; expected http://, https://, socks5://, or socks5h://')
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(url.protocol)) {
    fail(field, `unsupported proxy protocol ${JSON.stringify(url.protocol)}; expected http, https, socks5, or socks5h`)
  }
  const isSocks = SOCKS_PROTOCOLS.has(url.protocol)
  if (url.protocol === 'socks5h:') url.protocol = 'socks5:'
  if (url.search !== '' || url.hash !== '') {
    fail(field, 'proxy URL must not contain a query string or fragment')
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    fail(field, 'proxy URL must not contain a path')
  }
  url.pathname = '/'
  const host = stripBrackets(url.hostname)
  if (host === '') fail(field, 'proxy URL must include a host')
  const hostIP = parseIP(host)
  const portText = url.port
  const port = portText === '' ? defaultPort(url.protocol) : Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(field, 'proxy port must be between 1 and 65535')
  }

  const username = url.username === '' ? '' : decodeCredential(url.username, field)
  const password = url.password === '' ? '' : decodeCredential(url.password, field)
  if (password !== '' && username === '') {
    fail(field, 'proxy password requires a username')
  }
  if (isSocks) {
    if (Buffer.byteLength(username, 'utf8') > 255) fail(field, 'SOCKS5 username must be at most 255 bytes')
    if (Buffer.byteLength(password, 'utf8') > 255) fail(field, 'SOCKS5 password must be at most 255 bytes')
  }
  const hasCredentials = username !== '' || password !== ''
  const authHeader = !isSocks && hasCredentials
    ? `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`
    : null

  const endpointHost = url.hostname
  return Object.freeze({
    name,
    protocol: url.protocol,
    uri: url.href,
    host,
    hostIP,
    hostIdentity: hostIP === null ? host.toLowerCase() : null,
    port,
    username,
    password,
    authHeader,
    endpoint: `${url.protocol}//${endpointHost}:${port}`,
    // An address that must never itself be routed through a proxy.
    selfIdentity: { host: host.toLowerCase(), ipKey: hostIP === null ? null : ipIdentityKey(hostIP) },
  })
}

/**
 * Parse and validate a complete plugin config (after schemastery applies defaults).
 * @param {unknown} config
 */
export function parseConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    fail('config', 'expected an object')
  }
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) fail('config', `unknown field ${JSON.stringify(key)}`)
  }
  if (typeof config.defaultProxy !== 'string' || config.defaultProxy === '') {
    fail('defaultProxy', 'must name a proxy defined in proxies')
  }
  if (config.proxies === null || typeof config.proxies !== 'object' || Array.isArray(config.proxies)) {
    fail('proxies', 'must be a mapping of proxy names to proxy URLs')
  }
  if (!Array.isArray(config.rules)) fail('rules', 'must be an array')

  const proxyEntries = Object.entries(config.proxies)
  if (proxyEntries.length === 0) fail('proxies', 'at least one proxy endpoint is required')
  /** @type {Map<string, ReturnType<typeof parseProxy>>} */
  const proxies = new Map()
  for (const [name, raw] of proxyEntries) {
    proxies.set(name, parseProxy(name, raw))
  }
  if (!proxies.has(config.defaultProxy)) {
    fail('defaultProxy', `unknown proxy ${JSON.stringify(config.defaultProxy)}`)
  }

  const rules = config.rules.map((rawRule, index) => {
    const field = `rules[${index}]`
    if (rawRule === null || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      fail(field, 'rule must be an object')
    }
    for (const key of Object.keys(rawRule)) {
      if (!RULE_KEYS.has(key)) fail(`${field}.${key}`, `unknown field ${JSON.stringify(key)}`)
    }
    const domains = rawRule.domains ?? []
    const ips = rawRule.ips ?? []
    if (!Array.isArray(domains)) fail(`${field}.domains`, 'must be an array of domain names')
    if (!Array.isArray(ips)) fail(`${field}.ips`, 'must be an array of IPv4/IPv6 addresses or CIDR blocks')
    if (domains.length === 0 && ips.length === 0) {
      fail(field, 'rule must define at least one domain or IP target')
    }
    const parsedDomains = domains.map((domain, domainIndex) => {
      const normalized = normalizeRuleDomain(domain)
      if (normalized === null) {
        fail(`${field}.domains[${domainIndex}]`, 'invalid domain name (use ips for IP addresses; wildcards are not supported)')
      }
      return { value: normalized, labels: normalized.split('.').length }
    })
    const parsedIPs = ips.map((cidr, ipIndex) => {
      const parsed = parseCIDR(cidr)
      if (parsed === null) {
        fail(`${field}.ips[${ipIndex}]`, 'invalid IPv4/IPv6 address or CIDR block')
      }
      return parsed
    })
    let proxyName = config.defaultProxy
    if (rawRule.proxy !== undefined) {
      if (typeof rawRule.proxy !== 'string' || rawRule.proxy === '') {
        fail(`${field}.proxy`, 'must be a non-empty proxy name defined in proxies')
      }
      if (!proxies.has(rawRule.proxy)) {
        fail(`${field}.proxy`, `unknown proxy ${JSON.stringify(rawRule.proxy)}`)
      }
      proxyName = rawRule.proxy
    }
    return Object.freeze({
      index,
      domains: Object.freeze(parsedDomains),
      ips: Object.freeze(parsedIPs),
      proxyName,
    })
  })

  return Object.freeze({
    defaultProxy: config.defaultProxy,
    proxies,
    proxyList: Object.freeze([...proxies.values()]),
    rules: Object.freeze(rules),
  })
}
