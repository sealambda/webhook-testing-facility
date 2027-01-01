import {
  infiniteQueryOptions,
  keepPreviousData,
  QueryClient,
  queryOptions,
} from '@tanstack/react-query'
import {
  fetchAuthStatus,
  fetchConfig,
  fetchEventDetail,
  fetchEvents,
  fetchFacilities,
} from './api.ts'
import { mergeEventPages } from './feed.ts'

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      // A wrong token must show at once, and only the Auto-refresh checkbox may reload by itself.
      queries: { retry: false, refetchOnWindowFocus: false },
    },
  })
}

// The token is in no key, so a login and Disconnect clear the whole cache.

export const authQuery = (bin: string, token: string) =>
  queryOptions({
    queryKey: ['auth', bin],
    queryFn: () => fetchAuthStatus(bin, token),
    staleTime: Number.POSITIVE_INFINITY,
  })

export const facilityKey = (bin: string) => ['facility', bin]
export const eventsKey = (bin: string) => [...facilityKey(bin), 'events'] as const

export const configQuery = (bin: string, token: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'config'],
    queryFn: () => fetchConfig(bin, token),
  })

/** The same for every bin, so it is not under the key of one. */
export const facilitiesQuery = (token: string) =>
  queryOptions({
    queryKey: ['facilities'],
    queryFn: () => fetchFacilities(token),
  })

/** The newest events first. Each further page holds older ones. */
export const eventsQuery = (
  bin: string,
  token: string,
  filters: { sigStatus: string | undefined; webhookIdContains: string | undefined },
) =>
  infiniteQueryOptions({
    queryKey: [...eventsKey(bin), filters],
    queryFn: ({ pageParam }) => fetchEvents(bin, token, { ...filters, beforeSeq: pageParam }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage) => (lastPage.has_more ? lastPage.events.at(-1)?.seq : undefined),
    select: mergeEventPages,
    placeholderData: keepPreviousData,
  })

/**
 * Asks only if anything changed since `sinceSeq`. The list itself reads hundreds of rows, and a tab
 * that polls it all day would use up the daily limit of the free tier, which also stops the ingest.
 */
export const latestSeqQuery = (bin: string, token: string, sinceSeq: number) =>
  queryOptions({
    // Not under `facilityKey`, because a change of this query is what reloads the events.
    queryKey: ['latest-seq', bin, sinceSeq],
    queryFn: async () => (await fetchEvents(bin, token, { sinceSeq, limit: 1 })).latest_seq,
  })

export const eventDetailQuery = (bin: string, token: string, eventId: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'event', eventId],
    queryFn: () => fetchEventDetail(bin, token, eventId),
  })
