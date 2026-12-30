/** Test entries cover passive labels, plugin-owned actions and two different completion lifetimes. */
window.__ModuleLoader__.load({
  id: '@fixture/header-statuses',
  factory(require) {
    const React = require('react')
    const name = 'conversation.session.header.titleMeta'
    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = 'fixtureHeader'
        ctx.effect(() => ctx.locale.register(locale, {
          en: {
            build: 'Build passing', preview: 'Preview available', checks: '7 checks completed',
            failed: 'Deployment failed', deploying: 'Deploying', deployed: 'Deployed',
            approve: 'Approve release', approved: 'Release approved', sync: 'Syncing files',
            review: 'Review results', reviewed: 'Reviewed', reply: 'Answer question', owner: 'Team workspace', open: 'Open logs', opened: 'Logs opened',
          },
          zh: {
            build: '构建通过', preview: '预览已就绪', checks: '7 项检查完成',
            failed: '部署失败', deploying: '正在部署', deployed: '部署完成',
            approve: '审批发布', approved: '已批准发布', sync: '正在同步文件',
            review: '查看结果', reviewed: '已查看', reply: '回答问题', owner: '团队工作区', open: '查看日志', opened: '已打开日志',
          },
        }))
        // The fixture owns its typography and controls just like installed plugins.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = `
            [data-header-check] {
              color: var(--dsw-alias-label-secondary);
              font-size: 0.75rem;
              line-height: 1rem;
            }
            /* Keep the second status at the same fold point across system fonts. */
            [data-header-check="preview"] { min-inline-size: 12rem; }
            button[data-header-check] {
              height: 28px;
              padding-inline: var(--dsw-space-2);
              border: none;
              border-radius: var(--dsw-radius-md);
              background: var(--dsw-alias-interactive-bg-hover);
            }
            [data-viewport="compact"] button[data-header-check] { height: var(--dsw-touch-target); }
          `
          document.head.append(style)
          return () => style.remove()
        })
        function register(id, order, component) {
          ctx.slots.inject(name, () => ctx.slots.register({ name, id, order, locale }, component))
        }
        function useTestEvent(type, initial) {
          const [value, setValue] = React.useState(initial)
          React.useEffect(() => {
            const update = event => setValue(event.detail)
            window.addEventListener(type, update)
            return () => window.removeEventListener(type, update)
          }, [type])
          return [value, setValue]
        }
        function useStatus(value) {
          const [enabled] = useTestEvent('fixture-reporting', true)
          return enabled ? value : undefined
        }
        for (const [order, label] of [[3, 'preview'], [1, 'build'], [2, null], [4, 'checks']]) {
          register('check-' + order, order, ({ t }) => label && React.createElement('span', { 'data-header-check': label }, t(label)))
        }
        register('legacy-label', 10, function LegacyText({ t }) {
          const [active] = useTestEvent('fixture-legacy', false)
          return active ? t('owner') : null
        })
        register('legacy-control', 11, function LegacyControl({ t }) {
          const [active] = useTestEvent('fixture-legacy', false)
          const [opened, setOpened] = React.useState(false)
          if (!active) return null
          return React.createElement(React.Fragment, null,
            React.createElement('span', null, 'CI'),
            React.createElement('button', {
              'data-legacy-control': '', style: { width: '96px', height: '24px', fontSize: '13px' },
              onClick: () => setOpened(true),
            }, t(opened ? 'opened' : 'open')))
        })
        register('deploy', 5, function Deploy({ t }) {
          const [job] = useTestEvent('fixture-deploy', 'failed')
          return React.createElement('span', {
            'data-header-check': 'deploy',
            'data-header-status': useStatus(job === 'failed' ? 'failed' : job === 'deploying' ? 'running' : undefined),
          }, t(job))
        })
        register('release', 6, function Approval({ t }) {
          const [approved, setApproved] = React.useState(false)
          return React.createElement('button', {
            'data-header-check': 'release', 'data-header-status': useStatus(approved ? undefined : 'approval'),
            onClick: () => setApproved(true), disabled: approved,
          }, t(approved ? 'approved' : 'approve'))
        })
        register('sync', 7, function Sync({ t }) {
          const [running] = useTestEvent('fixture-sync', true)
          const status = useStatus('running')
          return running && React.createElement('span', { 'data-header-check': 'sync', 'data-header-status': status }, t('sync'))
        })
        register('review', 8, function Review({ t }) {
          const [seen, setSeen] = React.useState(false)
          return React.createElement('button', { 'data-header-check': '', onClick: () => setSeen(true) },
            t(seen ? 'reviewed' : 'review'))
        })
        register('question', 9, function Question({ t }) {
          const [active, setActive] = useTestEvent('fixture-question', false)
          const status = useStatus('waiting')
          return active && React.createElement('button', {
            'data-header-check': 'question', 'data-header-status': status, onClick: () => setActive(false),
          }, t('reply'))
        })
      },
    }
  },
})
