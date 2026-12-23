/**
 * Process-wide undici dispatcher.
 *
 * `globalThis.fetch`, Node's built-in fetch, undici's own `fetch`, and
 * `dsh-web-fetch-http` all resolve the installed global dispatcher. Routing
 * per origin here therefore covers them without patching any caller.
 */

import {
  Agent,
  Pool,
  ProxyAgent,
  Dispatcher,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from 'undici'

import { normalizeHost } from './ip.js'

function targetLabel(origin) {
  try {
    const url = new URL(origin)
    const host = normalizeHost(url.hostname).host
    const shownHost = host.includes(':') ? `[${host}]` : host
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    return `${shownHost}:${port}`
  } catch {
    return String(origin ?? 'unknown target')
  }
}

function routeLabel(route) {
  if (route === null || route.kind !== 'proxy') return 'direct'
  const proxy = route.proxy
  const host = proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host
  return `proxy "${route.proxyName}" (${host}:${proxy.port})`
}

function contextualError(error, origin, route) {
  const prefix = `dsnet-proxy: ${targetLabel(origin)} -> ${routeLabel(route)}: `
  if (error instanceof Error) {
    if (error.message.startsWith('dsnet-proxy:')) return error
    try {
      error.message = `${prefix}${error.message}`
      return error
    } catch {
      // Fall through for frozen/read-only errors.
    }
    const wrapped = new Error(`${prefix}${error.message}`, { cause: error })
    wrapped.name = error.name
    for (const field of ['code', 'errno', 'syscall']) {
      if (error[field] !== undefined) wrapped[field] = error[field]
    }
    return wrapped
  }
  return new Error(`${prefix}${String(error)}`)
}

/** Return a handler that adds target/proxy context to transport errors. */
function contextualHandler(handler, origin, route) {
  if (handler === null || typeof handler !== 'object') return handler
  return new Proxy(handler, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property === 'onResponseError' && typeof value === 'function') {
        return (controller, error) => {
          const decorated = contextualError(error, origin, route)
          return value.call(target, controller, decorated)
        }
      }
      if (property === 'onError' && typeof value === 'function') {
        return (error) => {
          const decorated = contextualError(error, origin, route)
          return value.call(target, decorated)
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** Dispatcher that wraps the routing agent and annotates transport errors. */
class RoutingDispatcher extends Dispatcher {
  constructor(router) {
    super()
    this.router = router
    this.agent = new Agent({
      factory: (origin, options) => {
        let route
        try {
          route = router.routeHostname(new URL(origin).hostname)
        } catch {
          return new Pool(origin, options)
        }
        if (route.kind === 'proxy') {
          return new ProxyAgent({ ...options, uri: route.proxy.uri })
        }
        return new Pool(origin, options)
      },
    })
  }

  dispatch(options, handler) {
    let route = null
    try {
      route = this.router.routeHostname(new URL(options.origin).hostname)
    } catch {
      route = null
    }
    return this.agent.dispatch(options, contextualHandler(handler, options.origin, route))
  }

  close(callback) {
    return this.agent.close(callback)
  }

  destroy(error, callback) {
    return this.agent.destroy(error, callback)
  }
}

/**
 * Install a routing dispatcher as undici's global dispatcher.
 * @returns {{ dispatcher: Dispatcher, dispose: () => void }}
 */
export function installUndiciRouting(router) {
  const dispatcher = new RoutingDispatcher(router)
  const previous = getGlobalDispatcher()
  setGlobalDispatcher(dispatcher)
  return {
    dispatcher,
    dispose() {
      if (getGlobalDispatcher() === dispatcher) setGlobalDispatcher(previous)
      // Graceful close lets in-flight requests finish on the old routes and
      // rejects no new request because new requests already use the successor.
      dispatcher.close().catch(() => {})
    },
  }
}
