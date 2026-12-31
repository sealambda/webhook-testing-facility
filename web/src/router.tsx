import { createRootRoute, createRoute, createRouter, Link, Outlet } from '@tanstack/react-router'
import type { Verdict } from '../../src/verify/types.ts'
import { AppStateProvider } from './app-state.tsx'
import { InspectorPage } from './inspector.tsx'
import { PlaygroundPage } from './playground.tsx'
import { VERDICTS } from './report.tsx'

/** The state of the inspector that a link can share. A token must never be part of it. */
export interface InspectorSearch {
  bin?: string | undefined
  event?: string | undefined
  verdict?: Verdict | undefined
  webhook_id?: string | undefined
}

function validateSearch(raw: Record<string, unknown>): InspectorSearch {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)
  return {
    bin: text(raw['bin']),
    event: text(raw['event']),
    verdict: VERDICTS.find((verdict) => verdict === raw['verdict']),
    webhook_id: text(raw['webhook_id']),
  }
}

function Layout() {
  // `search` keeps the facility, the event and the filters while the other page is open.
  const tab = {
    className: 'top-tab',
    activeProps: { className: 'top-tab-active' },
    activeOptions: { exact: true, includeSearch: false },
    search: true,
  } as const
  return (
    <AppStateProvider>
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark">WTF</span>
          <div>
            <div className="brand-title">Webhook Testing Facility</div>
            <div className="brand-sub">
              Standard Webhooks Diagnostic Inspector · Cloudflare Workers + SQLite DO
            </div>
          </div>
        </div>
        <nav className="top-tabs">
          <Link to="/" {...tab}>
            Live Inspector
          </Link>
          <Link to="/playground" {...tab}>
            Paste & Diagnose (Offline)
          </Link>
        </nav>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </AppStateProvider>
  )
}

const rootRoute = createRootRoute({
  validateSearch,
  component: Layout,
  notFoundComponent: () => <p className="empty-state">Page not found.</p>,
})

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute: () => rootRoute, path: '/', component: InspectorPage }),
  createRoute({ getParentRoute: () => rootRoute, path: '/playground', component: PlaygroundPage }),
])

export function createAppRouter() {
  return createRouter({
    routeTree,
    // The default parser turns the webhook-id `123` or `true` into a number or a boolean.
    parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
    stringifySearch: (search) => {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(search)) {
        if (value !== undefined) params.set(key, String(value))
      }
      return params.size > 0 ? `?${params}` : ''
    },
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof createAppRouter>
  }
}
