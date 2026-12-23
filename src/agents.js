/**
 * Node default HTTP/HTTPS agent routing.
 *
 * Installing these objects as `http.globalAgent` and `https.globalAgent`
 * covers requests made through Node's http/https modules that leave agent
 * selection to the default agent. Requests that pass their own custom agent
 * are intentionally not intercepted.
 */

import http from 'node:http'
import https from 'node:https'
import { normalizeHost } from './ip.js'
import { establishProxyTunnel } from './tunnel.js'

const DEFAULT_TUNNEL_TIMEOUT_MS = 30_000

function targetHostFrom(options) {
  const normalized = normalizeHost(options.hostname ?? options.host ?? '')
  return normalized.host
}

function targetPortFrom(options, fallback) {
  const port = Number(options.port)
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback
}

/** Route one request and establish a tunnel when it matches a proxied rule. */
function routeRequest(router, options, defaultPort, tunnelTimeoutMs) {
  const host = targetHostFrom(options)
  const route = router.routeHostname(host)
  const port = targetPortFrom(options, defaultPort)
  return { host, port, route }
}

class RoutingHttpAgent extends http.Agent {
  constructor(router, { tunnelTimeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, ...agentOptions } = {}) {
    super({ keepAlive: true, proxyEnv: null, ...agentOptions })
    this.router = router
    this.tunnelTimeoutMs = tunnelTimeoutMs
  }

  createConnection(options, callback) {
    const { host, port, route } = routeRequest(this.router, options, this.defaultPort ?? 80, this.tunnelTimeoutMs)
    if (route.kind === 'direct') return super.createConnection(options, callback)
    establishProxyTunnel(route.proxy, host, port, { timeoutMs: this.tunnelTimeoutMs }).then(
      (socket) => {
        if (typeof callback === 'function') callback(null, socket)
        else socket.destroy()
      },
      (error) => {
        if (typeof callback === 'function') callback(error)
      },
    )
    return undefined
  }
}

class RoutingHttpsAgent extends https.Agent {
  constructor(router, { tunnelTimeoutMs = DEFAULT_TUNNEL_TIMEOUT_MS, ...agentOptions } = {}) {
    super({ keepAlive: true, proxyEnv: null, ...agentOptions })
    this.router = router
    this.tunnelTimeoutMs = tunnelTimeoutMs
  }

  createConnection(options, callback) {
    const { host, port, route } = routeRequest(this.router, options, this.defaultPort ?? 443, this.tunnelTimeoutMs)
    if (route.kind === 'direct') return super.createConnection(options, callback)
    establishProxyTunnel(route.proxy, host, port, { timeoutMs: this.tunnelTimeoutMs }).then(
      (socket) => {
        let tlsSocket
        try {
          // Reuse Node's own HTTPS connection setup with the tunneled socket.
          tlsSocket = https.Agent.prototype.createConnection.call(this, { ...options, socket })
        } catch (error) {
          socket.destroy()
          if (typeof callback === 'function') callback(error)
          return
        }
        if (typeof callback === 'function') callback(null, tlsSocket)
        else tlsSocket.destroy()
      },
      (error) => {
        if (typeof callback === 'function') callback(error)
      },
    )
    return undefined
  }
}

/**
 * Destroy only idle sockets on a retired agent; active requests keep their
 * existing sockets until they finish and their free socket is then destroyed.
 */
function retireAgent(agent) {
  try {
    for (const sockets of Object.values(agent.freeSockets ?? {})) {
      for (const socket of sockets) socket.destroy()
    }
    agent.on('free', (socket) => socket.destroy())
  } catch {
    // Best-effort cleanup of a retired agent; nothing must be left to throw
    // during plugin disposal.
  }
}

/**
 * Install routing agents as Node's default HTTP/HTTPS agents.
 * @returns {{ httpAgent: http.Agent, httpsAgent: https.Agent, dispose: () => void }}
 */
export function installNodeRouting(router, options = {}) {
  const httpAgent = new RoutingHttpAgent(router, options)
  const httpsAgent = new RoutingHttpsAgent(router, options)
  const previousHttp = http.globalAgent
  const previousHttps = https.globalAgent
  http.globalAgent = httpAgent
  https.globalAgent = httpsAgent
  return {
    httpAgent,
    httpsAgent,
    dispose() {
      if (http.globalAgent === httpAgent) http.globalAgent = previousHttp
      if (https.globalAgent === httpsAgent) https.globalAgent = previousHttps
      retireAgent(httpAgent)
      retireAgent(httpsAgent)
    },
  }
}
