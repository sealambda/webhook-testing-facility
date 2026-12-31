import { QueryClient, queryOptions } from '@tanstack/react-query'
import { fetchAuthStatus, fetchConfig, fetchEventDetail, fetchEvents } from './api.ts'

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

export const eventsQuery = (
  bin: string,
  token: string,
  filters: { sigStatus: string | undefined; webhookId: string | undefined },
) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'events', filters],
    queryFn: () => fetchEvents(bin, token, filters),
  })

export const eventDetailQuery = (bin: string, token: string, eventId: string) =>
  queryOptions({
    queryKey: [...facilityKey(bin), 'event', eventId],
    queryFn: () => fetchEventDetail(bin, token, eventId),
  })
