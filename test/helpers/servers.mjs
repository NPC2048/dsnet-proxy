/**
 * Small local servers and protocol mock proxies for transport tests.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function trackSockets(server) {
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  return async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

export async function startHttpServer(body = 'hello from local target') {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end(body)
  })
  const close = trackSockets(server)
  const port = await listen(server)
  return { port, close }
}

export async function startTlsServer(body = 'hello over tls') {
  const dir = mkdtempSync(join(tmpdir(), 'dsnet-proxy-tls-'))
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    '-days', '2', '-subj', '/CN=www.google.test',
    '-addext', 'subjectAltName=DNS:www.google.test,DNS:www.github.test,DNS:www.chatgpt.test',
  ], { stdio: 'ignore' })
  const key = readFileSync(join(dir, 'key.pem'))
  const cert = readFileSync(join(dir, 'cert.pem'))
  const server = https.createServer({ key, cert }, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end(body)
  })
  const closeServer = trackSockets(server)
  const port = await listen(server)
  return {
    port,
    ca: cert,
    async close() {
      await closeServer()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function parseHeaders(text) {
  const lines = text.split('\r\n')
  const requestLine = lines[0] ?? ''
  const headers = new Map()
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  return { requestLine, headers }
}

/**
 * Minimal HTTP forward proxy: CONNECT (tunnelled) and absolute-URI forwarding
 * (plain HTTP via undici's ProxyAgent). All targets are mapped to the local
 * target server, so DNS for the requested hostname never has to work locally.
 */
export async function startMockHttpProxy({ targetPort, username, password } = {}) {
  const requests = []
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        if (buffer.length > 64 * 1024) socket.destroy()
        return
      }
      socket.off('data', onData)
      const { requestLine, headers } = parseHeaders(buffer.subarray(0, headerEnd).toString('latin1'))
      const rest = buffer.subarray(headerEnd + 4)
      const [method, target] = requestLine.split(' ')
      requests.push({ method, target, headers })

      if (username !== undefined) {
        const expected = `Basic ${Buffer.from(`${username}:${password ?? ''}`).toString('base64')}`
        if (headers.get('proxy-authorization') !== expected) {
          socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
          return
        }
      }

      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        if (method === 'CONNECT') {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        } else {
          let path = '/'
          try {
            const url = new URL(target)
            path = `${url.pathname}${url.search}`
          } catch {
            // Keep the original target as a path fallback.
          }
          const forwarded = [...headers.entries()]
            .filter(([name]) => !name.startsWith('proxy-'))
            .map(([name, value]) => `${name}: ${value}`)
            .join('\r\n')
          upstream.write(`${method} ${path} HTTP/1.1\r\n${forwarded}\r\n\r\n`)
        }
        if (rest.length > 0) upstream.write(rest)
        socket.pipe(upstream)
        upstream.pipe(socket)
      })
      upstream.on('error', () => {
        if (method === 'CONNECT') socket.destroy()
        else socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      })
      socket.on('close', () => upstream.destroy())
    }
    socket.on('data', onData)
  })
  const close = trackSockets(server)
  const port = await listen(server)
  return { port, requests, close }
}

/**
 * Minimal SOCKS5 proxy (no-auth and RFC 1929 username/password), mapping every
 * CONNECT target to the local target server.
 */
export async function startMockSocks5Proxy({ targetPort, username, password } = {}) {
  const requests = []
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    let state = 'greeting'

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      advance()
    }

    const advance = () => {
      for (;;) {
        if (state === 'greeting') {
          if (buffer.length < 2) return
          const version = buffer[0]
          const count = buffer[1]
          if (buffer.length < 2 + count) return
          const methods = [...buffer.subarray(2, 2 + count)]
          buffer = buffer.subarray(2 + count)
          if (version !== 0x05) {
            socket.destroy()
            return
          }
          let selected = 0xff
          if (username !== undefined) {
            if (methods.includes(0x02)) selected = 0x02
          } else if (methods.includes(0x00)) {
            selected = 0x00
          }
          socket.write(Buffer.from([0x05, selected]))
          if (selected === 0xff) {
            socket.end()
            return
          }
          state = selected === 0x02 ? 'auth' : 'connect'
          continue
        }
        if (state === 'auth') {
          if (buffer.length < 2) return
          const ulen = buffer[1]
          if (buffer.length < 2 + ulen + 1) return
          const plen = buffer[2 + ulen]
          if (buffer.length < 2 + ulen + 1 + plen) return
          const authVersion = buffer[0]
          const user = buffer.subarray(2, 2 + ulen).toString('utf8')
          const pass = buffer.subarray(2 + ulen + 1, 2 + ulen + 1 + plen).toString('utf8')
          buffer = buffer.subarray(2 + ulen + 1 + plen)
          if (authVersion === 0x01 && user === username && pass === (password ?? '')) {
            socket.write(Buffer.from([0x01, 0x00]))
            state = 'connect'
            continue
          }
          socket.end(Buffer.from([0x01, 0x01]))
          return
        }
        if (state === 'connect') {
          if (buffer.length < 4) return
          if (buffer[0] !== 0x05) {
            socket.destroy()
            return
          }
          const type = buffer[3]
          let offset = 4
          let host
          if (type === 0x01) {
            if (buffer.length < offset + 4 + 2) return
            host = [...buffer.subarray(offset, offset + 4)].join('.')
            offset += 4
          } else if (type === 0x04) {
            if (buffer.length < offset + 16 + 2) return
            const groups = []
            for (let index = 0; index < 8; index++) {
              groups.push(buffer.readUInt16BE(offset + index * 2).toString(16))
            }
            host = groups.join(':')
            offset += 16
          } else if (type === 0x03) {
            if (buffer.length < offset + 1) return
            const length = buffer[offset]
            if (buffer.length < offset + 1 + length + 2) return
            host = buffer.subarray(offset + 1, offset + 1 + length).toString('utf8')
            offset += 1 + length
          } else {
            socket.destroy()
            return
          }
          const port = buffer.readUInt16BE(offset)
          offset += 2
          const rest = buffer.subarray(offset)
          buffer = Buffer.alloc(0)
          requests.push({ host, port })
          socket.off('data', onData)
          const upstream = net.connect(targetPort, '127.0.0.1', () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            if (rest.length > 0) upstream.write(rest)
            socket.pipe(upstream)
            upstream.pipe(socket)
          })
          upstream.on('error', () => socket.destroy())
          socket.on('close', () => upstream.destroy())
          state = 'piping'
          return
        }
        return
      }
    }
    socket.on('data', onData)
  })
  const close = trackSockets(server)
  const port = await listen(server)
  return { port, requests, close }
}

export async function closedPort() {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise((resolve) => server.close(() => resolve()))
  return port
}
