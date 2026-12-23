import assert from 'node:assert/strict'
import test from 'node:test'
import { Config } from '../index.js'
import { createRouter } from '../src/router.js'
import { DEFAULT_PROXIES, DEFAULT_RULES } from '../src/defaults.js'

function resolvedConfig(input = {}) {
  const config = Config(input)
  return {
    defaultProxy: config.defaultProxy.get(),
    proxies: config.proxies.get(),
    rules: config.rules.get(),
  }
}

test('default config matches the documented defaults', () => {
  const config = resolvedConfig()
  assert.equal(config.defaultProxy, 'socks5-local')
  assert.deepEqual(config.proxies, DEFAULT_PROXIES)
  assert.deepEqual(
    config.rules.map((rule) => rule.domains),
    DEFAULT_RULES.map((rule) => [...rule.domains]),
  )
  for (const rule of config.rules) assert.deepEqual(rule.ips, [])

  const router = createRouter(config)
  for (const host of [
    'google.com',
    'www.google.com',
    'generativelanguage.googleapis.com',
    'www.gstatic.com',
    'gemini.google.com',
    'deepmind.google',
    'ai.google.dev',
    'chatgpt.com',
    'api.openai.com',
    'cdn.oaistatic.com',
    'files.oaiusercontent.com',
    'github.com',
    'api.github.com',
    'raw.githubusercontent.com',
    'avatars.githubusercontent.com',
    'github.io',
    'gist.github.dev',
    'github.blog',
    'ghcr.io',
    'api.githubcopilot.com',
  ]) {
    const route = router.routeHostname(host)
    assert.equal(route.kind, 'proxy', host)
    assert.equal(route.proxyName, 'socks5-local', host)
  }
  for (const host of [
    'notgoogle.com',
    'google.com.evil.example',
    'evilgoogle.com',
    'notgithub.com',
    'github.com.evil.example',
    'openai.com.evil.example',
    'example.com',
    'youtube.com',
  ]) {
    assert.equal(router.routeHostname(host).kind, 'direct', host)
  }
})

test('domain matching ignores case and trailing dots and converts IDN', () => {
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: 'http://127.0.0.1:8080' },
    rules: [{ domains: ['ExAmPle.COM.', 'münchen.de', '*.google.com', '.github.com'] }],
  })
  assert.equal(router.routeHostname('WWW.EXAMPLE.com.').kind, 'proxy')
  assert.equal(router.routeHostname('xn--mnchen-3ya.de').kind, 'proxy')
  assert.equal(router.routeHostname('www.münchen.de').kind, 'proxy')
  assert.equal(router.routeHostname('www.google.com').kind, 'proxy')
  assert.equal(router.routeHostname('api.github.com').kind, 'proxy')
  assert.equal(router.routeHostname('notgoogle.com').kind, 'direct')
})

test('the most specific domain suffix wins; ties keep rule order', () => {
  const router = createRouter({
    defaultProxy: 'default',
    proxies: {
      default: 'http://127.0.0.1:1',
      broad: 'http://127.0.0.1:2',
      narrow: 'http://127.0.0.1:3',
      tie: 'http://127.0.0.1:4',
    },
    rules: [
      { domains: ['google.com'], proxy: 'broad' },
      { domains: ['accounts.google.com'], proxy: 'narrow' },
      { domains: ['google.com'], proxy: 'tie' },
    ],
  })
  assert.equal(router.routeHostname('www.google.com').proxyName, 'broad')
  assert.equal(router.routeHostname('accounts.google.com').proxyName, 'narrow')
  assert.equal(router.routeHostname('mail.accounts.google.com').proxyName, 'narrow')
  assert.equal(router.routeHostname('other.example').kind, 'direct')
})

test('a rule without proxy inherits defaultProxy; a rule proxy overrides it', () => {
  const config = resolvedConfig({ defaultProxy: 'http-local' })
  const defaultRouter = createRouter(config)
  assert.equal(defaultRouter.routeHostname('www.google.com').proxyName, 'http-local')
  assert.equal(defaultRouter.routeHostname('www.github.com').proxyName, 'http-local')

  const router = createRouter({
    defaultProxy: 'http-local',
    proxies: {
      'http-local': 'http://127.0.0.1:10808',
      'socks5-local': 'socks5://127.0.0.1:10808',
    },
    rules: [{ domains: ['github.com'], proxy: 'socks5-local' }],
  })
  assert.equal(router.routeHostname('github.com').proxyName, 'socks5-local')
  assert.equal(router.routeHostname('example.com').kind, 'direct')
})

test('IP literals and CIDRs match without resolving hostnames', () => {
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: 'http://127.0.0.1:8080' },
    rules: [{ domains: ['google.com'], ips: ['203.0.113.7', '2001:db8::/32'] }],
  })
  assert.equal(router.routeHostname('203.0.113.7').kind, 'proxy')
  assert.equal(router.routeHostname('203.0.113.8').kind, 'direct')
  assert.equal(router.routeHostname('2001:db8::1').kind, 'proxy')
  assert.equal(router.routeHostname('[2001:db8:0:0::1]').kind, 'proxy')
  assert.equal(router.routeHostname('2001:db9::1').kind, 'direct')
  assert.equal(router.routeHostname('203.0.113.7.example.com').kind, 'direct')
  // IP literals and domains remain separate namespaces: an IP address is
  // rejected in a domain rule, and a domain never matches an IP rule.
  assert.throws(
    () => createRouter({
      defaultProxy: 'p',
      proxies: { p: 'http://127.0.0.1:8080' },
      rules: [{ domains: ['203.0.113.7'] }],
    }),
    /rules\[0\]\.domains\[0\]/,
  )
})

test('IP specificity: longer prefix, then rule order; a rule uses its best match', () => {
  const router = createRouter({
    defaultProxy: 'default',
    proxies: {
      default: 'http://127.0.0.1:1',
      broad: 'http://127.0.0.1:2',
      narrow: 'http://127.0.0.1:3',
      tie: 'http://127.0.0.1:4',
      v6: 'http://127.0.0.1:5',
    },
    rules: [
      { ips: ['203.0.113.0/24'], proxy: 'broad' },
      { ips: ['203.0.113.7/32'], proxy: 'narrow' },
      { ips: ['203.0.113.0/24'], proxy: 'tie' },
      { ips: ['2001:db8::/32'], proxy: 'v6' },
      { ips: ['2001:db8:1::/48'], proxy: 'narrow' },
    ],
  })
  assert.equal(router.routeHostname('203.0.113.7').proxyName, 'narrow')
  assert.equal(router.routeHostname('203.0.113.8').proxyName, 'broad')
  assert.equal(router.routeHostname('2001:db8::1').proxyName, 'v6')
  assert.equal(router.routeHostname('2001:db8:1::1').proxyName, 'narrow')
})

test('loopback and unspecified targets are forced direct even with explicit rules', () => {
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: 'socks5://127.0.0.1:1' },
    rules: [
      { domains: ['localhost'], proxy: 'p' },
      { ips: ['127.0.0.0/8', '0.0.0.0/0', '::/0', '::ffff:127.0.0.0/104'], proxy: 'p' },
    ],
  })
  for (const host of [
    'localhost',
    'api.localhost',
    '127.0.0.1',
    '127.9.9.9',
    '0.0.0.0',
    '::1',
    '[::1]',
    '::',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(router.routeHostname(host).kind, 'direct', host)
  }
  // A non-loopback explicit CIDR rule still proxies private addresses.
  assert.equal(router.routeHostname('10.1.2.3').kind, 'proxy')
  assert.equal(router.routeHostname('192.168.1.1').kind, 'proxy')
})

test('private ranges without an explicit IP rule stay direct', () => {
  const router = createRouter({
    defaultProxy: 'p',
    proxies: { p: 'http://127.0.0.1:8080' },
    rules: [{ domains: ['google.com'], ips: ['203.0.113.0/24'] }],
  })
  for (const host of ['10.0.0.1', '172.16.0.1', '192.168.0.1', '169.254.1.1', 'fc00::1', 'fe80::1']) {
    assert.equal(router.routeHostname(host).kind, 'direct', host)
  }
  const explicit = createRouter({
    defaultProxy: 'p',
    proxies: { p: 'http://127.0.0.1:8080' },
    rules: [{ ips: ['10.0.0.0/8', '192.168.0.0/16'] }],
  })
  assert.equal(explicit.routeHostname('10.1.2.3').kind, 'proxy')
  assert.equal(explicit.routeHostname('192.168.1.1').kind, 'proxy')
  assert.equal(explicit.routeHostname('172.16.1.1').kind, 'direct')
})

test('proxy endpoint own addresses are forced direct', () => {
  const router = createRouter({
    defaultProxy: 'corp',
    proxies: {
      corp: 'http://proxy.example.com:3128',
      edge: 'socks5://203.0.113.5:1080',
    },
    rules: [
      { domains: ['proxy.example.com', 'example.com'] },
      { ips: ['203.0.113.0/24'] },
    ],
  })
  assert.equal(router.routeHostname('proxy.example.com').kind, 'direct')
  assert.equal(router.routeHostname('api.example.com').kind, 'proxy')
  assert.equal(router.routeHostname('203.0.113.5').kind, 'direct')
  assert.equal(router.routeHostname('203.0.113.6').kind, 'proxy')
})

test('socks5h is a socks5 synonym; invalid proxies and rules are rejected at activation', () => {
  const router = createRouter({
    defaultProxy: 's',
    proxies: { s: 'socks5h://user:pass@127.0.0.1:1080' },
    rules: [{ domains: ['google.com'] }],
  })
  assert.equal(router.routeHostname('www.google.com').proxyName, 's')

  const cases = [
    [{ defaultProxy: 'missing', proxies: {}, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'ftp://127.0.0.1:21' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'http://127.0.0.1:8080/path' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'http://127.0.0.1:8080?x=1' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'http://127.0.0.1:8080#x' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'http://:pass@127.0.0.1:8080' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:99999' }, rules: [] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ domains: ['bad domain'] }] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ domains: ['*.bad*'] }] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ ips: ['1.2.3.4/33'] }] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ ips: ['not-an-ip'] }] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{}] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ domains: ['google.com'], proxy: 'missing' }] }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [], extra: true }],
    [{ defaultProxy: 'p', proxies: { p: 'socks5://127.0.0.1:1080' }, rules: [{ domain: ['google.com'] }] }],
  ]
  for (const [bad] of cases) {
    assert.throws(() => createRouter(bad), /dsnet-proxy:/)
  }
})

test('config errors name the field but never echo proxy credentials', () => {
  const secret = 's3cret-Passw0rd'
  assert.throws(
    () => createRouter({
      defaultProxy: 'p',
      proxies: { p: `http://alice:${secret}@127.0.0.1:8080/path` },
      rules: [],
    }),
    (error) => {
      assert.match(error.message, /proxies\["p"\]/)
      assert.doesNotMatch(error.message, new RegExp(secret))
      assert.doesNotMatch(error.message, /alice/)
      return true
    },
  )
  assert.throws(
    () => createRouter({
      defaultProxy: 'p',
      proxies: { p: `not a url ${secret}` },
      rules: [],
    }),
    (error) => {
      assert.match(error.message, /proxies\["p"\]/)
      assert.doesNotMatch(error.message, new RegExp(secret))
      return true
    },
  )
})
