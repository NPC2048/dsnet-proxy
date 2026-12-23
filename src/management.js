/**
 * Management-page model: pure translations between the editable view (one
 * default proxy endpoint + a flat domain list) and the plugin config.
 */

import { parseConfig } from './config.js'
import { normalizeRuleDomain } from './ip.js'
import { DEFAULT_PROXIES, DEFAULT_PROXY_NAME, DEFAULT_RULES } from './defaults.js'

export const PASSWORD_MASK = '********'
export const USERNAME_REF = 'DSNET_PROXY_USERNAME'
export const PASSWORD_REF = 'DSNET_PROXY_PASSWORD'

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])

function defaultPort(protocol) {
  if (protocol === 'socks5:') return 1080
  if (protocol === 'https:') return 443
  return 80
}

function hostWithBrackets(hostname) {
  return !hostname.startsWith('[') && hostname.includes(':') ? `[${hostname}]` : hostname
}

function decodePart(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Build the default config snapshot used when no full config is available. */
export function defaultRawConfig() {
  return {
    defaultProxy: DEFAULT_PROXY_NAME,
    proxies: { ...DEFAULT_PROXIES },
    rules: DEFAULT_RULES.map((rule) => ({ domains: [...rule.domains], ips: [] })),
  }
}

/** Clone and complete a raw config, overlaying sources in order; defaults fill gaps. */
export function completeRawConfig(...sources) {
  let raw = defaultRawConfig()
  for (const source of sources) {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    if (typeof source.defaultProxy === 'string' && source.defaultProxy !== '') raw.defaultProxy = source.defaultProxy
    if (source.proxies !== null && typeof source.proxies === 'object' && !Array.isArray(source.proxies)) {
      raw.proxies = { ...source.proxies }
    }
    if (Array.isArray(source.rules)) {
      raw.rules = source.rules.map((rule) => {
        const next = {
          domains: Array.isArray(rule?.domains) ? [...rule.domains] : [],
          ips: Array.isArray(rule?.ips) ? [...rule.ips] : [],
        }
        if (typeof rule?.proxy === 'string' && rule.proxy !== '') next.proxy = rule.proxy
        return next
      })
    }
  }
  return raw
}

/** Canonical `scheme://host:port` for the URL field; rejects credentials and paths. */
export function normalizeProxyUrlInput(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new Error('代理 URL 不能为空')
  let url
  try {
    url = new URL(input.trim())
  } catch {
    throw new Error('代理 URL 格式不对，示例：socks5://127.0.0.1:10808')
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) throw new Error('代理 URL 只支持 http、https、socks5、socks5h 协议')
  if (url.username !== '' || url.password !== '') {
    throw new Error('代理 URL 里不要写用户名或密码，请填到用户名和密码栏')
  }
  if (url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('代理 URL 只能写协议、主机和端口，不能带路径或参数')
  }
  const host = hostWithBrackets(url.hostname)
  if (url.hostname === '') throw new Error('代理 URL 缺少主机地址')
  const protocol = url.protocol === 'socks5h:' ? 'socks5:' : url.protocol
  const port = url.port === '' ? defaultPort(protocol) : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口必须在 1 到 65535 之间')
  return `${protocol}//${host}:${port}`
}

/** Split a stored proxy URL into its credential-free form and decoded credentials. */
export function splitProxyEndpoint(value) {
  const fallback = { url: '', username: '', password: '' }
  if (typeof value !== 'string' || value.trim() === '') return fallback
  let url
  try {
    url = new URL(value.trim())
  } catch {
    return { ...fallback, url: value.trim().replace(/^([a-z0-9.+-]+:\/\/)[^/@]*@/i, '$1') }
  }
  const protocol = url.protocol === 'socks5h:' ? 'socks5:' : url.protocol
  if (!PROXY_PROTOCOLS.has(protocol)) return { ...fallback, url: value.trim().replace(/^([a-z0-9.+-]+:\/\/)[^/@]*@/i, '$1') }
  const host = hostWithBrackets(url.hostname)
  if (host === '') return fallback
  const port = url.port === '' ? defaultPort(protocol) : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return fallback
  return {
    url: `${protocol}//${host}:${port}`,
    username: decodePart(url.username),
    password: decodePart(url.password),
  }
}

/** Merge management credentials into the default endpoint of a raw config. */
export function buildEffectiveConfig(rawConfig, auth) {
  const name = rawConfig.defaultProxy
  const stored = rawConfig.proxies?.[name]
  if (typeof stored !== 'string') return rawConfig
  const split = splitProxyEndpoint(stored)
  const username = auth?.username ?? split.username
  const password = auth?.password ?? split.password
  const userinfo = username === '' && password === ''
    ? ''
    : `${encodeURIComponent(username)}${password === '' ? '' : `:${encodeURIComponent(password)}`}@`
  const bare = split.url.replace(/^([a-z0-9.+-]+:\/\/)/i, '')
  return {
    defaultProxy: rawConfig.defaultProxy,
    proxies: { ...rawConfig.proxies, [name]: `${split.url.slice(0, split.url.indexOf('//') + 2)}${userinfo}${bare}` },
    rules: rawConfig.rules,
  }
}

/** Ordered unique domain list across all rules, normalized for display. */
export function readDomains(rawConfig) {
  const seen = new Set()
  const out = []
  for (const rule of rawConfig.rules ?? []) {
    for (const domain of rule.domains ?? []) {
      const normalized = normalizeRuleDomain(domain) ?? String(domain).trim().toLowerCase()
      if (normalized === '' || seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
    }
  }
  return out
}

/** Add one domain to a rule that uses the default proxy (creating one if needed). */
export function addDomainToConfig(rawConfig, input) {
  const normalized = normalizeRuleDomain(input)
  if (normalized === null) {
    throw new Error('域名格式不对：请输入 example.com 或 *.example.com，不能带协议、路径或 IP')
  }
  if (readDomains(rawConfig).includes(normalized)) throw new Error('这个域名已经在列表中')
  const raw = completeRawConfig(rawConfig)
  const target = raw.rules.find((rule) => (rule.proxy ?? raw.defaultProxy) === raw.defaultProxy)
  if (target !== undefined) target.domains = [...target.domains, normalized]
  else raw.rules.push({ domains: [normalized], ips: [] })
  return raw
}

/** Remove a domain from every rule and drop rules that no longer match anything. */
export function removeDomainFromConfig(rawConfig, input) {
  const normalized = normalizeRuleDomain(input) ?? String(input ?? '').trim().toLowerCase()
  const raw = completeRawConfig(rawConfig)
  let removed = false
  raw.rules = raw.rules
    .map((rule) => {
      const domains = rule.domains.filter((domain) => normalizeRuleDomain(domain) !== normalized)
      if (domains.length !== rule.domains.length) removed = true
      return { ...rule, domains }
    })
    .filter((rule) => rule.domains.length > 0 || rule.ips.length > 0)
  if (!removed) throw new Error('域名不在列表中')
  return raw
}

/**
 * Plan a default-endpoint update. `password` undefined keeps the old one,
 * while a string (even empty) replaces or clears it.
 */
export function planProxyUpdate(rawConfig, input, currentAuth) {
  const url = normalizeProxyUrlInput(input?.url)
  const username = typeof input?.username === 'string' ? input.username : currentAuth.username
  const password = input?.password === undefined || input?.password === null
    ? currentAuth.password
    : String(input.password)
  if (password !== '' && username === '') throw new Error('填写密码时用户名不能为空')
  const raw = completeRawConfig(rawConfig)
  raw.proxies[raw.defaultProxy] = url
  const auth = { username, password }
  parseConfig(buildEffectiveConfig(raw, auth))
  return { raw, auth, url }
}
