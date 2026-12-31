import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router'
import { AppHeader } from './app-header.tsx'
import { AppStateProvider } from './app-state.tsx'
import { Empty, EmptyDescription } from './components/ui/empty.tsx'
import { InspectorPage } from './inspector.tsx'
import { PlaygroundPage } from './playground.tsx'
import { VERDICTS } from './report.tsx'
import type { InspectorSearch } from './search.ts'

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
  return (
    <AppStateProvider>
      <div className="flex min-h-dvh flex-col bg-background text-xs/relaxed lg:h-dvh lg:overflow-hidden">
        <Outlet />
      </div>
    </AppStateProvider>
  )
}

const rootRoute = createRootRoute({
  validateSearch,
  component: Layout,
  notFoundComponent: () => (
    <>
      <AppHeader />
      <main className="p-6">
        <Empty>
          <EmptyDescription>Page not found.</EmptyDescription>
        </Empty>
      </main>
    </>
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
