window.__ModuleLoader__.load({
  id: 'dsnet-proxy',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const NS = 'dsnet-proxy';
    const STATE_ROUTE = '/dsnet-proxy/state';
    const PROXY_ROUTE = '/dsnet-proxy/proxy';
    const REVEAL_ROUTE = '/dsnet-proxy/reveal';
    const ADD_DOMAIN_ROUTE = '/dsnet-proxy/domains/add';
    const REMOVE_DOMAIN_ROUTE = '/dsnet-proxy/domains/remove';

    const DICTS = {
      zh: {
        title: 'DSNet 代理',
        subtitle: '默认代理服务器与代理域名',
        proxyHeading: '代理服务器',
        urlLabel: '代理 URL',
        urlPlaceholder: 'socks5://127.0.0.1:10808',
        usernameLabel: '用户名',
        passwordLabel: '密码',
        passwordUnset: '未设置；点按后输入密码',
        passwordSetHint: '已设置；点按显示或编辑',
        revealPassword: '显示密码',
        hidePassword: '隐藏密码',
        clearPassword: '清除密码',
        save: '保存代理',
        saving: '保存中…',
        saved: '代理配置已保存',
        domainsHeading: '代理域名',
        addPlaceholder: 'example.com 或 *.example.com',
        add: '添加域名',
        adding: '添加中…',
        remove: '删除',
        emptyDomains: '还没有代理域名。',
        noticeCleared: '密码已清除',
        added: '已添加：',
        removed: '已删除：',
        errorPrefix: '失败：'
      },
      en: {
        title: 'DSNet Proxy',
        subtitle: 'Default proxy server and proxied domains',
        proxyHeading: 'Proxy server',
        urlLabel: 'Proxy URL',
        urlPlaceholder: 'socks5://127.0.0.1:10808',
        usernameLabel: 'Username',
        passwordLabel: 'Password',
        passwordUnset: 'Not set; tap to type one',
        passwordSetHint: 'Set; tap to show or edit',
        revealPassword: 'Show password',
        hidePassword: 'Hide password',
        clearPassword: 'Clear password',
        save: 'Save proxy',
        saving: 'Saving…',
        saved: 'Proxy settings saved',
        domainsHeading: 'Proxied domains',
        addPlaceholder: 'example.com or *.example.com',
        add: 'Add domain',
        adding: 'Adding…',
        remove: 'Delete',
        emptyDomains: 'No proxied domains yet.',
        noticeCleared: 'Password cleared',
        added: 'Added: ',
        removed: 'Deleted: ',
        errorPrefix: 'Failed: '
      }
    };

    async function request(route, options) {
      const response = await fetch(route, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...options,
        headers: {
          ...(options && options.body ? { 'content-type': 'application/json' } : {}),
          ...(options && options.headers ? options.headers : {})
        }
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.ok === false) throw new Error(payload.message || `HTTP ${response.status}`);
      return payload;
    }

    const styles = {
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        padding: '18px 20px',
        border: '1px solid rgba(127, 127, 127, 0.28)',
        borderRadius: '12px',
        fontFamily: 'inherit',
        fontSize: '14px',
        lineHeight: 1.5,
        color: 'inherit'
      },
      header: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px' },
      title: { fontSize: '16px', fontWeight: 600 },
      heading: { fontSize: '14px', fontWeight: 600 },
      muted: { opacity: 0.66, fontSize: '13px' },
      form: { display: 'flex', flexDirection: 'column', gap: '8px' },
      field: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      label: { flex: '0 0 96px', opacity: 0.74, fontSize: '13px' },
      input: {
        flex: '1 1 200px',
        minWidth: 0,
        padding: '6px 10px',
        borderRadius: '8px',
        border: '1px solid rgba(127, 127, 127, 0.4)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit'
      },
      button: {
        padding: '6px 14px',
        borderRadius: '8px',
        border: '1px solid rgba(127, 127, 127, 0.4)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer'
      },
      buttons: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      list: { display: 'flex', flexDirection: 'column', borderTop: '1px solid rgba(127, 127, 127, 0.24)' },
      row: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        padding: '7px 2px',
        borderBottom: '1px solid rgba(127, 127, 127, 0.12)'
      },
      domain: { wordBreak: 'break-all', fontFamily: 'inherit' },
      error: { color: '#D14343', fontSize: '13px', wordBreak: 'break-word' }
    };

    function createPage(t) {
      return function DSNetProxySettings() {
        const [snapshot, setSnapshot] = useState(null);
        const [url, setUrl] = useState('');
        const [username, setUsername] = useState('');
        const [password, setPassword] = useState('');
        const [revealed, setRevealed] = useState(false);
        const [domainDraft, setDomainDraft] = useState('');
        const [busy, setBusy] = useState(null);
        const [error, setError] = useState(null);
        const [notice, setNotice] = useState(null);
        const revealedRef = useRef(false);

        const adoptProxy = useCallback((next) => {
          setSnapshot(next);
          setUrl(next.proxy.url || '');
          setUsername(next.proxy.username || '');
          setPassword('');
          setRevealed(false);
          revealedRef.current = false;
        }, []);

        const refresh = useCallback(async (resetProxy) => {
          try {
            const payload = await request(STATE_ROUTE, { method: 'GET' });
            if (resetProxy) adoptProxy(payload.state);
            else setSnapshot(payload.state);
          } catch (err) {
            setError(err.message);
          }
        }, [adoptProxy]);

        useEffect(() => {
          let alive = true;
          request(STATE_ROUTE, { method: 'GET' })
            .then((payload) => { if (alive) adoptProxy(payload.state); })
            .catch((err) => { if (alive) setError(err.message); });
          const onFocus = () => { if (alive) refresh(false); };
          const timer = setInterval(onFocus, 5000);
          window.addEventListener('focus', onFocus);
          return () => {
            alive = false;
            clearInterval(timer);
            window.removeEventListener('focus', onFocus);
          };
        }, [adoptProxy, refresh]);

        const passwordSet = snapshot !== null && snapshot.proxy.passwordSet === true;
        const mask = snapshot !== null && snapshot.proxy.mask ? snapshot.proxy.mask : '********';

        const reveal = useCallback(async () => {
          if (revealedRef.current) return;
          if (!passwordSet) {
            revealedRef.current = true;
            setRevealed(true);
            return;
          }
          setError(null);
          try {
            const payload = await request(REVEAL_ROUTE, { method: 'POST', body: '{}' });
            revealedRef.current = true;
            setRevealed(true);
            setPassword(payload.password || '');
          } catch (err) {
            setError(err.message);
          }
        }, [passwordSet]);

        const hide = useCallback(() => {
          revealedRef.current = false;
          setRevealed(false);
          setPassword('');
        }, []);

        const saveProxy = useCallback(async () => {
          setBusy('proxy');
          setError(null);
          setNotice(null);
          try {
            const body = { url, username };
            if (revealedRef.current) body.password = password;
            const payload = await request(PROXY_ROUTE, { method: 'POST', body: JSON.stringify(body) });
            adoptProxy(payload.state);
            setNotice(t('saved'));
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(null);
          }
        }, [username, url, password, adoptProxy, t]);

        const clearPassword = useCallback(async () => {
          if (snapshot === null) return;
          setBusy('proxy');
          setError(null);
          setNotice(null);
          try {
            const payload = await request(PROXY_ROUTE, {
              method: 'POST',
              body: JSON.stringify({ url: snapshot.proxy.url, username: snapshot.proxy.username, password: '' })
            });
            setSnapshot(payload.state);
            revealedRef.current = true;
            setRevealed(true);
            setPassword('');
            setNotice(t('noticeCleared'));
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(null);
          }
        }, [snapshot, t]);

        const addDomain = useCallback(async () => {
          const domain = domainDraft.trim();
          if (domain === '') return;
          setBusy('domain');
          setError(null);
          setNotice(null);
          try {
            const payload = await request(ADD_DOMAIN_ROUTE, { method: 'POST', body: JSON.stringify({ domain }) });
            setSnapshot(payload.state);
            setDomainDraft('');
            setNotice(t('added') + domain);
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(null);
          }
        }, [domainDraft, t]);

        const removeDomain = useCallback(async (domain) => {
          setBusy('domain');
          setError(null);
          setNotice(null);
          try {
            const payload = await request(REMOVE_DOMAIN_ROUTE, { method: 'POST', body: JSON.stringify({ domain }) });
            setSnapshot(payload.state);
            setNotice(t('removed') + domain);
          } catch (err) {
            setError(err.message);
          } finally {
            setBusy(null);
          }
        }, [t]);

        const domains = snapshot === null ? [] : snapshot.domains;
        const passwordValue = revealed ? password : (passwordSet ? mask : '');
        const passwordHint = passwordSet && !revealed ? t('passwordSetHint') : t('passwordUnset');

        return h('div', { style: styles.card }, [
          h('div', { key: 'header', style: styles.header }, [
            h('div', { key: 'title', style: styles.title }, t('title')),
            h('div', { key: 'subtitle', style: styles.muted }, t('subtitle'))
          ]),
          h('div', { key: 'proxy', style: styles.form }, [
            h('div', { key: 'heading', style: styles.heading }, t('proxyHeading')),
            h('div', { key: 'url', style: styles.field }, [
              h('label', { key: 'label', style: styles.label }, t('urlLabel')),
              h('input', {
                key: 'input',
                type: 'text',
                value: url,
                placeholder: t('urlPlaceholder'),
                style: styles.input,
                disabled: busy === 'proxy',
                onChange: (event) => { setUrl(event.target.value); setNotice(null); }
              })
            ]),
            h('div', { key: 'username', style: styles.field }, [
              h('label', { key: 'label', style: styles.label }, t('usernameLabel')),
              h('input', {
                key: 'input',
                type: 'text',
                value: username,
                style: styles.input,
                autoComplete: 'off',
                disabled: busy === 'proxy',
                onChange: (event) => { setUsername(event.target.value); setNotice(null); }
              })
            ]),
            h('div', { key: 'password', style: styles.field }, [
              h('label', { key: 'label', style: styles.label }, t('passwordLabel')),
              h('input', {
                key: 'input',
                type: 'text',
                value: passwordValue,
                placeholder: t('passwordUnset'),
                style: styles.input,
                autoComplete: 'off',
                readOnly: passwordSet && !revealed,
                disabled: busy === 'proxy',
                onFocus: () => { if (!revealed && passwordSet) void reveal(); },
                onChange: (event) => {
                  revealedRef.current = true;
                  setRevealed(true);
                  setPassword(event.target.value);
                  setNotice(null);
                }
              }),
              passwordSet && revealed
                ? h('button', { key: 'hide', type: 'button', style: styles.button, onClick: hide }, t('hidePassword'))
                : null,
              passwordSet && !revealed
                ? h('button', { key: 'show', type: 'button', style: styles.button, onClick: () => { void reveal(); } }, t('revealPassword'))
                : null,
              h('button', { key: 'clear', type: 'button', style: styles.button, disabled: busy === 'proxy' || !passwordSet && password === '', onClick: () => { void clearPassword(); } }, t('clearPassword'))
            ]),
            h('div', { key: 'hint', style: styles.muted }, passwordHint),
            h('div', { key: 'actions', style: styles.buttons }, [
              h('button', {
                key: 'save',
                type: 'button',
                style: styles.button,
                disabled: busy === 'proxy',
                onClick: saveProxy
              }, busy === 'proxy' ? t('saving') : t('save'))
            ])
          ]),
          h('div', { key: 'domains', style: styles.form }, [
            h('div', { key: 'heading', style: styles.heading }, t('domainsHeading')),
            domains.length === 0
              ? h('div', { key: 'empty', style: styles.muted }, t('emptyDomains'))
              : h('div', { key: 'list', style: styles.list }, domains.map((domain) => h('div', { key: domain, style: styles.row }, [
                  h('span', { key: 'domain', style: styles.domain }, domain),
                  h('button', {
                    key: 'remove',
                    type: 'button',
                    style: styles.button,
                    disabled: busy === 'domain',
                    onClick: () => { void removeDomain(domain); }
                  }, t('remove'))
                ]))),
            h('div', { key: 'add', style: styles.field }, [
              h('input', {
                key: 'input',
                type: 'text',
                value: domainDraft,
                placeholder: t('addPlaceholder'),
                style: styles.input,
                disabled: busy === 'domain',
                onChange: (event) => { setDomainDraft(event.target.value); setNotice(null); },
                onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void addDomain(); } }
              }),
              h('button', {
                key: 'button',
                type: 'button',
                style: styles.button,
                disabled: busy === 'domain' || domainDraft.trim() === '',
                onClick: () => { void addDomain(); }
              }, busy === 'domain' ? t('adding') : t('add'))
            ])
          ]),
          notice === null ? null : h('div', { key: 'notice', style: styles.muted }, notice),
          error === null ? null : h('div', { key: 'error', style: styles.error }, t('errorPrefix') + error)
        ]);
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'dsnet-proxy: locale');
        const t = ctx.locale.bind(NS);
        const Page = createPage(t);
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsnet-proxy',
          order: 60,
          label: () => t('title')
        }, Page));
      }
    };
  }
});
