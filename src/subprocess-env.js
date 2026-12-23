/**
 * Subprocess proxy environment overlay.
 *
 * Child processes cannot inherit our in-process transport interception, so
 * while the plugin is active they receive a local HTTP proxy URL that applies
 * the same domain/IP rules. The overlay is saved and restored exactly when the
 * plugin stops. ALL_PROXY is removed while active so a stale fallback proxy
 * cannot bypass the local filtering proxy.
 */

/** Loopback bypass list handed to child processes. */
export const SUBPROCESS_NO_PROXY = 'localhost,127.0.0.1,::1'

const PROXY_URL_NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']
const NO_PROXY_NAMES = ['NO_PROXY', 'no_proxy']
const REMOVED_PROXY_NAMES = ['ALL_PROXY', 'all_proxy']
const NODE_PROXY_FLAG = 'NODE_USE_ENV_PROXY'

/** Every environment name this overlay writes or removes. */
export const SUBPROCESS_PROXY_ENV_NAMES = Object.freeze([
  ...PROXY_URL_NAMES,
  ...NO_PROXY_NAMES,
  ...REMOVED_PROXY_NAMES,
  NODE_PROXY_FLAG,
])

/**
 * Point child processes at the local filtering proxy.
 * @param {string} proxyUrl - e.g. `http://127.0.0.1:12345`.
 * @returns {() => void} Restores every environment name this call changed.
 */
export function installSubprocessProxyEnv(proxyUrl) {
  const previous = new Map()
  for (const name of SUBPROCESS_PROXY_ENV_NAMES) {
    previous.set(name, Object.hasOwn(process.env, name) ? process.env[name] : undefined)
  }
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    for (const [name, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  }
  try {
    for (const name of PROXY_URL_NAMES) process.env[name] = proxyUrl
    for (const name of NO_PROXY_NAMES) process.env[name] = SUBPROCESS_NO_PROXY
    for (const name of REMOVED_PROXY_NAMES) Reflect.deleteProperty(process.env, name)
    // Node 22.21+/24 only honors HTTP(S)_PROXY for child Node programs with
    // this flag; older runtimes ignore it.
    process.env[NODE_PROXY_FLAG] = '1'
    return restore
  } catch (error) {
    restore()
    throw error
  }
}
