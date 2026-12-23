/**
 * HTTP routes behind the Web settings page. The browser talks to these routes
 * with the Web session; the dsh-go panel calls the same service in-process.
 */

export const STATE_ROUTE = '/dsnet-proxy/state'
export const PROXY_ROUTE = '/dsnet-proxy/proxy'
export const REVEAL_ROUTE = '/dsnet-proxy/reveal'
export const ADD_DOMAIN_ROUTE = '/dsnet-proxy/domains/add'
export const REMOVE_DOMAIN_ROUTE = '/dsnet-proxy/domains/remove'

const MAX_BODY_BYTES = 8192
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

function sendJson(res, status, value) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(value))
}

async function readJsonBody(req) {
  if (req === undefined || typeof req[Symbol.asyncIterator] !== 'function') return undefined
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > MAX_BODY_BYTES) throw new Error('请求内容过大')
  }
  if (raw.trim() === '') return undefined
  const value = JSON.parse(raw)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求内容必须是 JSON 对象')
  return value
}

function friendly(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^dsnet-proxy:\s*/, '')
}

function createHandlers(service) {
  return {
    async [STATE_ROUTE](req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, message: '请使用 GET' })
      sendJson(res, 200, { ok: true, state: await service.getState() })
    },
    async [PROXY_ROUTE](req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: '请使用 POST' })
      const body = await readJsonBody(req)
      if (body === undefined) return sendJson(res, 400, { ok: false, message: '缺少代理配置' })
      const state = await service.setProxy({
        url: body.url,
        username: body.username,
        password: Object.hasOwn(body, 'password') ? body.password : undefined,
      })
      sendJson(res, 200, { ok: true, state })
    },
    async [REVEAL_ROUTE](req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: '请使用 POST' })
      sendJson(res, 200, { ok: true, password: await service.revealPassword() })
    },
    async [ADD_DOMAIN_ROUTE](req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: '请使用 POST' })
      const body = await readJsonBody(req)
      if (body === undefined) return sendJson(res, 400, { ok: false, message: '缺少域名' })
      const state = await service.addDomain(body.domain)
      sendJson(res, 200, { ok: true, state })
    },
    async [REMOVE_DOMAIN_ROUTE](req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: '请使用 POST' })
      const body = await readJsonBody(req)
      if (body === undefined) return sendJson(res, 400, { ok: false, message: '缺少域名' })
      const state = await service.removeDomain(body.domain)
      sendJson(res, 200, { ok: true, state })
    },
  }
}

export function registerHostRoutes(ctx, service) {
  if (typeof ctx?.inject !== 'function') return () => {}
  return ctx.inject(['webServer'], (webCtx) => {
    const handlers = createHandlers(service)
    const disposers = Object.keys(handlers).map((path) => webCtx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        try {
          await handlers[path](req, res)
        } catch (error) {
          if (res.headersSent) {
            res.destroy()
            return
          }
          sendJson(res, 400, { ok: false, message: friendly(error) })
        }
      },
    }))
    return () => {
      for (const dispose of disposers) dispose()
    }
  })
}
