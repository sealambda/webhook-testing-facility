import type { Verdict } from '../../src/verify/types.ts'

/** The state of the inspector that a link can share. A token must never be part of it. */
export interface InspectorSearch {
  bin?: string | undefined
  event?: string | undefined
  verdict?: Verdict | undefined
  webhook_id?: string | undefined
}
