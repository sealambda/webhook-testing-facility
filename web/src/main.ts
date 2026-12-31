import { clear, el } from './dom.ts'
import { createInspectorView } from './inspector.ts'
import { createPlaygroundView } from './playground.ts'

type ActiveTab = 'inspector' | 'playground'

function mount(): void {
  const app = document.getElementById('app')
  if (!app) return

  let activeTab: ActiveTab = 'inspector'
  const inspector = createInspectorView()
  const playground = createPlaygroundView()

  const header = el(
    'header',
    { className: 'app-header' },
    el(
      'div',
      { className: 'brand' },
      el('span', { className: 'brand-mark', text: 'WTF' }),
      el(
        'div',
        {},
        el('div', { className: 'brand-title', text: 'Webhook Testing Facility' }),
        el('div', {
          className: 'brand-sub',
          text: 'Standard Webhooks Diagnostic Inspector · Cloudflare Workers + SQLite DO',
        }),
      ),
    ),
  )

  const tabBar = el('nav', { className: 'top-tabs' })
  const content = el('main', { className: 'app-main' })

  function renderTabs(): void {
    clear(tabBar)
    const tabs: { id: ActiveTab; label: string }[] = [
      { id: 'inspector', label: 'Live Inspector' },
      { id: 'playground', label: 'Paste & Diagnose (Offline)' },
    ]
    for (const tab of tabs) {
      tabBar.appendChild(
        el('button', {
          className: activeTab === tab.id ? 'top-tab top-tab-active' : 'top-tab',
          attrs: { type: 'button' },
          text: tab.label,
          on: {
            click: () => {
              activeTab = tab.id
              renderTabs()
              renderContent()
            },
          },
        }),
      )
    }
  }

  function renderContent(): void {
    clear(content)
    content.appendChild(activeTab === 'inspector' ? inspector.element : playground)
  }

  header.appendChild(tabBar)
  clear(app)
  app.appendChild(header)
  app.appendChild(content)

  renderTabs()
  renderContent()

  window.addEventListener('beforeunload', () => {
    inspector.dispose()
  })
}

mount()
