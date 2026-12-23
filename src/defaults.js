/**
 * Default proxy endpoints and routing rules for DSNet Proxy.
 *
 * These values are plain data shared by the schemastery schema defaults and
 * the unit tests; nothing mutates them.
 */

/** Named proxy endpoints. The default proxy is the SOCKS5 endpoint. */
export const DEFAULT_PROXIES = Object.freeze({
  'socks5-local': 'socks5://127.0.0.1:10808',
  'http-local': 'http://127.0.0.1:10808',
})

/** Default routing rules. Rules without `proxy` inherit `defaultProxy`. */
export const DEFAULT_RULES = Object.freeze([
  Object.freeze({
    domains: Object.freeze([
      'google.com',
      'googleapis.com',
      'gstatic.com',
      'googleusercontent.com',
      'deepmind.google',
      'google.dev',
    ]),
  }),
  Object.freeze({
    domains: Object.freeze([
      'chatgpt.com',
      'openai.com',
      'oaistatic.com',
      'oaiusercontent.com',
    ]),
  }),
  Object.freeze({
    domains: Object.freeze([
      'github.com',
      'githubusercontent.com',
      'githubassets.com',
      'github.io',
      'github.dev',
      'github.blog',
      'ghcr.io',
      'githubcopilot.com',
    ]),
  }),
])

/** Name of the proxy inherited by rules that omit `proxy`. */
export const DEFAULT_PROXY_NAME = 'socks5-local'
