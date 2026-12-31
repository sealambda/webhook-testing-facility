import { createContext, type ReactNode, use, useState } from 'react'
import { getStoredToken } from './api.ts'
import { INITIAL_DRAFT, type PlaygroundDraft } from './playground-draft.ts'

/** What must survive a switch between the two pages, but must never be in the URL. */
interface AppState {
  token: string
  /** Set by Disconnect. Without it, Cloudflare Access would sign in again at once. */
  disconnected: boolean
  groupByRetry: boolean
  autoRefresh: boolean
  /** Holds signing secrets, so it stays in memory only. */
  draft: PlaygroundDraft
}

type Patch = Partial<AppState> | ((state: AppState) => Partial<AppState>)

const AppStateContext = createContext<[AppState, (patch: Patch) => void] | null>(null)

export function AppStateProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AppState>(() => ({
    token: getStoredToken(),
    disconnected: false,
    groupByRetry: false,
    autoRefresh: false,
    draft: INITIAL_DRAFT,
  }))
  const patchState = (patch: Patch) => {
    setState((prev) => ({ ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) }))
  }
  return <AppStateContext value={[state, patchState]}>{children}</AppStateContext>
}

export function useAppState() {
  const value = use(AppStateContext)
  if (!value) throw new Error('useAppState needs an AppStateProvider.')
  return value
}
