import { type Context, Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { methodNotAllowed } from 'hono/method-not-allowed'
import type {
  AuthMethod,
  AuthStatus,
  FacilitiesResponse,
  FacilityConfig,
  FacilityConfigResponse,
} from './api.ts'
import {
  DEFAULT_BIN_ID,
  type FacilityCredentials,
  getEnvDefaults,
  isValidBinId,
  listConfiguredBins,
  resolveFacilityCredentials,
} from './config.ts'
import { generateEventId, generateIngestToken, timingSafeEqualString } from './crypto-utils.ts'
import {
  ConfigValidationError,
  FacilityDO,
  validateConfigPatch,
  validateKeys,
} from './facility-do.ts'
import { concatBytes } from './verify/base64.ts'
import { verifyWebhook } from './verify/engine.ts'
import type { Verdict } from './verify/types.ts'

export { FacilityDO }

type AppEnv = {
  Bindings: Cloudflare.Env
  Variables: { creds: FacilityCredentials }
}

const VALID_VERDICTS = new Set<string>([
  'VALID',
  'VALID_WITH_WARNINGS',
  'INVALID',
  'UNVERIFIED_NO_KEYS',
] satisfies Verdict[])

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  })
}

function errorResponse(
  status: number,
  error: string,
  message: string,
  headers?: Record<string, string>,
): Response {
  return jsonResponse({ error, message }, status, headers)
}

function getFacilityStub(c: Context<AppEnv>): DurableObjectStub<FacilityDO> {
  return c.env.FACILITY_DO.getByName(c.var.creds.binId)
}

/**
 * The Durable Object that remembers which bins exist, because a Worker cannot list its objects, and
 * their saved credentials. Those are not in the object of the bin, because an ingest URL with a
 * wrong token would then create a database for every bin ID that a stranger tries.
 * No bin ID can contain a colon, so this name never collides with a facility.
 */
const REGISTRY_ID = ':registry'

function getRegistryStub(env: Cloudflare.Env): DurableObjectStub<FacilityDO> {
  return env.FACILITY_DO.getByName(REGISTRY_ID)
}

/** The bins that this isolate has registered, so only the first webhook of a bin writes them. */
const registeredBins = new Set<string>()

async function registerBin(env: Cloudflare.Env, binId: string): Promise<void> {
  if (binId === DEFAULT_BIN_ID || registeredBins.has(binId)) return
  await getRegistryStub(env).registerBin(binId)
  registeredBins.add(binId)
}

function withCredentials(
  config: FacilityConfig,
  creds: FacilityCredentials,
): FacilityConfigResponse {
  return {
    ...config,
    ingest_token: creds.ingestToken || null,
    // Only the id and the status of a key, never its `whsec_` secret.
    configured_keys: creds.keys.map(({ id, status }) => ({ id, status })),
  }
}

async function readAuthMethod(
  c: Context<AppEnv>,
  { readToken }: FacilityCredentials,
): Promise<AuthMethod> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('Authorization')?.trim() ?? '')?.[1]
  if (bearer !== undefined && (await timingSafeEqualString(bearer, readToken))) {
    return 'bearer'
  }
  if (
    getEnvDefaults(c.env).allowCfAccessAuth &&
    c.req.header('Cf-Access-Authenticated-User-Email')
  ) {
    return 'cf_access'
  }
  return 'none'
}

/** Resolves the facility of the path: `:binId`, or the default one for a path without it. */
const resolveFacility = createMiddleware<AppEnv>(async (c, next) => {
  const binId = c.req.param('binId') ?? DEFAULT_BIN_ID
  if (!isValidBinId(binId)) {
    return errorResponse(400, 'INVALID_BIN_ID', 'Invalid facility bin identifier.')
  }
  c.set('creds', resolveFacilityCredentials(c.env, binId))
  return next()
})

const unauthorized = () =>
  errorResponse(401, 'UNAUTHORIZED', 'Missing or invalid Bearer READ_TOKEN.')

const requireReadToken = createMiddleware<AppEnv>(async (c, next) => {
  if ((await readAuthMethod(c, c.var.creds)) === 'none') return unauthorized()
  return next()
})

/**
 * Not part of `resolveFacility`, because only the routes that need the ingest token or the keys
 * should pay for the request. Not cached, so that a replaced token stops at once.
 */
const loadSavedCredentials = createMiddleware<AppEnv>(async (c, next) => {
  const { creds } = c.var
  c.set('creds', { ...creds, ...(await getRegistryStub(c.env).getCredentials(creds.binId)) })
  return next()
})

async function readBodyWithCap(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get('Content-Length')) > maxBytes) return null
  if (!request.body) return new Uint8Array(0)

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) return concatBytes(chunks)
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
}

// The body comes from `c.req.raw`, because verification needs the exact bytes, so no Hono body helper
// may touch it. The runtime gives the headers sorted, in lowercase, and with repeated ones joined.
async function ingest(c: Context<AppEnv>): Promise<Response> {
  const { binId, ingestToken, keys } = c.var.creds
  if (!ingestToken) {
    return errorResponse(
      503,
      'INGEST_TOKEN_NOT_CONFIGURED',
      'This facility has no ingest token. Create its ingest URL in the inspector.',
    )
  }
  if (!(await timingSafeEqualString(c.req.param('ingestToken') ?? '', ingestToken))) {
    return errorResponse(401, 'UNAUTHORIZED', 'Invalid ingest token.')
  }

  const { maxBodyBytes } = getEnvDefaults(c.env)
  const rawBody = await readBodyWithCap(c.req.raw, maxBodyBytes)
  if (rawBody === null) {
    return errorResponse(
      413,
      'PAYLOAD_TOO_LARGE',
      `Request body exceeds the maximum allowed size of ${maxBodyBytes} bytes.`,
    )
  }

  const receivedAt = Date.now()
  const headers = [...c.req.raw.headers]
  const verification = await verifyWebhook({
    headers,
    rawBody,
    keys,
    receivedAtMs: receivedAt,
    nowMs: receivedAt,
  })
  const stored = await getFacilityStub(c).ingestEvent({
    binId,
    eventId: generateEventId(),
    receivedAt,
    httpMethod: c.req.method,
    headers,
    rawBody,
    verification,
  })

  // After the event is stored, and not awaited: the list of bins must never fail or slow a webhook.
  c.executionCtx.waitUntil(registerBin(c.env, binId))

  // The chaos delay runs in the Worker, so the Durable Object stays unblocked.
  if (stored.response_delay_ms > 0) {
    await scheduler.wait(stored.response_delay_ms)
  }
  if (stored.response_status === 204) {
    return new Response(null, { status: 204, headers: SECURITY_HEADERS })
  }
  return jsonResponse(
    {
      received: true,
      event_id: stored.event_id,
      seq: stored.seq,
      verdict: stored.verdict,
      rotation_state: verification.rotationState,
    },
    stored.response_status,
  )
}

// Mounted twice, for the default facility and for `:binId`. Every route names its own middleware:
// a wildcard `use` on the `/api` mount would also run for `/api/facilities/*`, with the credentials
// of the wrong facility. `/auth/status` is open, because the inspector calls it before the login.
const facilityApi = new Hono<AppEnv>()

facilityApi.get('/auth/status', resolveFacility, async (c) => {
  const { binId, readToken } = c.var.creds
  const method = await readAuthMethod(c, c.var.creds)
  return jsonResponse({
    bin_id: binId,
    authorized: method !== 'none',
    auth_method: method,
    cf_access_enabled: getEnvDefaults(c.env).allowCfAccessAuth,
    read_token_configured: readToken.length > 0,
  } satisfies AuthStatus)
})

facilityApi.get('/events', resolveFacility, requireReadToken, async (c) => {
  // An empty parameter counts as absent.
  const sinceSeq = c.req.query('since_seq') || undefined
  const limit = c.req.query('limit') || undefined
  const sigStatus = c.req.query('sig_status') || undefined
  if (sinceSeq !== undefined && !/^[0-9]+$/.test(sinceSeq)) {
    return errorResponse(400, 'INVALID_QUERY', 'since_seq must be a non-negative integer.')
  }
  if (limit !== undefined && !/^[0-9]+$/.test(limit)) {
    return errorResponse(400, 'INVALID_QUERY', 'limit must be a positive integer.')
  }
  if (sigStatus !== undefined && !VALID_VERDICTS.has(sigStatus)) {
    return errorResponse(
      400,
      'INVALID_QUERY',
      `sig_status must be one of: ${[...VALID_VERDICTS].join(', ')}.`,
    )
  }
  return jsonResponse(
    await getFacilityStub(c).listEvents({
      binId: c.var.creds.binId,
      sinceSeq: sinceSeq === undefined ? undefined : Number(sinceSeq),
      limit: limit === undefined ? undefined : Number(limit),
      webhookId: c.req.query('webhook_id'),
      webhookIdContains: c.req.query('webhook_id_contains'),
      sigStatus: sigStatus as Verdict | undefined,
    }),
  )
})

facilityApi.delete('/events', resolveFacility, requireReadToken, async (c) => {
  const { deleted } = await getFacilityStub(c).clearEvents()
  return jsonResponse({ bin_id: c.var.creds.binId, deleted })
})

facilityApi.get('/events/:eventId', resolveFacility, requireReadToken, async (c) => {
  const eventId = c.req.param('eventId')
  const detail = await getFacilityStub(c).getEvent(eventId, Date.now())
  return detail
    ? jsonResponse(detail)
    : errorResponse(404, 'EVENT_NOT_FOUND', `Event "${eventId}" was not found.`)
})

async function configResponse(c: Context<AppEnv>): Promise<Response> {
  const { creds } = c.var
  return jsonResponse(withCredentials(await getFacilityStub(c).getConfig(creds.binId), creds))
}

async function changeWithJson(
  c: Context<AppEnv>,
  change: (body: unknown) => Promise<Response>,
): Promise<Response> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return errorResponse(400, 'INVALID_JSON', 'Request body must be valid JSON.')
  }
  try {
    return await change(body)
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      return errorResponse(400, 'INVALID_CONFIG', err.message)
    }
    throw err
  }
}

facilityApi.get('/config', resolveFacility, requireReadToken, loadSavedCredentials, configResponse)

facilityApi.patch('/config', resolveFacility, requireReadToken, loadSavedCredentials, (c) =>
  changeWithJson(c, async (body) => {
    const { creds } = c.var
    const patch = validateConfigPatch(body)
    const updated = await getFacilityStub(c).updateConfig(patch, creds.binId)
    return jsonResponse(withCredentials(updated, creds))
  }),
)

// The writes below are PUT and never POST: behind Cloudflare Access, a browser sends a POST from
// another site with the cookie of the user, and asks for permission only before a PUT.
facilityApi.put('/keys', resolveFacility, requireReadToken, loadSavedCredentials, (c) =>
  changeWithJson(c, async (body) => {
    const { creds } = c.var
    const keys = validateKeys(body, creds.keys)
    await getRegistryStub(c.env).saveCredentials(creds.binId, { keys })
    c.set('creds', { ...creds, keys })
    return configResponse(c)
  }),
)

facilityApi.put(
  '/ingest-token',
  resolveFacility,
  requireReadToken,
  async (c, next) => {
    await getRegistryStub(c.env).saveCredentials(c.var.creds.binId, {
      ingestToken: generateIngestToken(),
    })
    return next()
  },
  loadSavedCredentials,
  configResponse,
)

const app = new Hono<AppEnv>()

app.use(
  methodNotAllowed({
    app,
    onMethodNotAllowed: (_c, methods) => {
      const allow = methods.join(', ')
      return errorResponse(405, 'METHOD_NOT_ALLOWED', `Allowed methods: ${allow}.`, {
        Allow: allow,
      })
    },
  }),
)
// An unexpected error leaves the Worker, so Cloudflare counts it as an exception and
// `wrangler tail` shows it. Hono's default handler would answer 500 and hide it from both.
app.onError((err) => {
  throw err
})

app.get('/health', () => jsonResponse({ status: 'ok', service: 'webhook-testing-facility' }))
app.post('/in/:ingestToken', resolveFacility, loadSavedCredentials, ingest)
app.post('/in/:binId/:ingestToken', resolveFacility, loadSavedCredentials, ingest)
app.get('/api/facilities', async (c) => {
  const canRead = async (binId: string) =>
    (await readAuthMethod(c, resolveFacilityCredentials(c.env, binId))) !== 'none'

  const configured = new Set([DEFAULT_BIN_ID, ...listConfiguredBins(c.env)])
  const bins: string[] = []
  for (const binId of configured) {
    if (await canRead(binId)) bins.push(binId)
  }
  // All other bins share one token. The registry ID is never configured, so it stands for them.
  const canReadShared = await canRead(REGISTRY_ID)
  if (canReadShared) {
    const registered = await getRegistryStub(c.env).listBins()
    bins.push(...registered.filter((binId) => !configured.has(binId)))
  }
  if (!canReadShared && bins.length === 0) return unauthorized()
  return jsonResponse({ bins } satisfies FacilitiesResponse)
})
app.put(
  '/api/facilities/:binId',
  resolveFacility,
  requireReadToken,
  async (c, next) => {
    const { binId } = c.var.creds
    if (binId !== DEFAULT_BIN_ID && !listConfiguredBins(c.env).includes(binId)) {
      await getRegistryStub(c.env).createBin(binId, generateIngestToken())
    }
    return next()
  },
  loadSavedCredentials,
  configResponse,
)
app.route('/api/facilities/:binId', facilityApi)
app.route('/api', facilityApi)

// The inspector page answers every other path, but never one of the API.
const notFound = () => errorResponse(404, 'NOT_FOUND', 'Endpoint not found.')
app.all('/health', notFound)
app.all('/in/*', notFound)
app.all('/api/*', notFound)
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

export default app satisfies ExportedHandler<Cloudflare.Env>
