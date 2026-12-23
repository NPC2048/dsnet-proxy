/**
 * Establish an outbound tunnel through an HTTP(S) proxy (CONNECT) or a
 * SOCKS5 proxy. Target hostnames are handed to the proxy as-is so the proxy,
 * not the local resolver, resolves configured domains.
 */

import net from 'node:net'
import tls from 'node:tls'
import { ipToBuffer, parseIP, stripBrackets } from './ip.js'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_HEADER_BYTES = 16 * 1024

const SOCKS_REPLY_TEXT = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
}

/** Format `host:port`, wrapping IPv6 literals in brackets. */
function authority(host, port) {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

function endpointLabel(proxy) {
  return `${proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host}:${proxy.port}`
}

/**
 * Build an error that names the target and the selected proxy endpoint without
 * including proxy credentials.
 */
function proxyFailure(proxy, targetHost, targetPort, detail, cause) {
  const error = new Error(
    `dsnet-proxy: ${authority(targetHost, targetPort)} -> proxy "${proxy.name}" (${endpointLabel(proxy)}): ${detail}`,
  )
  error.name = 'ProxyRouteError'
  if (cause !== undefined) error.cause = cause
  if (cause !== null && typeof cause === 'object' && typeof cause.code === 'string') error.code = cause.code
  return error
}

/**
 * Paused-socket reader that keeps leftover bytes so they can be unshifted for
 * the next protocol layer (TLS or HTTP).
 */
class SocketReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.error = null
    this.ended = false
    this.waiting = null
    this.onError = (error) => {
      this.error = error
      this.wake()
    }
    this.onEnd = () => {
      this.ended = true
      this.wake()
    }
    this.onClose = () => {
      this.ended = true
      this.wake()
    }
    this.onReadable = () => this.wake()
    socket.on('error', this.onError)
    socket.on('end', this.onEnd)
    socket.on('close', this.onClose)
    socket.on('readable', this.onReadable)
    socket.pause()
  }

  wake() {
    const waiting = this.waiting
    if (waiting !== null) {
      this.waiting = null
      waiting()
    }
  }

  async fill() {
    for (;;) {
      if (this.error !== null) throw this.error
      const chunk = this.socket.read()
      if (chunk !== null) {
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
        return
      }
      if (this.ended) throw new Error('proxy closed the connection')
      await new Promise((resolve) => {
        this.waiting = resolve
      })
    }
  }

  async readExactly(count) {
    while (this.buffer.length < count) await this.fill()
    const output = this.buffer.subarray(0, count)
    this.buffer = this.buffer.subarray(count)
    return output
  }

  async readUntilHeaderEnd(limit = MAX_HEADER_BYTES) {
    for (;;) {
      const end = this.buffer.indexOf('\r\n\r\n')
      if (end !== -1) {
        const header = this.buffer.subarray(0, end).toString('latin1')
        this.buffer = this.buffer.subarray(end + 4)
        return header
      }
      if (this.buffer.length > limit) throw new Error('proxy response header is too large')
      await this.fill()
    }
  }

  dispose() {
    this.socket.off('error', this.onError)
    this.socket.off('end', this.onEnd)
    this.socket.off('close', this.onClose)
    this.socket.off('readable', this.onReadable)
    this.waiting = null
  }

  release() {
    this.dispose()
    if (this.buffer.length > 0) this.socket.unshift(this.buffer)
    this.buffer = Buffer.alloc(0)
    // Remain paused: the next consumer (TLS or ClientRequest) attaches its
    // own data listeners and resumes the stream.
    this.socket.pause()
  }
}

/** Open a TCP (or TLS for an https:// proxy) connection to the proxy endpoint. */
function openProxySocket(proxy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const useTls = proxy.protocol === 'https:'
    let socket
    let readyEvent
    try {
      if (useTls) {
        const options = { host: proxy.host, port: proxy.port }
        if (proxy.hostIP === null) options.servername = proxy.host
        socket = tls.connect(options)
        readyEvent = 'secureConnect'
      } else {
        socket = net.connect({ host: proxy.host, port: proxy.port })
        readyEvent = 'connect'
      }
    } catch (error) {
      reject(error)
      return
    }
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener(readyEvent, onReady)
      socket.removeListener('error', onError)
      if (error !== null) {
        socket.destroy()
        reject(error)
        return
      }
      socket.setNoDelay(true)
      resolve(socket)
    }
    const onReady = () => finish(null)
    const onError = (error) => finish(error)
    const timer = setTimeout(() => {
      finish(new Error(`connection to proxy timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    socket.once(readyEvent, onReady)
    socket.once('error', onError)
  })
}

function socksTarget(targetHost, targetPort) {
  const ip = parseIP(targetHost)
  const port = Buffer.allocUnsafe(2)
  port.writeUInt16BE(targetPort, 0)
  if (ip !== null) {
    return Buffer.concat([Buffer.from([ip.family === 4 ? 0x01 : 0x04]), ipToBuffer(ip), port])
  }
  const domain = Buffer.from(targetHost, 'utf8')
  if (domain.length === 0 || domain.length > 255) {
    throw new Error('target hostname is too long for SOCKS5')
  }
  return Buffer.concat([Buffer.from([0x03, domain.length]), domain, port])
}

async function socks5Connect(proxy, socket, reader, targetHost, targetPort) {
  const hasCredentials = proxy.username !== '' || proxy.password !== ''
  const methods = hasCredentials ? [0x00, 0x02] : [0x00]
  socket.write(Buffer.from([0x05, methods.length, ...methods]))
  const greeting = await reader.readExactly(2)
  if (greeting[0] !== 0x05) throw new Error('SOCKS5 proxy replied with an invalid version')
  const method = greeting[1]
  if (method === 0xff) throw new Error('SOCKS5 proxy rejected all offered authentication methods')
  if (method === 0x02) {
    if (!hasCredentials) throw new Error('SOCKS5 proxy requires username/password authentication')
    const username = Buffer.from(proxy.username, 'utf8')
    const password = Buffer.from(proxy.password, 'utf8')
    socket.write(Buffer.concat([
      Buffer.from([0x01, username.length]),
      username,
      Buffer.from([password.length]),
      password,
    ]))
    const authReply = await reader.readExactly(2)
    if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
      throw new Error('SOCKS5 username/password authentication failed')
    }
  } else if (method !== 0x00) {
    throw new Error(`SOCKS5 proxy selected unsupported authentication method ${method}`)
  }

  const request = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), socksTarget(targetHost, targetPort)])
  socket.write(request)
  const reply = await reader.readExactly(4)
  if (reply[0] !== 0x05) throw new Error('SOCKS5 proxy replied with an invalid version')
  if (reply[1] !== 0x00) {
    throw new Error(`SOCKS5 connect failed: ${SOCKS_REPLY_TEXT[reply[1]] ?? `reply code ${reply[1]}`}`)
  }
  let remaining
  if (reply[3] === 0x01) remaining = 4 + 2
  else if (reply[3] === 0x04) remaining = 16 + 2
  else if (reply[3] === 0x03) {
    const length = (await reader.readExactly(1))[0]
    remaining = length + 2
  } else {
    throw new Error('SOCKS5 proxy replied with an invalid address type')
  }
  await reader.readExactly(remaining)
}

async function httpConnect(proxy, socket, reader, targetHost, targetPort) {
  const target = authority(targetHost, targetPort)
  let request = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n`
  if (proxy.authHeader !== null) request += `Proxy-Authorization: ${proxy.authHeader}\r\n`
  request += '\r\n'
  socket.write(request)
  const header = await reader.readUntilHeaderEnd()
  const statusLine = header.split('\r\n', 1)[0] ?? ''
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/.exec(statusLine)
  if (match === null) throw new Error('proxy returned an invalid CONNECT response')
  const status = Number(match[1])
  if (status < 200 || status >= 300) throw new Error(`proxy CONNECT failed with HTTP ${status}`)
}

/**
 * Open a tunnel to `targetHost:targetPort` through `proxy`.
 * @param {object} proxy - normalized proxy record from config.
 * @param {string} targetHost - hostname or IP literal (no brackets for IPv6).
 * @param {number} targetPort
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<import('node:net').Socket>}
 */
export async function establishProxyTunnel(proxy, targetHost, targetPort, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const host = stripBrackets(targetHost)
  let socket
  let reader
  try {
    socket = await openProxySocket(proxy, timeoutMs)
    reader = new SocketReader(socket)
    const timer = setTimeout(() => {
      socket.destroy(Object.assign(new Error(`proxy handshake timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    try {
      if (proxy.protocol === 'socks5:') {
        await socks5Connect(proxy, socket, reader, host, targetPort)
      } else {
        await httpConnect(proxy, socket, reader, host, targetPort)
      }
    } finally {
      clearTimeout(timer)
    }
    reader.release()
    return socket
  } catch (error) {
    if (reader !== undefined) reader.dispose()
    if (socket !== undefined && !socket.destroyed) socket.destroy()
    const detail = error instanceof Error && error.message !== '' ? error.message : String(error)
    throw proxyFailure(proxy, host, targetPort, detail, error)
  }
}
