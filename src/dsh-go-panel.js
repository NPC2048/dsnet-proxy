/**
 * dsh-go native panel: the same default proxy endpoint and domain list as the
 * Web settings page, rendered with the App's declarative view components.
 */

import { PASSWORD_MASK } from './management.js'

export const PANEL_ID = 'proxy-config'

const ACTIONS = {
  SAVE_PROXY: 'save-proxy',
  REVEAL_PASSWORD: 'reveal-password',
  CLEAR_PASSWORD: 'clear-password',
  ADD_DOMAIN: 'add-domain',
  REMOVE_DOMAIN: 'remove-domain',
}

function isEnglish(locale) {
  return String(locale ?? '').toLowerCase().startsWith('en')
}

function text(zh, en, locale) {
  return isEnglish(locale) ? en : zh
}

function friendly(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/^dsnet-proxy:\s*/, '')
}

/** Collect submitted form values across the shapes the App may send. */
function formValues(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object') return out
  const sources = []
  if (raw.values !== null && typeof raw.values === 'object') sources.push(raw.values)
  if (raw.value !== null && typeof raw.value === 'object') sources.push(raw.value)
  if (raw.data !== null && typeof raw.data === 'object') sources.push(raw.data)
  sources.push(raw)
  for (const source of sources) {
    for (const [key, value] of Object.entries(source)) {
      const name = key.startsWith('data.') ? key.slice(5) : key
      if (name === 'values' || name === 'value' || name === 'data' || name === 'submitted') continue
      out[name] = value
    }
  }
  return out
}

async function buildData(service, locale, message = {}) {
  const state = await service.getState()
  const mask = state.proxy.mask ?? PASSWORD_MASK
  return {
    url: state.proxy.url,
    username: state.proxy.username,
    password: state.proxy.passwordSet ? mask : '',
    passwordSet: state.proxy.passwordSet,
    passwordLocked: true,
    passwordPlaceholder: state.proxy.passwordSet ? mask : text('未设置', 'Not set', locale),
    revealLabel: text('显示密码', 'Show password', locale),
    domainItems: state.domains.map((domain) => ({
      title: domain,
      trailing: text('删除', 'Delete', locale),
      action: { id: ACTIONS.REMOVE_DOMAIN, args: { domain } },
    })),
    newDomain: '',
    notice: message.notice ?? '',
    error: message.error ?? '',
  }
}

function emptyData(locale, error) {
  return {
    url: '',
    username: '',
    password: '',
    passwordSet: false,
    passwordLocked: true,
    passwordPlaceholder: text('未设置', 'Not set', locale),
    revealLabel: text('显示密码', 'Show password', locale),
    domainItems: [],
    newDomain: '',
    notice: '',
    error,
  }
}

function buildView(locale) {
  return {
    v: 2,
    type: 'stack',
    title: text('DSNet 代理', 'DSNet Proxy', locale),
    children: [
      { type: 'text', text: text('默认代理服务器', 'Default proxy server', locale), style: { size: 'subtitle', weight: 'semibold' } },
      {
        type: 'form',
        label: text('代理服务器', 'Proxy server', locale),
        submitLabel: text('保存代理', 'Save proxy', locale),
        submit: ACTIONS.SAVE_PROXY,
        children: [
          {
            type: 'textField',
            label: '代理 URL',
            bind: 'data.url',
            placeholder: 'socks5://127.0.0.1:10808',
            maxLength: 500,
          },
          {
            type: 'textField',
            label: text('用户名', 'Username', locale),
            bind: 'data.username',
            maxLength: 255,
          },
          {
            type: 'textField',
            label: text('密码', 'Password', locale),
            bind: 'data.password',
            readOnly: { $: 'data.passwordLocked' },
            placeholder: { $: 'data.passwordPlaceholder' },
            maxLength: 255,
          },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: { $: 'data.revealLabel' }, action: ACTIONS.REVEAL_PASSWORD, style: 'plain' },
          { label: text('清除密码', 'Clear password', locale), action: ACTIONS.CLEAR_PASSWORD, style: 'plain' },
        ],
      },
      { type: 'text', text: { $: 'data.notice' }, tone: 'muted' },
      { type: 'text', text: { $: 'data.error' } },
      { type: 'text', text: text('代理域名', 'Proxied domains', locale), style: { size: 'subtitle', weight: 'semibold' } },
      { type: 'list', items: { $: 'data.domainItems' } },
      {
        type: 'form',
        submitLabel: text('添加域名', 'Add domain', locale),
        submit: ACTIONS.ADD_DOMAIN,
        children: [
          {
            type: 'textField',
            label: text('新域名', 'New domain', locale),
            bind: 'data.newDomain',
            placeholder: text('example.com 或 *.example.com', 'example.com or *.example.com', locale),
            maxLength: 253,
          },
        ],
      },
    ],
  }
}

function createActions(service) {
  return {
    async [ACTIONS.SAVE_PROXY](scope, event) {
      const locale = event?.locale ?? ''
      const values = formValues(event?.value)
      const submittedPassword = typeof values.password === 'string' ? values.password : undefined
      const password = submittedPassword === undefined || submittedPassword === PASSWORD_MASK
        ? undefined
        : submittedPassword
      try {
        await service.setProxy({
          url: typeof values.url === 'string' ? values.url : '',
          username: typeof values.username === 'string' ? values.username : '',
          password,
        })
        const notice = text('已保存', 'Saved', locale)
        return { patch: await buildData(service, locale, { notice }), toast: notice }
      } catch (error) {
        return {
          patch: { error: friendly(error), notice: '' },
          toast: friendly(error).slice(0, 40),
        }
      }
    },
    async [ACTIONS.REVEAL_PASSWORD](scope, event) {
      try {
        const password = await service.revealPassword()
        return { patch: { password, passwordLocked: false, error: '' } }
      } catch (error) {
        return { patch: { error: friendly(error) } }
      }
    },
    async [ACTIONS.CLEAR_PASSWORD](scope, event) {
      const locale = event?.locale ?? ''
      try {
        const state = await service.getState()
        await service.setProxy({ url: state.proxy.url, username: state.proxy.username, password: '' })
        const notice = text('密码已清除', 'Password cleared', locale)
        return { patch: await buildData(service, locale, { notice }), toast: notice }
      } catch (error) {
        return {
          patch: { notice: '', error: friendly(error) },
          toast: friendly(error).slice(0, 40),
        }
      }
    },
    async [ACTIONS.ADD_DOMAIN](scope, event) {
      const locale = event?.locale ?? ''
      const values = formValues(event?.value)
      const domain = typeof values.newDomain === 'string' ? values.newDomain : ''
      try {
        await service.addDomain(domain)
        return { patch: await buildData(service, locale, { notice: text('已添加', 'Added', locale) }), toast: text('已添加', 'Added', locale) }
      } catch (error) {
        return {
          patch: { newDomain: domain, notice: '', error: friendly(error) },
          toast: friendly(error).slice(0, 40),
        }
      }
    },
    async [ACTIONS.REMOVE_DOMAIN](scope, event) {
      const locale = event?.locale ?? ''
      const value = event?.value
      const domain = value?.domain ?? value?.args?.domain ?? (typeof value === 'string' ? value : '')
      try {
        await service.removeDomain(domain)
        return { patch: await buildData(service, locale, { notice: text('已删除', 'Deleted', locale) }), toast: text('已删除', 'Deleted', locale) }
      } catch (error) {
        return {
          patch: { notice: '', error: friendly(error) },
          toast: friendly(error).slice(0, 40),
        }
      }
    },
  }
}

export function registerDshGoPanel(ctx, service) {
  if (typeof ctx?.inject !== 'function') return () => {}
  return ctx.inject(['dshGo'], (dshCtx) => {
    const actions = createActions(service)
    dshCtx.dshGo.panel(PANEL_ID, {
      view: (scope, caps) => buildView(caps?.locale ?? ''),
      data: (scope, emit, caps) => {
        const locale = caps?.locale ?? ''
        let stopped = false
        const push = async (message = {}) => {
          if (stopped) return
          try {
            const data = await buildData(service, locale, message)
            if (!stopped) emit(data)
          } catch (error) {
            if (!stopped) emit(emptyData(locale, friendly(error)))
          }
        }
        void push()
        const unsubscribe = service.subscribe(() => {
          void push()
        })
        return () => {
          stopped = true
          unsubscribe()
        }
      },
      actions,
    })
  })
}
