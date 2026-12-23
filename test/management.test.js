import assert from 'node:assert/strict'
import test from 'node:test'
import { createManagementService } from '../src/management-service.js'
import {
  addDomainToConfig,
  buildEffectiveConfig,
  completeRawConfig,
  normalizeProxyUrlInput,
  planProxyUpdate,
  readDomains,
  removeDomainFromConfig,
  splitProxyEndpoint,
  PASSWORD_MASK,
  PASSWORD_REF,
  USERNAME_REF,
} from '../src/management.js'
import { parseConfig } from '../src/config.js'
import { DEFAULT_PROXIES, DEFAULT_PROXY_NAME, DEFAULT_RULES } from '../src/defaults.js'

function fakeHarness(initialRaw = null) {
  let raw = initialRaw
  let edits = 0
  let rebuilds = 0
  const stored = new Map()
  const credentials = {
    async resolve(ref) {
      const value = stored.get(ref)
      return value === undefined ? undefined : { value, source: 'store' }
    },
    async set(ref, value) {
      stored.set(ref, value)
    },
    async unset(ref) {
      stored.delete(ref)
    },
  }
  const editor = {
    async edit(entry, change) {
      edits += 1
      raw = change(raw ?? {}, {})
    },
  }
  const ctx = {
    fiber: { entry: {} },
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'configEditor') return editor
      return undefined
    },
  }
  const service = createManagementService({
    ctx,
    readRawConfig: () => completeRawConfig(raw ?? {}),
    rebuild: async () => {
      rebuilds += 1
    },
  })
  return {
    service,
    getRaw: () => raw,
    stored,
    stats: () => ({ edits, rebuilds }),
  }
}

function defaultDomains() {
  const seen = new Set()
  for (const rule of DEFAULT_RULES) for (const domain of rule.domains) seen.add(domain)
  return [...seen]
}

test('proxy URL input normalizes scheme, host, and port', () => {
  assert.equal(normalizeProxyUrlInput(' socks5://127.0.0.1:10808 '), 'socks5://127.0.0.1:10808')
  assert.equal(normalizeProxyUrlInput('socks5h://[::1]'), 'socks5://[::1]:1080')
  assert.equal(normalizeProxyUrlInput('http://proxy.example.com'), 'http://proxy.example.com:80')
  assert.equal(normalizeProxyUrlInput('https://proxy.example.com:8443'), 'https://proxy.example.com:8443')
  assert.throws(() => normalizeProxyUrlInput(''), /不能为空/)
  assert.throws(() => normalizeProxyUrlInput('ftp://127.0.0.1:21'), /只支持/)
  assert.throws(() => normalizeProxyUrlInput('http://user:pass@127.0.0.1:8080'), /不要写用户名或密码/)
  assert.throws(() => normalizeProxyUrlInput('http://127.0.0.1:8080/path'), /不能带路径/)
  assert.throws(() => normalizeProxyUrlInput('http://127.0.0.1:8080?x=1'), /不能带路径/)
})

test('stored proxy URL splits userinfo and preserves IPv6', () => {
  assert.deepEqual(splitProxyEndpoint('http://u%40x:p%3Aa@127.0.0.1:10809'), {
    url: 'http://127.0.0.1:10809',
    username: 'u@x',
    password: 'p:a',
  })
  assert.deepEqual(splitProxyEndpoint('socks5h://[::1]:1080'), {
    url: 'socks5://[::1]:1080',
    username: '',
    password: '',
  })
})

test('credentials merge into the default endpoint with stable percent-encoding', () => {
  const raw = completeRawConfig({
    defaultProxy: DEFAULT_PROXY_NAME,
    proxies: { [DEFAULT_PROXY_NAME]: 'socks5://127.0.0.1:10808' },
    rules: [{ domains: ['example.com'] }],
  })
  const effective = buildEffectiveConfig(raw, { username: 'u@x', password: 'p:a%s' })
  const parsed = parseConfig(effective)
  const endpoint = parsed.proxies.get(DEFAULT_PROXY_NAME)
  assert.equal(endpoint.username, 'u@x')
  assert.equal(endpoint.password, 'p:a%s')
  assert.equal(endpoint.host, '127.0.0.1')
  assert.equal(endpoint.port, 10808)
})

test('domain helpers normalize, deduplicate, and keep IP rules', () => {
  const raw = completeRawConfig({
    defaultProxy: 'p',
    proxies: { p: 'http://127.0.0.1:8080' },
    rules: [
      { domains: ['a.example.com'] },
      { domains: ['b.example.com'], ips: ['10.0.0.0/8'] },
      { ips: ['203.0.113.7'], proxy: 'p' },
    ],
  })
  const added = addDomainToConfig(raw, '*.New.Example.com.')
  assert.deepEqual(readDomains(added), ['a.example.com', 'new.example.com', 'b.example.com'])
  assert.throws(() => addDomainToConfig(added, 'new.example.com'), /已经在列表中/)
  assert.throws(() => addDomainToConfig(added, '203.0.113.7'), /域名格式不对/)

  const removed = removeDomainFromConfig(added, 'a.example.com')
  assert.deepEqual(removed.rules[0], { domains: ['new.example.com'], ips: [] })
  const droppedEmpty = removeDomainFromConfig(removed, 'new.example.com')
  assert.deepEqual(droppedEmpty.rules, [
    { domains: ['b.example.com'], ips: ['10.0.0.0/8'] },
    { domains: [], ips: ['203.0.113.7'], proxy: 'p' },
  ])
  const withoutB = removeDomainFromConfig(droppedEmpty, 'b.example.com')
  assert.deepEqual(withoutB.rules, [
    { domains: [], ips: ['10.0.0.0/8'] },
    { domains: [], ips: ['203.0.113.7'], proxy: 'p' },
  ])
  assert.throws(() => removeDomainFromConfig(withoutB, 'b.example.com'), /不在列表中/)
})

test('planProxyUpdate rejects password without username and validates the URL', () => {
  const raw = completeRawConfig()
  assert.throws(
    () => planProxyUpdate(raw, { url: 'socks5://127.0.0.1:10808', username: '', password: 'secret' }, { username: '', password: '' }),
    /用户名不能为空/,
  )
  assert.throws(
    () => planProxyUpdate(raw, { url: 'not a url', username: '', password: '' }, { username: '', password: '' }),
    /格式不对/,
  )
})

test('management service exposes the default endpoint and domains', async () => {
  const { service } = fakeHarness()
  const state = await service.getState()
  assert.equal(state.proxy.endpointName, 'socks5-local')
  assert.equal(state.proxy.url, DEFAULT_PROXIES['socks5-local'])
  assert.equal(state.proxy.username, '')
  assert.equal(state.proxy.passwordSet, false)
  assert.equal(state.proxy.mask, PASSWORD_MASK)
  assert.deepEqual(state.domains, defaultDomains())
})

test('management service adds and removes domains through config edits', async () => {
  const harness = fakeHarness()
  const notifications = []
  harness.service.subscribe(() => notifications.push('changed'))

  const added = await harness.service.addDomain(' Example.COM. ')
  assert.equal(added.domains.includes('example.com'), true)
  assert.equal(harness.stats().edits, 1)
  assert.equal(harness.stats().rebuilds, 1)
  assert.equal(notifications.length, 1)
  assert.equal(harness.getRaw().proxies[DEFAULT_PROXY_NAME] !== undefined, true)

  await assert.rejects(harness.service.addDomain('example.com'), /已经在列表中/)
  await assert.rejects(harness.service.addDomain('http://example.com'), /域名格式不对/)

  const removed = await harness.service.removeDomain('example.com')
  assert.equal(removed.domains.includes('example.com'), false)
  await assert.rejects(harness.service.removeDomain('example.com'), /不在列表中/)
})

test('management service stores proxy credentials outside the config', async () => {
  const harness = fakeHarness()
  let state = await harness.service.setProxy({
    url: 'http://127.0.0.1:10809',
    username: 'alice',
    password: 's3cret',
  })
  assert.equal(state.proxy.url, 'http://127.0.0.1:10809')
  assert.equal(state.proxy.username, 'alice')
  assert.equal(state.proxy.passwordSet, true)
  assert.equal(harness.getRaw().proxies['socks5-local'], 'http://127.0.0.1:10809')
  assert.equal(harness.stored.get(USERNAME_REF), 'alice')
  assert.equal(harness.stored.get(PASSWORD_REF), 's3cret')
  assert.equal(await harness.service.revealPassword(), 's3cret')

  state = await harness.service.setProxy({ url: 'http://127.0.0.1:10809', username: 'alice' })
  assert.equal(state.proxy.passwordSet, true)
  assert.equal(harness.stored.get(PASSWORD_REF), 's3cret')

  state = await harness.service.setProxy({ url: 'http://127.0.0.1:10809', username: 'alice', password: '' })
  assert.equal(state.proxy.passwordSet, false)
  assert.equal(harness.stored.has(PASSWORD_REF), false)

  await assert.rejects(
    harness.service.setProxy({ url: 'socks5://127.0.0.1:10808', username: '', password: 'x' }),
    /用户名不能为空/,
  )
  assert.equal(harness.stored.has(PASSWORD_REF), false)
})

test('management service migrates credentials embedded in an existing proxy URL', async () => {
  const harness = fakeHarness({
    defaultProxy: 'socks5-local',
    proxies: { 'socks5-local': 'http://bob:pw%40x@127.0.0.1:10808' },
    rules: [],
  })
  let state = await harness.service.getState()
  assert.equal(state.proxy.url, 'http://127.0.0.1:10808')
  assert.equal(state.proxy.username, 'bob')
  assert.equal(state.proxy.passwordSet, true)
  assert.equal(await harness.service.revealPassword(), 'pw@x')

  await harness.service.setProxy({ url: 'http://127.0.0.1:10808', username: 'bob' })
  assert.equal(harness.getRaw().proxies['socks5-local'], 'http://127.0.0.1:10808')
  assert.equal(harness.stored.get(USERNAME_REF), 'bob')
  assert.equal(harness.stored.get(PASSWORD_REF), 'pw@x')
  assert.equal(await harness.service.revealPassword(), 'pw@x')
})

test('an invalid proxy update writes neither config nor credentials', async () => {
  const harness = fakeHarness()
  await assert.rejects(
    harness.service.setProxy({ url: 'bad url', username: 'alice', password: 'secret' }),
    /格式不对/,
  )
  assert.equal(harness.stats().edits, 0)
  assert.equal(harness.stats().rebuilds, 0)
  assert.equal(harness.stored.size, 0)
})
