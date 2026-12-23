import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import { getGlobalDispatcher } from 'undici'
import test from 'node:test'
import { installNodeRouting } from '../src/agents.js'
import { installUndiciRouting } from '../src/dispatcher.js'
import { createRouter } from '../src/router.js'
import {
  closedPort,
  startHttpServer,
  startMockHttpProxy,
  startMockSocks5Proxy,
  startTlsServer,
} from './helpers/servers.mjs'

function requestWith(module, url, options = {}) {
  return new Promise((resolve, reject) => {
    const request = module.get(url, { timeout: 10_000, ...options }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('timeout', () => request.destroy(new Error('request timed out')))
    request.on('error', reject)
  })
}

async function startDelayedServer() {
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  const server = http.createServer((request, response) => {
    startedResolve()
    void release.then(() => response.end('finished on old route'))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    started,
    release: () => releaseResolve(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

test('node:http reaches a routed domain through an authenticated HTTP CONNECT proxy', async (t) => {
  const target = await startHttpServer('hello over http proxy')
  const proxy = await startMockHttpProxy({ targetPort: target.port, username: 'alice', password: 'p@ss word' })
  t.after(async () => { await proxy.close(); await target.close() })

  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `http://alice:p%40ss%20word@127.0.0.1:${proxy.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const routing = installNodeRouting(router)
  t.after(() => routing.dispose())

  const response = await requestWith(http, `http://www.google.test:${target.port}/hello`)
  assert.equal(response.status, 200)
  assert.equal(response.body, 'hello over http proxy')
  assert.equal(proxy.requests.length, 1)
  assert.equal(proxy.requests[0].method, 'CONNECT')
  assert.equal(proxy.requests[0].target, `www.google.test:${target.port}`)
  assert.match(proxy.requests[0].headers.get('proxy-authorization') ?? '', /^Basic /)
})

test('node:https reaches a routed TLS domain through an authenticated SOCKS5 proxy', async (t) => {
  const target = await startTlsServer('hello over socks5')
  const proxy = await startMockSocks5Proxy({ targetPort: target.port, username: 'bob', password: 's3cret' })
  t.after(async () => { await proxy.close(); await target.close() })

  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://bob:s3cret@127.0.0.1:${proxy.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const routing = installNodeRouting(router)
  t.after(() => routing.dispose())

  const response = await requestWith(
    https,
    `https://www.google.test:${target.port}/secure`,
    { ca: target.ca },
  )
  assert.equal(response.status, 200)
  assert.equal(response.body, 'hello over socks5')
  assert.deepEqual(proxy.requests, [{ host: 'www.google.test', port: target.port }])
})

test('undici global fetch uses the installed dispatcher for SOCKS5 and HTTP proxies', async (t) => {
  const target = await startHttpServer('hello dispatcher')
  const socks = await startMockSocks5Proxy({ targetPort: target.port })
  const httpProxy = await startMockHttpProxy({ targetPort: target.port, username: 'user', password: 'pw' })
  t.after(async () => { await socks.close(); await httpProxy.close(); await target.close() })

  for (const [label, proxyUrl, assertion] of [
    ['socks5', `socks5://127.0.0.1:${socks.port}`, () => {
      assert.deepEqual(socks.requests, [{ host: 'www.google.test', port: target.port }])
    }],
    ['http', `http://user:pw@127.0.0.1:${httpProxy.port}`, () => {
      assert.equal(httpProxy.requests.at(-1)?.method, 'GET')
      assert.equal(httpProxy.requests.at(-1)?.target, `http://www.google.test:${target.port}/fetch`)
    }],
  ]) {
    const router = createRouter({
      defaultProxy: 'p',
      proxies: { p: proxyUrl },
      rules: [{ domains: ['google.test'] }],
    })
    const dispatcher = installUndiciRouting(router)
    try {
      const response = await fetch(`http://www.google.test:${target.port}/fetch`)
      assert.equal(response.status, 200, label)
      assert.equal(await response.text(), 'hello dispatcher', label)
      assertion()
    } finally {
      dispatcher.dispose()
    }
  }
})

test('proxy failure fails the request without direct fallback and names target and proxy', async (t) => {
  const dead = await closedPort()
  const target = await startHttpServer()
  t.after(() => target.close())
  const proxyUrl = `socks5://alice:top-secret@127.0.0.1:${dead}`
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: proxyUrl },
    rules: [{ domains: ['google.test'] }],
  })

  const nodeRouting = installNodeRouting(router)
  try {
    await assert.rejects(
      requestWith(http, `http://www.google.test:${target.port}/`),
      (error) => {
        assert.match(error.message, new RegExp(`dsnet-proxy: www\\.google\\.test:${target.port} -> proxy "p"`))
        assert.doesNotMatch(error.message, /top-secret|alice/)
        assert.equal(error.code, 'ECONNREFUSED')
        return true
      },
    )
  } finally {
    nodeRouting.dispose()
  }

  const dispatcher = installUndiciRouting(router)
  try {
    await assert.rejects(
      fetch(`http://www.google.test:${target.port}/`),
      (error) => {
        const cause = error.cause
        assert.ok(cause instanceof Error)
        assert.match(cause.message, new RegExp(`dsnet-proxy: www\\.google\\.test:${target.port} -> proxy "p"`))
        assert.doesNotMatch(cause.message, /top-secret|alice/)
        assert.equal(cause.code, 'ECONNREFUSED')
        return true
      },
    )
  } finally {
    dispatcher.dispose()
  }
})

test('loopback is forced direct even when a rule matches and the proxy is dead', async (t) => {
  const target = await startHttpServer('loopback is direct')
  t.after(() => target.close())
  const dead = await closedPort()
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `http://127.0.0.1:${dead}` },
    rules: [
      { domains: ['localhost'], proxy: 'p' },
      { ips: ['127.0.0.0/8'], proxy: 'p' },
    ],
  })

  const nodeRouting = installNodeRouting(router)
  try {
    const response = await requestWith(http, `http://127.0.0.1:${target.port}/`)
    assert.equal(response.body, 'loopback is direct')
  } finally {
    nodeRouting.dispose()
  }

  const dispatcher = installUndiciRouting(router)
  try {
    const response = await fetch(`http://127.0.0.1:${target.port}/`)
    assert.equal(await response.text(), 'loopback is direct')
  } finally {
    dispatcher.dispose()
  }
})

test('disposing restores the previous Node agents and undici dispatcher', () => {
  const previousHttpAgent = http.globalAgent
  const previousHttpsAgent = https.globalAgent
  const previousDispatcher = getGlobalDispatcher()
  const router = createRouter({ defaultProxy: 'p', proxies: { p: 'http://127.0.0.1:1' }, rules: [] })

  const nodeRouting = installNodeRouting(router)
  const dispatcher = installUndiciRouting(router)
  assert.notEqual(http.globalAgent, previousHttpAgent)
  assert.notEqual(https.globalAgent, previousHttpsAgent)
  assert.notEqual(getGlobalDispatcher(), previousDispatcher)

  dispatcher.dispose()
  nodeRouting.dispose()
  assert.equal(getGlobalDispatcher(), previousDispatcher)
  assert.equal(http.globalAgent, previousHttpAgent)
  assert.equal(https.globalAgent, previousHttpsAgent)
})

test('in-flight requests finish on the old route after routing is disposed', async (t) => {
  const proxyTarget = await startDelayedServer()
  const proxy = await startMockSocks5Proxy({ targetPort: proxyTarget.port })
  t.after(async () => {
    await proxy.close()
    await proxyTarget.close()
  })
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://127.0.0.1:${proxy.port}` },
    rules: [{ domains: ['google.test'] }],
  })

  const nodeRouting = installNodeRouting(router)
  const nodeRequest = requestWith(http, `http://www.google.test:${proxyTarget.port}/node`)
  await proxyTarget.started
  nodeRouting.dispose()
  proxyTarget.release()
  const nodeResponse = await nodeRequest
  assert.equal(nodeResponse.body, 'finished on old route')

  // The delayed HTTP server finishes every request on release; wait for its
  // close before reusing it through the dispatcher path.
  const dispatcherTarget = await startDelayedServer()
  t.after(() => dispatcherTarget.close())
  const dispatcherProxy = await startMockSocks5Proxy({ targetPort: dispatcherTarget.port })
  t.after(() => dispatcherProxy.close())
  const secondRouter = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://127.0.0.1:${dispatcherProxy.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const dispatcher = installUndiciRouting(secondRouter)
  const pendingFetch = fetch(`http://www.google.test:${dispatcherTarget.port}/fetch`)
  await dispatcherTarget.started
  dispatcher.dispose()
  dispatcherTarget.release()
  const response = await pendingFetch
  assert.equal(await response.text(), 'finished on old route')
})
