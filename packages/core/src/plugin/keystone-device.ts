import { InstallationVersion } from "../installation/version.js"

// #334: Keystone device sign-in (RFC 8628) for the Synapse provider. OpenCode signs in as the
// static public Keystone client `opencode-cli`, so whether the person may use Synapse is decided
// by their Keystone role on the Synapse app, not by a per-install registered client.

export const KEYSTONE_ISSUER = "https://identity.alterspective.com.au"
export const KEYSTONE_DEVICE_CLIENT_ID = "opencode-cli"
export const KEYSTONE_DEVICE_SCOPE = "synapse:inference:invoke offline_access"
/** Sign in against another Keystone (a local or test one). An https origin, or http on localhost / 127.0.0.1. */
export const KEYSTONE_ISSUER_ENV = "OPENCODE_KEYSTONE_ISSUER"
/** The Keystone app id the access token is minted for (staging: `synapse-staging`). */
export const SYNAPSE_AUDIENCE_ENV = "OPENCODE_SYNAPSE_AUDIENCE"

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
// RFC 8628 3.5: on slow_down the interval grows by 5 s for this and every later poll.
const SLOW_DOWN_STEP_S = 5
const DEFAULT_INTERVAL_S = 5
const DEFAULT_EXPIRES_S = 600
const MAX_DESCRIPTION_CHARS = 300
// A hung Keystone request must not outlive the code or a cancel.
const REQUEST_TIMEOUT_MS = 15_000
const CANCELLED_MESSAGE = "sign-in cancelled"

export interface DeviceAuthorization {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  /** Seconds until the device code expires. */
  expiresIn: number
  /** Seconds to wait between polls. */
  interval: number
}

export interface DeviceTokens {
  access_token: string
  refresh_token: string
  expires_in: number
  scope?: string
}

export interface DevicePollDeps {
  fetch?: typeof fetch
  /** Default: Bun.sleep, or a sleep that `signal` cuts short. */
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
  /** Aborting it stops the wait, the request in flight, and the save. */
  signal?: AbortSignal
}

/** The credential a completed device sign-in leaves behind. */
export interface DeviceCredential {
  token: string
  refreshToken: string
  expiresAt: number
  clientId: string
  issuer: string
}

export interface DeviceSignInDeps extends DevicePollDeps {
  /** The Keystone origin. Default: OPENCODE_KEYSTONE_ISSUER, else the production issuer. */
  issuer?: string
  audience: string
  openUrl: (url: string) => Promise<unknown>
  save: (cred: DeviceCredential) => Promise<void>
  /** Logs and shows the failure; returns the text shown. */
  reportFailure: (error: unknown) => string
}

/** The origin of a Keystone issuer, or undefined when it is not https (or http on a loopback host). */
export function parseKeystoneIssuer(value: string | undefined): string | undefined {
  const url = URL.parse(value?.trim() ?? "")
  if (!url || url.username || url.password || url.search || url.hash) return undefined
  if (url.pathname !== "/" && url.pathname !== "") return undefined
  if (url.protocol === "https:") return url.origin
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1"
  return url.protocol === "http:" && loopback ? url.origin : undefined
}

/** The issuer a new sign-in uses. Throws when OPENCODE_KEYSTONE_ISSUER is set but not allowed. */
export function resolveKeystoneIssuer(env: Record<string, string | undefined> = process.env): string {
  const raw = env[KEYSTONE_ISSUER_ENV]?.trim()
  if (!raw) return KEYSTONE_ISSUER
  const issuer = parseKeystoneIssuer(raw)
  if (issuer) return issuer
  throw new Error(`${KEYSTONE_ISSUER_ENV} must be an https origin (or http://localhost / http://127.0.0.1)`)
}

export function resolveSynapseAudience(fallback: string, env: Record<string, string | undefined> = process.env): string {
  return env[SYNAPSE_AUDIENCE_ENV]?.trim() || fallback
}

export function keystoneEndpoints(issuer: string) {
  return {
    device: `${issuer}/api/oauth/device/authorization`,
    token: `${issuer}/api/oidc/token`,
    revoke: `${issuer}/api/oauth/revoke`,
  }
}

/**
 * The token endpoint a refresh must use: the issuer the credential was signed in at. Older
 * credentials carry no issuer and were all minted by the production Keystone, so the
 * environment override never moves an existing login to another Keystone.
 */
export function keystoneRefreshTokenUrl(storedIssuer: string | undefined): string {
  return keystoneEndpoints(parseKeystoneIssuer(storedIssuer) ?? KEYSTONE_ISSUER).token
}

/** A device credential is a public client: it never sends a client secret. */
export function isDeviceClient(clientId: string | undefined): clientId is typeof KEYSTONE_DEVICE_CLIENT_ID {
  return clientId === KEYSTONE_DEVICE_CLIENT_ID
}

/** `<action> (<status>): <error> - <error_description>`. Never includes request or token values. */
export function describeKeystoneFailure(action: string, status: number, body: unknown): string {
  const fields = oauthError(body)
  const detail = [fields.error, fields.description].filter(Boolean).join(" - ")
  return `${action} (${status})${detail ? `: ${detail}` : ""}`
}

export async function startDeviceAuthorization(
  input: { issuer: string; clientId: string; audience: string; scope: string },
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<DeviceAuthorization> {
  // Exactly these three fields: an Authorization header or a client secret makes Keystone refuse it.
  const response = await fetcher(keystoneEndpoints(input.issuer).device, {
    method: "POST",
    redirect: "error",
    signal: requestSignal(signal),
    headers: formHeaders(),
    body: new URLSearchParams({ client_id: input.clientId, audience: input.audience, scope: input.scope }),
  }).catch(() => {
    throw new Error(signal?.aborted ? CANCELLED_MESSAGE : "Keystone did not answer; try again shortly")
  })
  const body = await readJson(response)
  if (response.status === 429) {
    const wait = response.headers.get("retry-after")
    throw new Error(`Keystone is rate limiting sign-in; try again${wait ? ` in ${wait} s` : " shortly"}`)
  }
  if (!response.ok) throw new Error(describeKeystoneFailure("Keystone device sign-in could not start", response.status, body))
  return parseDeviceAuthorization(body, input.issuer)
}

/** Polls the token endpoint until the person confirms the code, declines it, or it expires. */
export async function pollDeviceToken(
  input: { issuer: string; clientId: string; device: DeviceAuthorization },
  deps: DevicePollDeps = {},
): Promise<DeviceTokens> {
  const signal = deps.signal
  const sleep = deps.sleep ?? ((ms: number) => (signal ? abortableSleep(ms, signal) : Bun.sleep(ms)))
  const now = deps.now ?? Date.now
  const deadline = now() + input.device.expiresIn * 1000
  let interval = input.device.interval
  while (true) {
    await sleep(interval * 1000)
    if (signal?.aborted) throw new Error(CANCELLED_MESSAGE)
    if (now() >= deadline) throw new Error(EXPIRED_MESSAGE)
    const step = await requestDeviceToken(input, deps.fetch ?? fetch, signal)
    if (step.type === "tokens") return step.tokens
    if (step.type === "failed") throw new Error(step.message)
    if (step.type === "slow_down") interval += SLOW_DOWN_STEP_S
  }
}

/** Waits `ms`, or rejects as soon as `signal` aborts (a cancelled sign-in stops polling). */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error(CANCELLED_MESSAGE))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error(CANCELLED_MESSAGE))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** RFC 7009 revocation of a refresh token (revokes its whole family). Best effort: false on any failure. */
export async function revokeKeystoneToken(
  input: { issuer?: string; clientId: string; token: string },
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const issuer = parseKeystoneIssuer(input.issuer) ?? KEYSTONE_ISSUER
  const response = await fetcher(keystoneEndpoints(issuer).revoke, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: formHeaders(),
    body: new URLSearchParams({ client_id: input.clientId, token: input.token, token_type_hint: "refresh_token" }),
  }).catch(() => undefined)
  return response?.ok ?? false
}

/**
 * The `/connect` OAuth method: starts the device grant, opens the browser on the confirmation
 * page, and returns a callback that polls until Keystone answers, then saves the credential.
 */
export async function startKeystoneDeviceSignIn(deps: DeviceSignInDeps) {
  const started = await beginDeviceSignIn(deps).catch((error: unknown) => ({ error }))
  if ("error" in started) {
    const detail = deps.reportFailure(started.error)
    return {
      url: "",
      instructions: `Keystone sign-in failed: ${detail}`,
      method: "auto" as const,
      callback: async () => ({ type: "failed" as const }),
    }
  }
  const url = started.device.verificationUriComplete ?? started.device.verificationUri
  await deps.openUrl(url).catch(() => undefined)
  return {
    url,
    instructions: `Confirm code ${started.device.userCode} in your browser`,
    method: "auto" as const,
    callback: () => completeDeviceSignIn(deps, started.issuer, started.device),
  }
}

async function beginDeviceSignIn(deps: DeviceSignInDeps) {
  const issuer = deps.issuer ?? resolveKeystoneIssuer()
  const device = await startDeviceAuthorization(
    { issuer, clientId: KEYSTONE_DEVICE_CLIENT_ID, audience: deps.audience, scope: KEYSTONE_DEVICE_SCOPE },
    deps.fetch,
    deps.signal,
  )
  return { issuer, device }
}

async function completeDeviceSignIn(deps: DeviceSignInDeps, issuer: string, device: DeviceAuthorization) {
  try {
    const tokens = await pollDeviceToken({ issuer, clientId: KEYSTONE_DEVICE_CLIENT_ID, device }, deps)
    // A cancel that lands while the last poll is in flight still wins: nothing is saved.
    if (deps.signal?.aborted) throw new Error(CANCELLED_MESSAGE)
    const cred = {
      token: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: (deps.now ?? Date.now)() + tokens.expires_in * 1000,
      clientId: KEYSTONE_DEVICE_CLIENT_ID,
      issuer,
    }
    await deps.save(cred)
    return {
      type: "success" as const,
      provider: "synapse",
      key: cred.token,
      metadata: {
        clientId: cred.clientId,
        refreshToken: cred.refreshToken,
        expiresAt: String(cred.expiresAt),
        issuer,
      },
    }
  } catch (error) {
    // A cancel is the person's choice, not a failure to report.
    if (!deps.signal?.aborted) deps.reportFailure(error)
    return { type: "failed" as const }
  }
}

const EXPIRED_MESSAGE = "the sign-in code expired before it was confirmed; run /connect again"

type PollStep =
  | { type: "tokens"; tokens: DeviceTokens }
  | { type: "pending" }
  | { type: "slow_down" }
  | { type: "failed"; message: string }

async function requestDeviceToken(
  input: { issuer: string; clientId: string; device: DeviceAuthorization },
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<PollStep> {
  const response = await fetcher(keystoneEndpoints(input.issuer).token, {
    method: "POST",
    redirect: "error",
    signal: requestSignal(signal),
    headers: formHeaders(),
    body: new URLSearchParams({ grant_type: DEVICE_GRANT, client_id: input.clientId, device_code: input.device.deviceCode }),
  }).catch(() => undefined)
  if (signal?.aborted) throw new Error(CANCELLED_MESSAGE)
  // A dropped connection, a timeout or a Keystone outage is transient: keep polling until the code expires.
  if (!response || response.status >= 500) return { type: "pending" }
  const body = await readJson(response)
  const fields = oauthError(body)
  if (response.ok) return tokensStep(body)
  if (response.status === 429 || fields.error === "slow_down") return { type: "slow_down" }
  if (fields.error === "authorization_pending") return { type: "pending" }
  return { type: "failed", message: deviceFailureMessage(response.status, fields) }
}

function tokensStep(body: Record<string, unknown>): PollStep {
  if (typeof body.access_token !== "string" || body.access_token === "") {
    return { type: "failed", message: "Keystone answered without an access token" }
  }
  // Without a refresh token the sign-in would stop working when the access token expires.
  if (typeof body.refresh_token !== "string" || body.refresh_token === "") {
    return { type: "failed", message: "Keystone answered without a refresh token (offline_access); ask an administrator" }
  }
  return {
    type: "tokens",
    tokens: {
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      expires_in: positiveNumber(body.expires_in) ?? 300,
      scope: typeof body.scope === "string" ? body.scope : undefined,
    },
  }
}

function deviceFailureMessage(status: number, fields: { error?: string; description?: string }): string {
  if (fields.error === "expired_token") return EXPIRED_MESSAGE
  if (fields.error === "access_denied") return fields.description ?? "the sign-in was declined in the browser"
  const code = fields.error ? `${fields.error}, HTTP ${status}` : `HTTP ${status}`
  return fields.description ? `${fields.description} (${code})` : `Keystone refused the sign-in (${code})`
}

function parseDeviceAuthorization(body: Record<string, unknown>, issuer: string): DeviceAuthorization {
  const deviceCode = body.device_code
  const userCode = body.user_code
  const verificationUri = issuerPage(body.verification_uri, issuer)
  if (typeof deviceCode !== "string" || !deviceCode || typeof userCode !== "string" || !userCode || !verificationUri) {
    throw new Error("Keystone device sign-in returned an incomplete answer")
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: issuerPage(body.verification_uri_complete, issuer),
    expiresIn: positiveNumber(body.expires_in) ?? DEFAULT_EXPIRES_S,
    interval: positiveNumber(body.interval) ?? DEFAULT_INTERVAL_S,
  }
}

// Only a page on the issuer itself is opened in the browser (the issuer is https, or http on loopback).
function issuerPage(value: unknown, issuer: string): string | undefined {
  if (typeof value !== "string") return undefined
  const url = URL.parse(value)
  return url && url.origin === URL.parse(issuer)?.origin ? url.href : undefined
}

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function oauthError(body: unknown): { error?: string; description?: string } {
  if (!isRecord(body)) return {}
  return { error: cleanText(body.error), description: cleanText(body.error_description) }
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()
  return text ? text.slice(0, MAX_DESCRIPTION_CHARS) : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => undefined)
  return isRecord(body) ? body : {}
}

function formHeaders() {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
    "User-Agent": `opencode/${InstallationVersion}`,
  }
}
