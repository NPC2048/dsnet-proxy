/**
 * DSNet Proxy: route DeepSeek Harness outbound HTTP(S) requests through named
 * HTTP or SOCKS5 proxies according to ordered domain/IP rules.
 *
 * Editable config fields are volatile: management-page writes commit into the
 * running references and rebuild the router in place, so the subprocess
 * filtering proxy keeps its port and already-running children stay usable.
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_PROXIES, DEFAULT_PROXY_NAME, DEFAULT_RULES } from './src/defaults.js'
import { createRouter } from './src/router.js'
import { installNodeRouting } from './src/agents.js'
import { installUndiciRouting } from './src/dispatcher.js'
import { startSubprocessProxy } from './src/filter-proxy.js'
import { installSubprocessProxyEnv } from './src/subprocess-env.js'
import {
  buildEffectiveConfig,
  completeRawConfig,
  splitProxyEndpoint,
  USERNAME_REF,
  PASSWORD_REF,
} from './src/management.js'
import { createManagementService } from './src/management-service.js'
import { registerHostRoutes } from './src/host-routes.js'
import { registerDshGoPanel } from './src/dsh-go-panel.js'

/** Cordis plugin name used in loader diagnostics. */
export const name = 'dsnet-proxy'

const DEFAULT_RULE_CONFIG = DEFAULT_RULES.map((rule) => ({ domains: [...rule.domains] }))

/** Plugin configuration. Schemastery applies these defaults and checks field types. */
export const Config = z.object({
  defaultProxy: z.string().default(DEFAULT_PROXY_NAME).description('Proxy name inherited by rules that omit proxy.').volatile(),
  proxies: z.dict(z.string()).default({ ...DEFAULT_PROXIES }).description('Named proxy endpoints (http, https, socks5, or socks5h).').volatile(),
  rules: z.array(z.object({
    domains: z.array(z.string()).default([]).description('Domain suffixes matched on label boundaries.'),
    ips: z.array(z.string()).default([]).description('Literal IPv4/IPv6 addresses or CIDR blocks.'),
    proxy: z.string().description('Optional proxy name; omitted inherits defaultProxy.'),
  })).default(DEFAULT_RULE_CONFIG).description('Ordered routing rules; most specific match wins.').volatile(),
})

/**
 * Mount the proxy routing transport for this plugin fiber.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config - schemastery-resolved plugin configuration.
 */
export async function apply(ctx, config) {
  const readRawConfig = () => completeRawConfig({
    defaultProxy: config.defaultProxy.get(),
    proxies: config.proxies.get(),
    rules: config.rules.get(),
  })

  async function resolveAuth(raw) {
    const split = splitProxyEndpoint(raw.proxies?.[raw.defaultProxy])
    let username = split.username
    let password = split.password
    let store
    try {
      store = ctx.get('credentials')
    } catch {
      store = undefined
    }
    if (store !== undefined) {
      const storedUser = await store.resolve(USERNAME_REF)
      if (storedUser !== undefined && typeof storedUser.value === 'string' && storedUser.value !== '') {
        username = storedUser.value
      }
      const storedPassword = await store.resolve(PASSWORD_REF)
      if (storedPassword !== undefined && typeof storedPassword.value === 'string' && storedPassword.value !== '') {
        password = storedPassword.value
      }
    }
    return { username, password }
  }

  const initialRaw = readRawConfig()
  let currentRouter = createRouter(buildEffectiveConfig(initialRaw, await resolveAuth(initialRaw)))
  let refreshSeq = 0

  const liveRouter = {
    get config() {
      return currentRouter.config
    },
    routeHostname(host) {
      return currentRouter.routeHostname(host)
    },
  }

  async function rebuildRouter() {
    const seq = ++refreshSeq
    try {
      const raw = readRawConfig()
      const next = createRouter(buildEffectiveConfig(raw, await resolveAuth(raw)))
      if (seq === refreshSeq) currentRouter = next
    } catch (error) {
      ctx.logger.warn(`dsnet-proxy: keeping the previous routing because the configuration is invalid: ${error.message}`)
    }
  }

  const subprocessProxy = await startSubprocessProxy(liveRouter)

  let service
  try {
    ctx.effect(() => {
      const nodeRouting = installNodeRouting(liveRouter)
      let undiciRouting
      let restoreProxyEnv
      try {
        undiciRouting = installUndiciRouting(liveRouter)
        restoreProxyEnv = installSubprocessProxyEnv(subprocessProxy.url)
      } catch (error) {
        restoreProxyEnv?.()
        undiciRouting?.dispose()
        nodeRouting.dispose()
        throw error
      }
      return () => {
        restoreProxyEnv()
        // Stop accepting new child connections immediately; in-flight child
        // requests keep their existing sockets until they finish.
        void subprocessProxy.close()
        undiciRouting.dispose()
        nodeRouting.dispose()
      }
    }, 'dsnet-proxy: outbound HTTP routing')

    service = createManagementService({
      ctx,
      readRawConfig,
      rebuild: async () => { await rebuildRouter() },
    })

    ctx.on('loader/volatile-update', () => {
      void rebuildRouter().then(() => service.notify())
    })
    ctx.on('credentials/reference-updated', (ref) => {
      if (ref === USERNAME_REF || ref === PASSWORD_REF) {
        void rebuildRouter().then(() => service.notify())
      }
    })

    registerHostRoutes(ctx, service)
    registerDshGoPanel(ctx, service)
  } catch (error) {
    void subprocessProxy.close()
    throw error
  }

  const rawForLog = readRawConfig()
  ctx.logger.info(
    `dsnet-proxy: active with ${currentRouter.config.proxyList.length} proxies and ${currentRouter.config.rules.length} rules (default proxy ${rawForLog.defaultProxy}); `
    + `child processes use local proxy 127.0.0.1:${subprocessProxy.port}`,
  )
}
