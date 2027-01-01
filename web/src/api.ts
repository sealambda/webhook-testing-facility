import type {
  AuthStatus,
  EventDetail,
  FacilitiesResponse,
  FacilityConfig,
  FacilityConfigResponse,
  KeyUpdate,
  ListEventsResponse,
} from '../../src/api.ts'

const TOKEN_STORAGE_KEY = 'wtf_read_token'

export function getStoredToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token)
    else window.sessionStorage.removeItem(TOKEN_STORAGE_KEY)
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

function apiPrefix(binId: string): string {
  return binId === 'default' || binId.trim() === ''
    ? '/api'
    : `/api/facilities/${encodeURIComponent(binId.trim())}`
}

async function apiFetch<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const resp = await fetch(path, { ...init, headers })
  if (!resp.ok) {
    let message = `HTTP ${resp.status}`
    try {
      const errBody = (await resp.json()) as { message?: string; error?: string }
      message = errBody.message ?? errBody.error ?? message
    } catch {
      // Ignore parse error.
    }
    throw new Error(message)
  }
  return (await resp.json()) as T
}

export function fetchAuthStatus(binId: string, token: string): Promise<AuthStatus> {
  return apiFetch<AuthStatus>(`${apiPrefix(binId)}/auth/status`, token)
}

export function fetchFacilities(token: string): Promise<FacilitiesResponse> {
  return apiFetch<FacilitiesResponse>('/api/facilities', token)
}

export function fetchConfig(binId: string, token: string): Promise<FacilityConfigResponse> {
  return apiFetch<FacilityConfigResponse>(`${apiPrefix(binId)}/config`, token)
}

export function patchConfig(
  binId: string,
  token: string,
  patch: Partial<Omit<FacilityConfig, 'bin_id' | 'created_at' | 'updated_at'>>,
): Promise<FacilityConfigResponse> {
  return apiFetch<FacilityConfigResponse>(`${apiPrefix(binId)}/config`, token, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

/** Creates the bin, or changes nothing if it exists. */
export function createBin(binId: string, token: string): Promise<FacilityConfigResponse> {
  return apiFetch<FacilityConfigResponse>(`/api/facilities/${encodeURIComponent(binId)}`, token, {
    method: 'PUT',
  })
}

export function replaceIngestToken(binId: string, token: string): Promise<FacilityConfigResponse> {
  return apiFetch<FacilityConfigResponse>(`${apiPrefix(binId)}/ingest-token`, token, {
    method: 'PUT',
  })
}

export function putKeys(
  binId: string,
  token: string,
  keys: KeyUpdate[],
): Promise<FacilityConfigResponse> {
  return apiFetch<FacilityConfigResponse>(`${apiPrefix(binId)}/keys`, token, {
    method: 'PUT',
    body: JSON.stringify(keys),
  })
}

export function fetchEvents(
  binId: string,
  token: string,
  filters: {
    limit?: number | undefined
    sinceSeq?: number | undefined
    webhookIdContains?: string | undefined
    sigStatus?: string | undefined
  } = {},
): Promise<ListEventsResponse> {
  const params = new URLSearchParams()
  params.set('limit', String(filters.limit ?? 100))
  if (filters.sinceSeq !== undefined) params.set('since_seq', String(filters.sinceSeq))
  if (filters.webhookIdContains) params.set('webhook_id_contains', filters.webhookIdContains)
  if (filters.sigStatus) params.set('sig_status', filters.sigStatus)
  return apiFetch<ListEventsResponse>(`${apiPrefix(binId)}/events?${params.toString()}`, token)
}

export function fetchEventDetail(
  binId: string,
  token: string,
  eventId: string,
): Promise<EventDetail> {
  return apiFetch<EventDetail>(`${apiPrefix(binId)}/events/${encodeURIComponent(eventId)}`, token)
}

export function clearEvents(
  binId: string,
  token: string,
): Promise<{ bin_id: string; deleted: number }> {
  return apiFetch<{ bin_id: string; deleted: number }>(`${apiPrefix(binId)}/events`, token, {
    method: 'DELETE',
  })
}
