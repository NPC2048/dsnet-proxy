/**
 * Domain/IP routing engine.
 *
 * Resolution is deterministic and needs no DNS: literal IP hosts are compared
 * against IP rules, hostnames against domain suffixes, and the most specific
 * matching rule wins. Rules that tie stay in configuration order.
 */

import { parseConfig } from './config.js'
import {
  cidrMatches,
  ipIdentityKey,
  isLoopbackOrUnspecified,
  normalizeHost,
} from './ip.js'

/** @typedef {ReturnType<typeof parseConfig>} ParsedConfig */

/** Shared direct-route value. */
export const DIRECT_ROUTE = Object.freeze({ kind: 'direct' })

/**
 * Build a router over a validated config.
 * @param {unknown} config
 */
export function createRouter(config) {
  const parsed = parseConfig(config)
  const proxyHostNames = new Set()
  const proxyIPKeys = new Set()
  for (const proxy of parsed.proxyList) {
    if (proxy.hostIP === null) proxyHostNames.add(proxy.host.toLowerCase())
    else proxyIPKeys.add(ipIdentityKey(proxy.hostIP))
  }

  /**
   * Decide the route for one request hostname.
   * @param {string} rawHost - hostname or IP literal from the URL or request options.
   */
  function routeHostname(rawHost) {
    const host = normalizeHost(rawHost)
    if (host.kind === 'empty') return DIRECT_ROUTE

    // Targets that must never reach any proxy, even if a broad rule matches.
    if (host.kind === 'ip') {
      if (isLoopbackOrUnspecified(host.ip)) return DIRECT_ROUTE
      if (proxyIPKeys.has(ipIdentityKey(host.ip))) return DIRECT_ROUTE
    } else {
      if (host.host === 'localhost' || host.host.endsWith('.localhost')) return DIRECT_ROUTE
      if (proxyHostNames.has(host.host)) return DIRECT_ROUTE
    }

    let best = null
    for (const rule of parsed.rules) {
      let specificity = -1
      if (host.kind === 'domain') {
        for (const domain of rule.domains) {
          if (host.host === domain.value || host.host.endsWith(`.${domain.value}`)) {
            specificity = Math.max(specificity, domain.labels)
          }
        }
      } else {
        for (const cidr of rule.ips) {
          if (cidrMatches(cidr, host.ip)) {
            specificity = Math.max(specificity, cidr.prefix)
          }
        }
      }
      if (specificity >= 0 && (best === null || specificity > best.specificity)) {
        best = { rule, specificity }
      }
    }
    if (best === null) return DIRECT_ROUTE
    const proxy = parsed.proxies.get(best.rule.proxyName)
    return Object.freeze({
      kind: 'proxy',
      proxyName: proxy.name,
      proxy,
    })
  }

  return Object.freeze({
    config: parsed,
    routeHostname,
  })
}
