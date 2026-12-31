import { Link } from '@tanstack/react-router'
import { cn } from 'cn'
import { type ReactNode, type Ref, useEffect, useRef } from 'react'
import { Button, buttonVariants } from './components/ui/button.tsx'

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
          <h1 className="text-sm font-semibold tracking-tight">Webhook Testing Facility</h1>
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
      {right && <div className="flex flex-wrap items-center gap-1.5">{right}</div>}
    </header>
  )
}

export function HeaderPopover(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  trigger: ReactNode
  triggerVariant?: 'outline' | 'ghost'
  triggerSize?: 'default' | 'sm' | 'icon' | 'icon-sm'
  triggerClassName?: string | undefined
  triggerLabel?: string | undefined
  triggerRef?: Ref<HTMLButtonElement> | undefined
  align?: 'left' | 'right'
  className?: string | undefined
  children: ReactNode
}) {
  const {
    open,
    onOpenChange,
    trigger,
    triggerVariant = 'outline',
    triggerSize = 'sm',
    triggerClassName,
    triggerLabel,
    triggerRef,
    align = 'right',
    className,
    children,
  } = props
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (ev: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        onOpenChange(false)
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onOpenChange(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, onOpenChange])

  return (
    <div ref={containerRef} className="relative">
      <Button
        ref={triggerRef}
        variant={triggerVariant}
        size={triggerSize}
        aria-expanded={open}
        aria-label={triggerLabel}
        className={triggerClassName}
        onClick={() => onOpenChange(!open)}
      >
        {trigger}
      </Button>
      {open && (
        <div
          className={cn(
            'absolute top-full z-30 mt-1.5 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg',
            align === 'left' ? 'left-0' : 'right-0',
            className,
          )}
        >
          {children}
        </div>
      )}
    </div>
  )
}
