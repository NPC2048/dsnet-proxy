import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import { promisify } from 'node:util'
import test from 'node:test'
import { startSubprocessProxy } from '../src/filter-proxy.js'
import { createRouter } from '../src/router.js'
import {
  installSubprocessProxyEnv,
  SUBPROCESS_NO_PROXY,
  SUBPROCESS_PROXY_ENV_NAMES,
} from '../src/subprocess-env.js'
import {
  closedPort,
  startHttpServer,
  startMockHttpProxy,
  startMockSocks5Proxy,
} from './helpers/servers.mjs'

const execFileAsync = promisify(execFile)

function connectThroughFilter(filterPort, authority) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: filterPort,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority },
    })
    const onConnect = (response, socket, head) => {
      request.off('response', onResponse)
      resolve({ status: response.statusCode, socket, head })
    }
    const onResponse = (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body, socket: null }))
    }
    request.once('connect', onConnect)
    request.once('response', onResponse)
    request.once('error', reject)
    request.end()
  })
}

function exchangeOverSocket(socket, requestText) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('tunnel response timed out')), 5_000)
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => { output += chunk })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(output)
    })
    socket.write(requestText)
  })
}

function proxyRequest(filterPort, absoluteUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: filterPort,
      method: 'GET',
      path: absoluteUrl,
      headers: { host: new URL(absoluteUrl).host, connection: 'close', ...headers },
    }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', reject)
    request.end()
  })
}

function rawConnect(filterPort, authority) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: filterPort })
    let output = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('raw CONNECT timed out'))
    }, 5_000)
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => { output += chunk })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('close', () => {
      clearTimeout(timer)
      resolve(output)
    })
    socket.on('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
    })
  })
}

test('subprocess env overlay points children at the local proxy and restores exactly', () => {
  const saved = new Map(SUBPROCESS_PROXY_ENV_NAMES.map((name) => [
    name,
    Object.hasOwn(process.env, name) ? process.env[name] : undefined,
  ]))
  try {
    process.env.HTTP_PROXY = 'http://old.invalid:1'
    process.env.http_proxy = 'http://old.invalid:2'
    process.env.HTTPS_PROXY = 'http://old.invalid:3'
    process.env.ALL_PROXY = 'socks5://old.invalid:4'
    process.env.all_proxy = 'socks5://old.invalid:5'
    process.env.NO_PROXY = 'example.invalid'
    process.env.NODE_USE_ENV_PROXY = '0'
    const restore = installSubprocessProxyEnv('http://127.0.0.1:43210')
    for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
      assert.equal(process.env[name], 'http://127.0.0.1:43210', name)
    }
    for (const name of ['NO_PROXY', 'no_proxy']) {
      assert.equal(process.env[name], SUBPROCESS_NO_PROXY, name)
    }
    assert.equal(Object.hasOwn(process.env, 'ALL_PROXY'), false)
    assert.equal(Object.hasOwn(process.env, 'all_proxy'), false)
    assert.equal(process.env.NODE_USE_ENV_PROXY, '1')
    restore()
    assert.equal(process.env.HTTP_PROXY, 'http://old.invalid:1')
    assert.equal(process.env.http_proxy, 'http://old.invalid:2')
    assert.equal(process.env.HTTPS_PROXY, 'http://old.invalid:3')
    assert.equal(process.env.ALL_PROXY, 'socks5://old.invalid:4')
    assert.equal(process.env.all_proxy, 'socks5://old.invalid:5')
    assert.equal(process.env.NO_PROXY, 'example.invalid')
    assert.equal(process.env.NODE_USE_ENV_PROXY, '0')
    restore()
    assert.equal(process.env.HTTP_PROXY, 'http://old.invalid:1')
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  }
})

test('filter proxy tunnels a routed CONNECT hostname and sends it to the upstream proxy', async () => {
  const target = await startHttpServer('tunnel works')
  const upstream = await startMockSocks5Proxy({ targetPort: target.port })
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://127.0.0.1:${upstream.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const filter = await startSubprocessProxy(router, { timeoutMs: 5_000 })
  try {
    const tunnel = await connectThroughFilter(filter.port, `www.google.test:${target.port}`)
    assert.equal(tunnel.status, 200)
    const raw = await exchangeOverSocket(
      tunnel.socket,
      `GET /through-connect HTTP/1.1\r\nHost: www.google.test:${target.port}\r\nConnection: close\r\n\r\n`,
    )
    assert.match(raw, /^HTTP\/1\.1 200 /)
    assert.match(raw, /tunnel works/)
    assert.deepEqual(upstream.requests, [{ host: 'www.google.test', port: target.port }])

    // Loopback stays direct through the filter, regardless of the proxy rule.
    const direct = await connectThroughFilter(filter.port, `127.0.0.1:${target.port}`)
    assert.equal(direct.status, 200)
    const directRaw = await exchangeOverSocket(
      direct.socket,
      `GET /loop HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
    )
    assert.match(directRaw, /tunnel works/)
    assert.equal(upstream.requests.length, 1)
  } finally {
    await filter.close({ force: true })
    await upstream.close()
    await target.close()
  }
})

test('filter proxy forwards absolute-URI HTTP requests through the selected upstream', async () => {
  const target = await startHttpServer('forwarded body')
  const upstream = await startMockHttpProxy({ targetPort: target.port })
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `http://127.0.0.1:${upstream.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const filter = await startSubprocessProxy(router, { timeoutMs: 5_000 })
  try {
    const proxied = await proxyRequest(
      filter.port,
      `http://www.google.test:${target.port}/forwarded?x=1`,
    )
    assert.equal(proxied.status, 200)
    assert.equal(proxied.body, 'forwarded body')
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0].method, 'CONNECT')
    assert.equal(upstream.requests[0].target, `www.google.test:${target.port}`)

    const direct = await proxyRequest(filter.port, `http://127.0.0.1:${target.port}/direct`)
    assert.equal(direct.status, 200)
    assert.equal(direct.body, 'forwarded body')
    assert.equal(upstream.requests.length, 1)
  } finally {
    await filter.close({ force: true })
    await upstream.close()
    await target.close()
  }
})

test('a spawned Node process inherits the proxy env and its request follows the rules', async () => {
  const target = await startHttpServer('child routed via filter')
  const upstream = await startMockSocks5Proxy({ targetPort: target.port })
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://127.0.0.1:${upstream.port}` },
    rules: [{ domains: ['google.test'] }],
  })
  const filter = await startSubprocessProxy(router, { timeoutMs: 5_000 })
  const restore = installSubprocessProxyEnv(filter.url)
  try {
    const script = (url) => `
      fetch(${JSON.stringify(url)})
        .then((response) => response.text())
        .then((text) => { process.stdout.write(text); })
        .catch((error) => { console.error(error.cause?.message || error.message); process.exit(1); })
    `
    const routed = await execFileAsync(process.execPath, [
      '-e',
      script(`http://www.google.test:${target.port}/child`),
    ], { env: { ...process.env }, timeout: 15_000 })
    assert.equal(routed.stdout, 'child routed via filter')
    assert.deepEqual(upstream.requests, [{ host: 'www.google.test', port: target.port }])

    const direct = await execFileAsync(process.execPath, [
      '-e',
      script(`http://127.0.0.1:${target.port}/child-local`),
    ], { env: { ...process.env }, timeout: 15_000 })
    assert.equal(direct.stdout, 'child routed via filter')
    assert.equal(upstream.requests.length, 1)
  } finally {
    restore()
    await filter.close({ force: true })
    await upstream.close()
    await target.close()
  }
})

test('filter proxy returns 502 for a failed routed proxy without leaking credentials', async () => {
  const target = await startHttpServer('should not be reached')
  const dead = await closedPort()
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: `socks5://alice:top-secret@127.0.0.1:${dead}` },
    rules: [{ domains: ['google.test'] }],
  })
  const filter = await startSubprocessProxy(router, { timeoutMs: 3_000 })
  try {
    const reply = await rawConnect(filter.port, `www.google.test:${target.port}`)
    assert.match(reply, /^HTTP\/1\.1 502 Bad Gateway\r\n/)
    assert.match(reply, new RegExp(`www\\.google\\.test:${target.port} -> proxy "p"`))
    assert.doesNotMatch(reply, /alice|top-secret/)
  } finally {
    await filter.close({ force: true })
    await target.close()
  }
})
