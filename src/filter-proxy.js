/**
 * Loopback HTTP proxy used by child processes.
 *
 * Child processes receive HTTP(S)_PROXY pointing here. For every CONNECT or
 * absolute-URI HTTP request, this proxy applies the same router as the Host
 * transports: a matching domain/IP goes through the selected configured proxy
 * (HTTP CONNECT or SOCKS5), an unmatched target connects directly, and
 * loopback/unspecified/proxy-endpoint addresses always connect directly.
 */

import http from 'node:http'
import net from 'node:net'
import { normalizeHost } from './ip.js'
import { establishProxyTunnel } from './tunnel.js'

const DEFAULT_TIMEOUT_MS = 30_000
const BIND_HOST = '127.0.0.1'

function safeMessage(error) {
  if (error instanceof Error && error.message !== '') return error.message.replace(/[\r\n]+/g, ' ')
  return String(error).replace(/[\r\n]+/g, ' ')
}

function displayTarget(host, port) {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

function connectDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('connect', onConnect)
      socket.off('error', onError)
      if (error !== null) {
        socket.destroy()
        reject(error)
        return
      }
      socket.setNoDelay(true)
      resolve(socket)
    }
    const onConnect = () => finish(null)
    const onError = (error) => finish(error)
    const timer = setTimeout(() => finish(new Error(`connection timed out after ${timeoutMs} ms`)), timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

async function connectRoute(router, host, port, timeoutMs) {
  const route = router.routeHostname(host)
  if (route.kind === 'proxy') {
    return await establishProxyTunnel(route.proxy, host, port, { timeoutMs })
  }
  try {
    return await connectDirect(host, port, timeoutMs)
  } catch (error) {
    const wrapped = new Error(
      `dsnet-proxy: ${displayTarget(host, port)} -> direct: ${safeMessage(error)}`,
      { cause: error },
    )
    if (typeof error?.code === 'string') wrapped.code = error.code
    throw wrapped
  }
}

function parseConnectTarget(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  let hostText
  let portText
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']')
    if (close === -1 || raw[close + 1] !== ':') return null
    hostText = raw.slice(1, close)
    portText = raw.slice(close + 2)
  } else {
    const colon = raw.lastIndexOf(':')
    if (colon === -1) return null
    hostText = raw.slice(0, colon)
    portText = raw.slice(colon + 1)
    if (hostText.includes(':')) return null
  }
  if (!/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  const host = normalizeHost(hostText)
  if (host.kind === 'empty') return null
  return { host: host.host, port }
}

class SingleSocketAgent extends http.Agent {
  constructor(socket) {
    super({ keepAlive: false })
    this.socket = socket
  }

  createConnection() {
    const socket = this.socket
    this.socket = null
    return socket
  }
}

function respondText(response, statusCode, message) {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const body = `${message.replace(/[\r\n]+/g, ' ')}\n`
  response.writeHead(statusCode, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'connection': 'close',
  })
  response.end(body)
}

function endSocketWithGatewayError(socket, message) {
  if (socket.destroyed) return
  const body = `${message.replace(/[\r\n]+/g, ' ')}\n`
  try {
    socket.end(
      `HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n`
      + `Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
  } catch {
    socket.destroy()
  }
}

function handleConnect(router, request, clientSocket, head, timeoutMs) {
  const quiet = () => {}
  clientSocket.on('error', quiet)
  request.on('error', quiet)
  const target = parseConnectTarget(request.url)
  if (target === null) {
    endSocketWithGatewayError(clientSocket, 'dsnet-proxy: invalid CONNECT target')
    return
  }
  void connectRoute(router, target.host, target.port, timeoutMs).then(
    (upstream) => {
      if (clientSocket.destroyed) {
        upstream.destroy()
        return
      }
      upstream.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upstream.destroy())
      upstream.on('close', (hadError) => {
        if (hadError) clientSocket.destroy()
      })
      clientSocket.on('close', () => upstream.destroy())
      try {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        clientSocket.pipe(upstream)
        upstream.pipe(clientSocket)
      } catch {
        upstream.destroy()
        clientSocket.destroy()
      }
    },
    (error) => {
      endSocketWithGatewayError(clientSocket, safeMessage(error))
    },
  )
}

async function handleForwardRequest(router, request, response, timeoutMs) {
  request.on('error', () => {})
  response.on('error', () => {})
  let url
  try {
    url = new URL(request.url)
  } catch {
    respondText(response, 400, 'dsnet-proxy: expected an absolute proxy request URL')
    return
  }
  if (url.protocol !== 'http:') {
    respondText(response, 400, 'dsnet-proxy: use CONNECT for non-HTTP proxy targets')
    return
  }
  const hostInfo = normalizeHost(url.hostname)
  if (hostInfo.kind === 'empty') {
    respondText(response, 400, 'dsnet-proxy: request URL has no host')
    return
  }
  const port = url.port === '' ? 80 : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    respondText(response, 400, 'dsnet-proxy: request URL has an invalid port')
    return
  }

  let socket
  try {
    socket = await connectRoute(router, hostInfo.host, port, timeoutMs)
  } catch (error) {
    respondText(response, 502, safeMessage(error))
    return
  }
  if (request.destroyed || response.destroyed) {
    socket.destroy()
    return
  }

  const headers = { ...request.headers }
  delete headers['proxy-authorization']
  delete headers['proxy-connection']
  delete headers.connection
  delete headers.expect
  if (headers.host === undefined) headers.host = url.host
  headers.connection = 'close'

  const agent = new SingleSocketAgent(socket)
  let upstream
  try {
    upstream = http.request({
      agent,
      host: hostInfo.host,
      port,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers,
    })
  } catch (error) {
    socket.destroy()
    respondText(response, 502, safeMessage(error))
    return
  }

  let finished = false
  const destroyBoth = () => {
    if (finished) return
    finished = true
    agent.destroy()
    if (!upstream.destroyed) upstream.destroy()
    if (!socket.destroyed) socket.destroy()
  }
  request.on('aborted', destroyBoth)
  request.on('error', destroyBoth)
  response.on('close', () => {
    if (!response.writableEnded) destroyBoth()
  })
  upstream.on('error', (error) => {
    if (!response.headersSent) respondText(response, 502, safeMessage(error))
    else response.destroy()
  })
  upstream.on('response', (upstreamResponse) => {
    finished = true
    if (response.destroyed) {
      upstreamResponse.destroy()
      return
    }
    upstreamResponse.on('error', () => response.destroy())
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
    upstreamResponse.pipe(response)
  })
  request.pipe(upstream)
}

/**
 * Start the loopback filtering proxy for child processes.
 * @param {object} router - routing engine from createRouter().
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ port: number, url: string, close: (options?: { force?: boolean }) => Promise<void> }>}
 */
export async function startSubprocessProxy(router, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const sockets = new Set()
  const server = http.createServer((request, response) => {
    void handleForwardRequest(router, request, response, timeoutMs).catch((error) => {
      respondText(response, 502, safeMessage(error))
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('connect', (request, socket, head) => {
    handleConnect(router, request, socket, head, timeoutMs)
  })
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    else socket.destroy()
  })
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(0, BIND_HOST)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('dsnet-proxy: subprocess proxy did not bind a TCP port')
  }
  const port = address.port
  return {
    port,
    url: `http://${BIND_HOST}:${port}`,
    close(closeOptions = {}) {
      if (closeOptions.force === true) {
        for (const socket of sockets) socket.destroy()
      }
      const closed = new Promise((resolve) => {
        server.close(() => resolve())
      })
      server.closeIdleConnections?.()
      return closed
    },
  }
}
