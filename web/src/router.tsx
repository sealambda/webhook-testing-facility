import { createRootRoute, createRoute, createRouter, Link, Outlet } from '@tanstack/react-router'
import type { Verdict } from '../../src/verify/types.ts'
import { AppStateProvider } from './app-state.tsx'
import { buttonVariants } from './components/ui/button.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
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
    className: buttonVariants({
      variant: 'ghost',
      size: 'lg',
      className:
        'text-muted-foreground aria-[current=page]:bg-muted aria-[current=page]:text-foreground',
    }),
    activeOptions: { exact: true, includeSearch: false },
    search: true,
  } as const
  return (
    <AppStateProvider>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-5 py-3">
        <div className="flex items-center gap-3">
          <span className="rounded-md bg-primary px-2 py-1 font-mono text-sm font-semibold text-primary-foreground">
            WTF
          </span>
          <div className="text-xs/relaxed">
            <div className="text-sm font-medium">Webhook Testing Facility</div>
            <div className="text-muted-foreground">
              Standard Webhooks Diagnostic Inspector · Cloudflare Workers + SQLite DO
            </div>
          </div>
        </div>
        <nav className="flex flex-wrap gap-1">
          <Link to="/" {...tab}>
            Live Inspector
          </Link>
          <Link to="/playground" {...tab}>
            Paste & Diagnose (Offline)
          </Link>
        </nav>
      </header>
      <main className="mx-auto max-w-screen-2xl px-5 py-4 text-xs/relaxed">
        <Outlet />
      </main>
    </AppStateProvider>
  )
}

const rootRoute = createRootRoute({
  validateSearch,
  component: Layout,
  notFoundComponent: () => (
    <Empty>
      <EmptyDescription>Page not found.</EmptyDescription>
    </Empty>
  ),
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
