import { type Context, Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { methodNotAllowed } from 'hono/method-not-allowed'
import type {
  AuthMethod,
  AuthStatus,
  FacilitiesResponse,
  FacilityConfig,
  FacilityConfigResponse,
  TestWebhookResponse,
} from './api.ts'
import { verifyCfAccessJwt } from './cf-access.ts'
import {
  DEFAULT_BIN_ID,
  type FacilityCredentials,
  getEnvDefaults,
  isValidBinId,
  listConfiguredBins,
  resolveFacilityCredentials,
  type SavedCredentials,
} from './config.ts'
import { generateEventId, generateIngestToken, timingSafeEqualString } from './crypto-utils.ts'
import {
  ConfigValidationError,
  FacilityDO,
  validateConfigPatch,
  validateKeys,
} from './facility-do.ts'
import { buildTestWebhook } from './test-webhook.ts'
import { concatBytes } from './verify/base64.ts'
import { verifyWebhook } from './verify/engine.ts'
import { decodeKeyMaterial } from './verify/keys.ts'
import type { Verdict } from './verify/types.ts'

export { FacilityDO }

type AppEnv = {
  Bindings: Cloudflare.Env
  Variables: {
    creds: FacilityCredentials
    /** Whether the registry lists the bin. Set by `loadSavedCredentials`. */
    registered: boolean
    /** Set by `hasCfAccess`. */
    cfAccessResult: Promise<boolean> | undefined
  }
}

/** How long a replaced ingest token keeps working, if somebody asks for that. */
const OLD_INGEST_TOKEN_MS = 24 * 3_600_000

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

/** Undefined if the parameter is absent or empty, and null if it is not valid. */
function parseSafeIntQuery(raw: string | undefined, min: number): number | null | undefined {
  if (!raw) return undefined
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN
  return Number.isSafeInteger(value) && value >= min ? value : null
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

/** A bin that exists without the registry, so nobody can create or delete it. */
function isFixedBin(env: Cloudflare.Env, binId: string): boolean {
  return binId === DEFAULT_BIN_ID || listConfiguredBins(env).includes(binId)
}

function withCredentials(
  config: FacilityConfig,
  creds: FacilityCredentials,
): FacilityConfigResponse {
  return {
    ...config,
    ingest_token: creds.ingestToken || null,
    old_ingest_token_expires_at: creds.oldIngestToken?.expiresAt ?? null,
    // Never the secret itself.
    configured_keys: creds.keys.map(({ id, status, secret }) => {
      const scheme = decodeKeyMaterial(secret)?.scheme
      return { id, status, ...(scheme && { scheme }) }
    }),
  }
}

/** Checks the JWT of Cloudflare Access once per request, because `/api/facilities` asks per bin. */
function hasCfAccess(c: Context<AppEnv>): Promise<boolean> {
  let result = c.get('cfAccessResult')
  if (!result) {
    const { cfAccess } = getEnvDefaults(c.env)
    const jwt = c.req.header('Cf-Access-Jwt-Assertion')
    result = cfAccess && jwt ? verifyCfAccessJwt(jwt, cfAccess) : Promise.resolve(false)
    c.set('cfAccessResult', result)
  }
  return result
}

async function readAuthMethod(
  c: Context<AppEnv>,
  { readToken }: FacilityCredentials,
): Promise<AuthMethod> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(c.req.header('Authorization')?.trim() ?? '')?.[1]
  if (bearer !== undefined && (await timingSafeEqualString(bearer, readToken))) {
    return 'bearer'
  }
  return (await hasCfAccess(c)) ? 'cf_access' : 'none'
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
 * should pay for the request. Not cached, so that a replaced token stops on time.
 */
const loadSavedCredentials = createMiddleware<AppEnv>(async (c, next) => {
  const { registered, credentials } = await getRegistryStub(c.env).getBin(c.var.creds.binId)
  const creds = { ...c.var.creds, ...credentials }
  if (creds.oldIngestToken && creds.oldIngestToken.expiresAt <= Date.now()) {
    creds.oldIngestToken = null
  }
  c.set('creds', creds)
  c.set('registered', registered)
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

/** Verifies and stores a webhook that may enter the facility. */
async function receive(c: Context<AppEnv>, headers: [string, string][], rawBody: Uint8Array) {
  const { binId, keys } = c.var.creds
  const receivedAt = Date.now()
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
    httpMethod: 'POST',
    headers,
    rawBody,
    verification,
  })
  // After the event is stored, and not awaited: the list of bins must never fail or slow a webhook.
  if (!c.var.registered && !isFixedBin(c.env, binId)) {
    c.executionCtx.waitUntil(getRegistryStub(c.env).registerBin(binId))
  }
  return { stored, verification }
}

// The body comes from `c.req.raw`, because verification needs the exact bytes, so no Hono body helper
// may touch it. The runtime gives the headers sorted, in lowercase, and with repeated ones joined.
async function ingest(c: Context<AppEnv>): Promise<Response> {
  const { ingestToken, oldIngestToken } = c.var.creds
  if (!ingestToken) {
    return errorResponse(
      503,
      'INGEST_TOKEN_NOT_CONFIGURED',
      'This facility has no ingest token. Create its ingest URL in the inspector.',
    )
  }
  const provided = c.req.param('ingestToken') ?? ''
  if (
    !(await timingSafeEqualString(provided, ingestToken)) &&
    !(await timingSafeEqualString(provided, oldIngestToken?.token ?? ''))
  ) {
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

  const { stored, verification } = await receive(c, [...c.req.raw.headers], rawBody)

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
  const sinceSeq = parseSafeIntQuery(c.req.query('since_seq'), 0)
  const beforeSeq = parseSafeIntQuery(c.req.query('before_seq'), 1)
  const limit = parseSafeIntQuery(c.req.query('limit'), 1)
  const sigStatus = c.req.query('sig_status') || undefined
  if (sinceSeq === null) {
    return errorResponse(400, 'INVALID_QUERY', 'since_seq must be a non-negative integer.')
  }
  if (beforeSeq === null) {
    return errorResponse(400, 'INVALID_QUERY', 'before_seq must be a positive integer.')
  }
  if (limit === null) {
    return errorResponse(400, 'INVALID_QUERY', 'limit must be a positive integer.')
  }
  if (sinceSeq !== undefined && beforeSeq !== undefined) {
    return errorResponse(400, 'INVALID_QUERY', 'Use either since_seq or before_seq, not both.')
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
      sinceSeq,
      beforeSeq,
      limit,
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

/** A fixed bin is listed without the registry, and must not use up a place of its list. */
function saveCredentials(c: Context<AppEnv>, patch: SavedCredentials): Promise<void> {
  const { binId } = c.var.creds
  return getRegistryStub(c.env).saveCredentials(binId, patch, !isFixedBin(c.env, binId))
}

// The writes below are PUT and never POST: behind Cloudflare Access, a browser sends a POST from
// another site with the cookie of the user, and asks for permission only before a PUT.
facilityApi.put('/keys', resolveFacility, requireReadToken, loadSavedCredentials, (c) =>
  changeWithJson(c, async (body) => {
    const { creds } = c.var
    const keys = validateKeys(body, creds.keys)
    await saveCredentials(c, { keys })
    c.set('creds', { ...creds, keys })
    return configResponse(c)
  }),
)

facilityApi.put(
  '/ingest-token',
  resolveFacility,
  requireReadToken,
  loadSavedCredentials,
  async (c) => {
    const { creds } = c.var
    const keepOld = c.req.query('keep_old') || 'false'
    if (keepOld !== 'true' && keepOld !== 'false') {
      return errorResponse(400, 'INVALID_QUERY', 'keep_old must be true or false.')
    }
    const change = {
      ingestToken: generateIngestToken(),
      // Null also stops the token of an earlier replacement.
      oldIngestToken:
        keepOld === 'true' && creds.ingestToken
          ? { token: creds.ingestToken, expiresAt: Date.now() + OLD_INGEST_TOKEN_MS }
          : null,
    }
    await saveCredentials(c, change)
    c.set('creds', { ...creds, ...change })
    return configResponse(c)
  },
)

/** Stores a signed webhook as if a sender had sent it. No request leaves the Worker. */
facilityApi.put(
  '/test-webhook',
  resolveFacility,
  requireReadToken,
  loadSavedCredentials,
  async (c) => {
    const { keys } = c.var.creds
    const webhook = await buildTestWebhook(keys, Date.now())
    if (!webhook) {
      const onlyPublic = keys.some(({ secret }) => decodeKeyMaterial(secret))
      return errorResponse(
        409,
        'NO_SIGNING_KEY',
        onlyPublic
          ? 'This facility has only public "whpk_" keys, which cannot sign. Add a "whsec_" key, then send the test webhook.'
          : 'This facility has no usable signing key. Add one, then send the test webhook.',
      )
    }
    const { stored } = await receive(c, webhook.headers, webhook.rawBody)
    return jsonResponse({
      event_id: stored.event_id,
      verdict: stored.verdict,
    } satisfies TestWebhookResponse)
  },
)

facilityApi.put(
  '/events/verification',
  resolveFacility,
  requireReadToken,
  loadSavedCredentials,
  async (c) => {
    const afterSeq = parseSafeIntQuery(c.req.query('after_seq'), 0)
    if (afterSeq === null) {
      return errorResponse(400, 'INVALID_QUERY', 'after_seq must be a non-negative integer.')
    }
    return jsonResponse(await getFacilityStub(c).reverifyEvents(afterSeq ?? 0, c.var.creds.keys))
  },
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
    if (!isFixedBin(c.env, binId)) {
      await getRegistryStub(c.env).createBin(binId, generateIngestToken())
    }
    return next()
  },
  loadSavedCredentials,
  configResponse,
)
app.delete('/api/facilities/:binId', resolveFacility, requireReadToken, async (c) => {
  const { binId } = c.var.creds
  if (isFixedBin(c.env, binId)) {
    return errorResponse(
      409,
      'BIN_NOT_DELETABLE',
      'The bin "default" and the bins of FACILITIES_JSON cannot be deleted. Clear the events instead.',
    )
  }
  // The registry first, so that the ingest URL of the bin stops. A second try repeats both steps.
  await getRegistryStub(c.env).removeBin(binId)
  await getFacilityStub(c).deleteBin()
  return jsonResponse({ bin_id: binId, deleted: true })
})
app.route('/api/facilities/:binId', facilityApi)
app.route('/api', facilityApi)

// The inspector page answers every other path, but never one of the API.
const notFound = () => errorResponse(404, 'NOT_FOUND', 'Endpoint not found.')
app.all('/health', notFound)
app.all('/in/*', notFound)
app.all('/api/*', notFound)
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))

export default app satisfies ExportedHandler<Cloudflare.Env>
