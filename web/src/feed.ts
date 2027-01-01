import type { EventSummary, ListEventsResponse, RetryChainSummary } from '../../src/api.ts'

/** Joins the pages of the feed, newest event first. A reload can move an event to another page. */
export function mergeEventPages({
  pages,
}: {
  pages: ListEventsResponse[]
}): ListEventsResponse | undefined {
  const [first] = pages
  if (!first) return undefined
  const events = new Map<string, EventSummary>()
  const chains = new Map<string, RetryChainSummary>()
  for (const page of pages) {
    for (const ev of page.events) if (!events.has(ev.event_id)) events.set(ev.event_id, ev)
    // The last page was loaded last, so its chains are the newest.
    for (const chain of page.retry_chains) chains.set(chain.webhook_id, chain)
  }
  return {
    ...first,
    events: [...events.values()],
    retry_chains: [...chains.values()],
    has_more: pages.at(-1)?.has_more ?? false,
  }
}

/**
 * The rows of the feed in the order on the screen. Each item holds one event or, if `grouped`, every
 * event with the same webhook-id, at the place of the first one.
 */
export function buildFeedItems(events: readonly EventSummary[], grouped: boolean) {
  const items: EventSummary[][] = []
  const groups = new Map<string, EventSummary[]>()
  for (const ev of events) {
    const group = grouped && ev.webhook_id !== null ? groups.get(ev.webhook_id) : undefined
    if (group) {
      group.push(ev)
      continue
    }
    const item = [ev]
    items.push(item)
    if (ev.webhook_id !== null) groups.set(ev.webhook_id, item)
  }
  return items
}
