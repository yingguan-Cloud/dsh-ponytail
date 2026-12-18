window.__ModuleLoader__.load({
  id: 'dsh-ponytail',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const LEVELS = ['off', 'lite', 'full', 'ultra']
    const LEVEL_LABEL = { off: '关闭', lite: '轻量', full: '标准', ultra: '极致' }

    const css = `.pt-page{height:100%;overflow:auto;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);padding:clamp(20px,4vw,48px);box-sizing:border-box}.pt-wrap{max-width:720px;margin:auto}.pt-kicker{text-transform:uppercase;letter-spacing:.13em;color:var(--dsw-alias-state-success-primary);font-size:11px;font-weight:700}.pt-title{font-size:28px;font-weight:650;letter-spacing:-.03em;margin:8px 0 6px}.pt-sub{font-size:13px;color:var(--dsw-alias-label-secondary);margin-bottom:22px;line-height:1.6}.pt-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:16px;padding:8px 20px;box-shadow:0 16px 45px #00000009}.pt-field{padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}.pt-field:last-of-type{border-bottom:0}.pt-row{display:flex;align-items:center;justify-content:space-between;gap:18px}.pt-label{font-size:14px;font-weight:600;margin-bottom:8px}.pt-row .pt-label{margin-bottom:2px}.pt-hint{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.5}.pt-seg{display:inline-flex;gap:4px;padding:4px;border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.pt-seg button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:8px 16px;border-radius:7px;cursor:pointer;font:inherit;font-size:13px}.pt-seg button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 4px #0000001a}.pt-seg button:disabled{cursor:default;opacity:.6}.pt-row input[type=checkbox]{width:18px;height:18px;accent-color:var(--dsw-alias-state-success-primary);cursor:pointer;flex:none}.pt-row input[type=checkbox]:disabled{cursor:default;opacity:.6}.pt-error{margin:14px 0 0;font-size:12px;color:var(--dsw-alias-state-error-primary)}.pt-status{margin:14px 0 12px;font-size:12px;color:var(--dsw-alias-label-secondary)}`

    function component({ ctx }) {
      return function PonytailPanel() {
        const [state, setState] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [busy, setBusy] = React.useState(false)

        const apply = async (field, value) => {
          setBusy(true)
          try {
            const response = await fetch('/api/dsh-ponytail', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ field, value }),
              credentials: 'same-origin',
            })
            const body = await response.json()
            if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
            setState(body)
            setError(null)
          } catch (e) {
            setError(String(e && e.message ? e.message : e))
          } finally {
            setBusy(false)
          }
        }

        React.useEffect(() => {
          let live = true
          fetch('/api/dsh-ponytail', { credentials: 'same-origin' })
            .then(async (response) => {
              const body = await response.json()
              if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
              return body
            })
            .then((body) => { if (live) { setState(body); setError(null) } })
            .catch((e) => { if (live) setError(String(e && e.message ? e.message : e)) })
          return () => { live = false }
        }, [])

        const config = state ? state.config : undefined
        const checkbox = (field, label, hint) => h('div', { className: 'pt-field pt-row' },
          h('div', null,
            h('div', { className: 'pt-label' }, label),
            h('div', { className: 'pt-hint' }, hint)),
          h('input', {
            type: 'checkbox',
            checked: config ? config[field] === true : false,
            disabled: busy || config === undefined,
            onChange: (e) => apply(field, e.target.checked),
          }))

        const segment = h('div', { className: 'pt-seg', role: 'group', 'aria-label': '默认档位' },
          LEVELS.map((level) => h('button', {
            key: level,
            type: 'button',
            disabled: busy || config === undefined,
            'aria-pressed': config ? config.defaultMode === level : false,
            onClick: () => apply('defaultMode', level),
          }, LEVEL_LABEL[level])))

        const status = config === undefined
          ? h('p', { className: 'pt-hint' }, '读取中…')
          : h('p', { className: 'pt-status' },
            '当前默认：' + config.defaultMode + ' · '
              + (config.codeOnly ? '仅代码轮' : '所有回合') + ' · '
              + (config.autoActivate ? '自动启用' : '需手动开启'))

        const fields = h('section', { className: 'pt-card' },
          h('div', { className: 'pt-field' },
            h('div', { className: 'pt-label' }, '默认档位'),
            segment),
          checkbox('codeOnly', '仅代码轮', '关闭后每个回合都注入 ponytail 规则'),
          checkbox('autoActivate', '自动启用', '关闭后新会话从 off 开始，需要 /ponytail 开启'),
          error !== null && h('p', { className: 'pt-error', role: 'alert' }, error),
          status)

        return h('div', { className: 'pt-page' },
          h('style', null, css),
          h('div', { className: 'pt-wrap' },
            h('div', { className: 'pt-kicker' }, 'PONYTAIL'),
            h('h1', { className: 'pt-title' }, 'Ponytail 设置'),
            h('p', { className: 'pt-sub' }, '这里改的是新会话的默认行为。当前会话要立即切换，仍用 /ponytail off|lite|full|ultra。'),
            fields))
      }
    }

    function Icon({ size = 20 }) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block' },
      },
        h('rect', { x: 0, y: 0, width: 24, height: 24, rx: 6, fill: 'currentColor', opacity: 0.14 }),
        h('path', {
          d: 'M8 17c0-4 3.2-7 7-7h1.5M12.5 6.5 16 10l-3.5 3.5',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'ponytail',
          order: 23,
          label: () => 'Ponytail',
        }, Icon))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'ponytail' }, component({ ctx })))
      },
    }
  },
})
