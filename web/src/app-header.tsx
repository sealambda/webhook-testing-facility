import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { buttonVariants } from './components/ui/button.tsx'

export function AppHeader({ right }: { right?: ReactNode }) {
  // `search` keeps the facility, the event and the filters while the other page is open.
  const tab = {
    className: buttonVariants({
      variant: 'ghost',
      size: 'sm',
      className:
        'text-muted-foreground aria-[current=page]:bg-muted aria-[current=page]:text-foreground',
    }),
    activeOptions: { exact: true, includeSearch: false },
    search: true,
  } as const

  return (
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2">
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="rounded-sm bg-primary px-1.5 py-0.5 font-mono text-xs font-semibold text-primary-foreground">
            WTF
          </span>
          <h1 className="text-sm font-semibold tracking-tight max-sm:sr-only">
            Webhook Testing Facility
          </h1>
        </div>
        <span aria-hidden className="hidden h-4 w-px bg-border sm:block" />
        <nav aria-label="Primary" className="flex items-center gap-1">
          <Link to="/" {...tab}>
            Inspector
          </Link>
          <Link to="/playground" {...tab}>
            Playground
          </Link>
        </nav>
      </div>
      {right && (
        <div className="flex min-w-0 grow flex-wrap items-center justify-end gap-1.5">{right}</div>
      )}
    </header>
  )
}
