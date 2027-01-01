import { keepPreviousData, QueryClient, queryOptions } from '@tanstack/react-query'
import {
  fetchAuthStatus,
  fetchConfig,
  fetchEventDetail,
  fetchEvents,
  fetchFacilities,
} from './api.ts'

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

export const configQuery = (bin: string, token: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'config'],
    queryFn: () => fetchConfig(bin, token),
  })

/** The same for every bin, but under the key of one, so that Refresh also finds new bins. */
export const facilitiesQuery = (bin: string, token: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'facilities'],
    queryFn: () => fetchFacilities(token),
  })

export const eventsQuery = (
  bin: string,
  token: string,
  filters: { sigStatus: string | undefined; webhookIdContains: string | undefined },
) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'events', filters],
    queryFn: () => fetchEvents(bin, token, filters),
    placeholderData: keepPreviousData,
  })

/**
 * Asks only if anything changed since `sinceSeq`. The list itself reads hundreds of rows, and a tab
 * that polls it all day would use up the daily limit of the free tier, which also stops the ingest.
 */
export const latestSeqQuery = (bin: string, token: string, sinceSeq: number) =>
  queryOptions({
    // Not under `facilityKey`, because a change of this query is what invalidates that key.
    queryKey: ['latest-seq', bin, sinceSeq],
    queryFn: async () => (await fetchEvents(bin, token, { sinceSeq, limit: 1 })).latest_seq,
  })

export const eventDetailQuery = (bin: string, token: string, eventId: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'event', eventId],
    queryFn: () => fetchEventDetail(bin, token, eventId),
  })
