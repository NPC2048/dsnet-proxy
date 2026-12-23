import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('Web client module registers the settings section and locale', () => {
  let loaded
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          loaded = definition
        },
      },
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async () => ({}),
    setInterval: () => 0,
    clearInterval() {},
    console,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), sandbox, { filename: 'client.js' })
  assert.equal(loaded.id, 'dsnet-proxy')

  const fakeReact = {
    createElement: (...args) => args,
    useState: () => [],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
  }
  const mod = loaded.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require ${name}`)
  })
  assert.deepEqual([...mod.inject].sort(), ['locale', 'slots'])

  const dictionaries = []
  const registrations = []
  const ctx = {
    effect(fn) {
      return fn()
    },
    locale: {
      register(ns, dictionary) {
        dictionaries.push([ns, dictionary])
        return () => {}
      },
      bind() {
        return (key) => key
      },
    },
    slots: {
      inject(name, fn) {
        return fn()
      },
      register(options, component) {
        registrations.push([options, component])
        return () => {}
      },
    },
  }
  mod.apply(ctx)
  assert.equal(dictionaries.length, 1)
  assert.equal(dictionaries[0][0], 'dsnet-proxy')
  assert.equal(typeof dictionaries[0][1].zh.title, 'string')
  assert.equal(typeof dictionaries[0][1].en.title, 'string')
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0][0].name, 'settings.section')
  assert.equal(registrations[0][0].id, 'dsnet-proxy')
  assert.equal(registrations[0][0].label(), 'title')
  assert.equal(typeof registrations[0][1], 'function')
})
