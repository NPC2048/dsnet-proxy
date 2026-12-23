/**
 * Host-side management operations shared by the Web settings page and the
 * dsh-go native panel. Configuration is written through DSH's config editor so
 * comments and other profile rows stay intact; proxy credentials live in the
 * DSH credential store instead of the config file.
 */

import {
  addDomainToConfig,
  completeRawConfig,
  planProxyUpdate,
  readDomains,
  removeDomainFromConfig,
  splitProxyEndpoint,
  PASSWORD_MASK,
  USERNAME_REF,
  PASSWORD_REF,
} from './management.js'

export function createManagementService({ ctx, readRawConfig, rebuild }) {
  const listeners = new Set()
  let writeQueue = Promise.resolve()

  const credentialStore = () => {
    try {
      return ctx.get('credentials')
    } catch {
      return undefined
    }
  }

  function credentialStoreForWrite() {
    const store = credentialStore()
    if (store === undefined) throw new Error('当前环境没有凭据服务，无法保存用户名或密码')
    return store
  }

  async function resolveAuth(raw) {
    const split = splitProxyEndpoint(raw.proxies?.[raw.defaultProxy])
    let username = split.username
    let password = split.password
    let store
    try {
      store = credentialStore()
    } catch {
      store = undefined
    }
    if (store !== undefined) {
      const storedUser = await store.resolve(USERNAME_REF)
      if (storedUser !== undefined && typeof storedUser.value === 'string' && storedUser.value !== '') {
        username = storedUser.value
      }
      const storedPassword = await store.resolve(PASSWORD_REF)
      if (storedPassword !== undefined && typeof storedPassword.value === 'string' && storedPassword.value !== '') {
        password = storedPassword.value
      }
    }
    return { username, password }
  }

  async function writeAuth(auth) {
    const store = credentialStoreForWrite()
    if (auth.username !== '') await store.set(USERNAME_REF, auth.username)
    else await store.unset(USERNAME_REF)
    if (auth.password !== '') await store.set(PASSWORD_REF, auth.password)
    else await store.unset(PASSWORD_REF)
  }

  async function editConfig(mutator) {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) throw new Error('当前环境无法保存配置')
    let next
    await editor.edit(entry, (current, inherited) => {
      const raw = completeRawConfig(readRawConfig(), inherited, current)
      next = mutator(raw)
      return next
    })
    return next
  }

  function serial(task) {
    const run = writeQueue.then(task, task)
    writeQueue = run.catch(() => {})
    return run
  }

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A UI subscriber must not break the write that already succeeded.
      }
    }
  }

  async function getState() {
    const raw = completeRawConfig(readRawConfig())
    const auth = await resolveAuth(raw)
    const split = splitProxyEndpoint(raw.proxies?.[raw.defaultProxy])
    return {
      proxy: {
        endpointName: raw.defaultProxy,
        url: split.url,
        username: auth.username,
        passwordSet: auth.password !== '',
        mask: PASSWORD_MASK,
      },
      domains: readDomains(raw),
    }
  }

  async function setProxy(input) {
    return serial(async () => {
      const raw = completeRawConfig(readRawConfig())
      const currentAuth = await resolveAuth(raw)
      const plan = planProxyUpdate(raw, input, currentAuth)
      const needsStore = plan.auth.username !== '' || plan.auth.password !== ''
      const store = credentialStore()
      if (needsStore && store === undefined) throw new Error('当前环境没有凭据服务，无法保存用户名或密码')
      try {
        if (needsStore || currentAuth.username !== '' || currentAuth.password !== '') {
          await writeAuth(plan.auth)
        }
        await editConfig((base) => {
          const next = completeRawConfig(base)
          next.proxies[next.defaultProxy] = plan.url
          return next
        })
      } catch (error) {
        try {
          if (store !== undefined) await writeAuth(currentAuth)
        } catch {
          // Best-effort credential rollback; report the original save failure.
        }
        throw error
      }
      await rebuild()
      notify()
      return getState()
    })
  }

  async function revealPassword() {
    const raw = completeRawConfig(readRawConfig())
    const auth = await resolveAuth(raw)
    return auth.password
  }

  async function addDomain(input) {
    return serial(async () => {
      await editConfig((base) => addDomainToConfig(base, input))
      await rebuild()
      notify()
      return getState()
    })
  }

  async function removeDomain(input) {
    return serial(async () => {
      await editConfig((base) => removeDomainFromConfig(base, input))
      await rebuild()
      notify()
      return getState()
    })
  }

  return {
    getState,
    setProxy,
    revealPassword,
    addDomain,
    removeDomain,
    notify,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
