import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { registerHostRoutes, STATE_ROUTE, PROXY_ROUTE, REVEAL_ROUTE, ADD_DOMAIN_ROUTE } from '../src/host-routes.js'
import { registerDshGoPanel, PANEL_ID } from '../src/dsh-go-panel.js'
import { PASSWORD_MASK } from '../src/management.js'

function fakeService() {
  const calls = []
  const state = {
    proxy: { endpointName: 'socks5-local', url: 'socks5://127.0.0.1:10808', username: 'alice', passwordSet: true, mask: PASSWORD_MASK },
    domains: ['google.com', 'example.com'],
  }
  return {
    calls,
    state,
    async getState() {
      return state
    },
    async setProxy(input) {
      calls.push(['setProxy', input])
      return state
    },
    async revealPassword() {
      calls.push(['revealPassword'])
      return 'secret'
    },
    async addDomain(input) {
      calls.push(['addDomain', input])
      if (input === 'bad') throw new Error('域名格式不对')
      return state
    },
    async removeDomain(input) {
      calls.push(['removeDomain', input])
      return state
    },
    subscribe() {
      return () => {}
    },
  }
}

function fakeResponse() {
  return {
    status: null,
    headers: null,
    body: null,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(chunk) {
      this.body = chunk === undefined ? undefined : JSON.parse(chunk)
    },
    destroy() {
      this.destroyed = true
    },
  }
}

function fakeRequest(method, body) {
  const stream = body === undefined
    ? Readable.from([])
    : Readable.from([Buffer.from(JSON.stringify(body))])
  stream.method = method
  return stream
}

test('host routes expose state and forward management writes', async () => {
  const service = fakeService()
  const routes = new Map()
  const ctx = {
    inject(services, callback) {
      return callback({
        webServer: {
          register(route) {
            routes.set(route.path, route.handler)
            return () => { routes.delete(route.path) }
          },
        },
      })
    },
  }
  registerHostRoutes(ctx, service)
  assert.equal(routes.size, 5)

  let res = fakeResponse()
  await routes.get(STATE_ROUTE)(fakeRequest('GET'), res)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.deepEqual(res.body.state.domains, ['google.com', 'example.com'])

  res = fakeResponse()
  await routes.get(PROXY_ROUTE)(fakeRequest('POST', { url: 'socks5://127.0.0.1:10808', username: 'alice' }), res)
  assert.equal(res.status, 200)
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: undefined }])

  res = fakeResponse()
  await routes.get(PROXY_ROUTE)(fakeRequest('POST', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: '' }), res)
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: '' }])

  res = fakeResponse()
  await routes.get(REVEAL_ROUTE)(fakeRequest('POST', {}), res)
  assert.equal(res.status, 200)
  assert.equal(res.body.password, 'secret')

  res = fakeResponse()
  await routes.get(ADD_DOMAIN_ROUTE)(fakeRequest('POST', { domain: 'bad' }), res)
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.match(res.body.message, /域名格式不对/)

  res = fakeResponse()
  await routes.get(STATE_ROUTE)(fakeRequest('POST', {}), res)
  assert.equal(res.status, 405)
  assert.equal(res.body.ok, false)
})

test('dsh-go panel view, data, and actions use the same service', async () => {
  const service = fakeService()
  let panel
  const ctx = {
    inject(services, callback) {
      return callback({
        dshGo: {
          panel(id, def) {
            panel = { id, def }
          },
        },
      })
    },
  }
  registerDshGoPanel(ctx, service)
  assert.equal(panel.id, PANEL_ID)

  const view = panel.def.view({}, { locale: 'zh-CN' })
  assert.equal(view.v, 2)
  assert.equal(view.type, 'stack')
  assert.equal(view.children.some((child) => child.type === 'form'), true)

  const emitted = []
  const cancel = panel.def.data({}, (data) => emitted.push(data), { locale: 'zh-CN' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(emitted.length >= 1, true)
  const data = emitted.at(-1)
  assert.equal(data.url, 'socks5://127.0.0.1:10808')
  assert.equal(data.username, 'alice')
  assert.equal(data.password, PASSWORD_MASK)
  assert.equal(data.passwordLocked, true)
  assert.deepEqual(data.domainItems.map((item) => item.title), ['google.com', 'example.com'])
  assert.equal(data.domainItems[0].action.id, 'remove-domain')
  assert.deepEqual(data.domainItems[0].action.args, { domain: 'google.com' })

  let result = await panel.def.actions['save-proxy']({}, {
    locale: 'zh-CN',
    value: { url: 'socks5://127.0.0.1:10808', username: 'alice', password: PASSWORD_MASK },
  })
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: undefined }])
  assert.equal(result.patch.passwordLocked, true)

  await panel.def.actions['save-proxy']({}, {
    locale: 'zh-CN',
    value: { url: 'socks5://127.0.0.1:10808', username: 'alice', password: 'newpass' },
  })
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: 'newpass' }])

  await panel.def.actions['save-proxy']({}, {
    locale: 'zh-CN',
    value: { url: 'socks5://127.0.0.1:10808', username: 'alice', password: '' },
  })
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: '' }])

  result = await panel.def.actions['reveal-password']({}, { locale: 'zh-CN' })
  assert.equal(result.patch.password, 'secret')
  assert.equal(result.patch.passwordLocked, false)

  result = await panel.def.actions['clear-password']({}, { locale: 'zh-CN' })
  assert.deepEqual(service.calls.at(-1), ['setProxy', { url: 'socks5://127.0.0.1:10808', username: 'alice', password: '' }])
  assert.equal(result.patch.password, PASSWORD_MASK)
  assert.equal(result.patch.passwordLocked, true)

  result = await panel.def.actions['add-domain']({}, { locale: 'zh-CN', value: { newDomain: 'new.example' } })
  assert.deepEqual(service.calls.at(-1), ['addDomain', 'new.example'])
  assert.equal(result.patch.notice.length > 0, true)

  result = await panel.def.actions['add-domain']({}, { locale: 'zh-CN', value: { newDomain: 'bad' } })
  assert.match(result.patch.error, /域名格式不对/)
  assert.equal(result.patch.newDomain, 'bad')

  result = await panel.def.actions['remove-domain']({}, { locale: 'zh-CN', value: { domain: 'example.com' } })
  assert.deepEqual(service.calls.at(-1), ['removeDomain', 'example.com'])

  cancel()
})
