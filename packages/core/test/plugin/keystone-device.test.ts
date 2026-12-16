import { describe, expect, test } from "bun:test"
import {
  KEYSTONE_DEVICE_CLIENT_ID,
  KEYSTONE_DEVICE_SCOPE,
  KEYSTONE_ISSUER,
  abortableSleep,
  keystoneRefreshTokenUrl,
  parseKeystoneIssuer,
  pollDeviceToken,
  resolveKeystoneIssuer,
  resolveSynapseAudience,
  revokeKeystoneToken,
  startDeviceAuthorization,
  type DeviceAuthorization,
} from "../../src/plugin/keystone-device"
import { CLIENT_SECRET_ENV, SynapseAuthPlugin } from "../../src/plugin/synapse"

const ISSUER = "https://keystone.example.test"

type Call = { url: string; headers: Headers; body: URLSearchParams }

function recorder(replies: Array<() => Response>) {
  const calls: Call[] = []
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : String(init?.body ?? "")),
    })
    const next = replies.shift()
    if (!next) throw new Error("unexpected request")
    return next()
  }
  return { calls, fetch: Object.assign(fetcher, { preconnect: fetch.preconnect }) }
}

const oauthError = (status: number, error: string, description?: string) => () =>
  Response.json({ error, ...(description ? { error_description: description } : {}) }, { status })

const device: DeviceAuthorization = {
  deviceCode: "dev-code",
  userCode: "ABCD-EFGH",
  verificationUri: `${ISSUER}/device`,
  verificationUriComplete: `${ISSUER}/device?user_code=ABCD-EFGH`,
  expiresIn: 600,
  interval: 5,
}

// A clock that only moves when the poll loop sleeps, so no test waits in real time.
function virtualTime() {
  const sleeps: number[] = []
  let now = 1_000_000
  return {
    sleeps,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      now += ms
    },
  }
}

describe("Keystone issuer and audience configuration", () => {
  test("accepts https origins and http only on loopback hosts", () => {
    expect(parseKeystoneIssuer("https://staging.identity.alterspective.com.au")).toBe(
      "https://staging.identity.alterspective.com.au",
    )
    expect(parseKeystoneIssuer("https://staging.identity.alterspective.com.au/")).toBe(
      "https://staging.identity.alterspective.com.au",
    )
    expect(parseKeystoneIssuer("http://localhost:3000")).toBe("http://localhost:3000")
    expect(parseKeystoneIssuer("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080")
    expect(parseKeystoneIssuer("http://identity.example.test")).toBeUndefined()
    expect(parseKeystoneIssuer("https://identity.example.test/api")).toBeUndefined()
    expect(parseKeystoneIssuer("https://user:pw@identity.example.test")).toBeUndefined()
    expect(parseKeystoneIssuer("not a url")).toBeUndefined()
  })

  test("defaults to production, follows OPENCODE_KEYSTONE_ISSUER, and refuses a bad value", () => {
    expect(resolveKeystoneIssuer({})).toBe(KEYSTONE_ISSUER)
    expect(resolveKeystoneIssuer({ OPENCODE_KEYSTONE_ISSUER: "https://staging.identity.alterspective.com.au" })).toBe(
      "https://staging.identity.alterspective.com.au",
    )
    expect(() => resolveKeystoneIssuer({ OPENCODE_KEYSTONE_ISSUER: "http://evil.example.test" })).toThrow(
      "OPENCODE_KEYSTONE_ISSUER",
    )
    expect(resolveSynapseAudience("synapse", {})).toBe("synapse")
    expect(resolveSynapseAudience("synapse", { OPENCODE_SYNAPSE_AUDIENCE: "synapse-staging" })).toBe("synapse-staging")
  })

  test("a refresh goes to the issuer the credential was signed in at, else production", () => {
    expect(keystoneRefreshTokenUrl("https://staging.identity.alterspective.com.au")).toBe(
      "https://staging.identity.alterspective.com.au/api/oidc/token",
    )
    expect(keystoneRefreshTokenUrl(undefined)).toBe(`${KEYSTONE_ISSUER}/api/oidc/token`)
    expect(keystoneRefreshTokenUrl("http://evil.example.test")).toBe(`${KEYSTONE_ISSUER}/api/oidc/token`)
  })
})

describe("startDeviceAuthorization", () => {
  test("sends exactly client_id, audience and scope, with no Authorization header", async () => {
    const r = recorder([
      () =>
        Response.json({
          device_code: "dev-code",
          user_code: "ABCD-EFGH",
          verification_uri: `${ISSUER}/device`,
          verification_uri_complete: `${ISSUER}/device?user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 5,
        }),
    ])
    const started = await startDeviceAuthorization(
      { issuer: ISSUER, clientId: KEYSTONE_DEVICE_CLIENT_ID, audience: "synapse", scope: KEYSTONE_DEVICE_SCOPE },
      r.fetch,
    )
    expect(r.calls[0].url).toBe(`${ISSUER}/api/oauth/device/authorization`)
    expect(r.calls[0].headers.has("authorization")).toBe(false)
    expect([...r.calls[0].body.keys()].sort()).toEqual(["audience", "client_id", "scope"])
    expect(r.calls[0].body.get("client_id")).toBe("opencode-cli")
    expect(r.calls[0].body.get("scope")).toBe("synapse:inference:invoke offline_access")
    expect(started).toEqual(device)
  })

  test("reports rate limiting with Retry-After and other refusals with error_description", async () => {
    const limited = recorder([
      () => Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "30" } }),
    ])
    await expect(
      startDeviceAuthorization({ issuer: ISSUER, clientId: "opencode-cli", audience: "synapse", scope: "s" }, limited.fetch),
    ).rejects.toThrow("try again in 30 s")
    const refused = recorder([oauthError(400, "invalid_scope", "scope not allowed for this client")])
    await expect(
      startDeviceAuthorization({ issuer: ISSUER, clientId: "opencode-cli", audience: "synapse", scope: "s" }, refused.fetch),
    ).rejects.toThrow("invalid_scope - scope not allowed for this client")
  })
})

describe("pollDeviceToken", () => {
  test("waits the interval, keeps polling while pending, and returns the tokens", async () => {
    const clock = virtualTime()
    const r = recorder([
      oauthError(400, "authorization_pending"),
      oauthError(400, "authorization_pending"),
      () => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 300, token_type: "Bearer" }),
    ])
    const tokens = await pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...clock, fetch: r.fetch })
    expect(tokens).toEqual({ access_token: "at", refresh_token: "rt", expires_in: 300, scope: undefined })
    expect(clock.sleeps).toEqual([5000, 5000, 5000])
    expect(r.calls[0].url).toBe(`${ISSUER}/api/oidc/token`)
    expect(Object.fromEntries(r.calls[0].body)).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: "opencode-cli",
      device_code: "dev-code",
    })
  })

  test("slow_down adds 5 seconds to this and every later wait", async () => {
    const clock = virtualTime()
    const r = recorder([
      oauthError(400, "slow_down"),
      oauthError(400, "authorization_pending"),
      oauthError(400, "slow_down"),
      () => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 300 }),
    ])
    await pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...clock, fetch: r.fetch })
    expect(clock.sleeps).toEqual([5000, 10_000, 10_000, 15_000])
  })

  test("access_denied surfaces Keystone's reason", async () => {
    const r = recorder([oauthError(400, "access_denied", "You do not have access to Synapse")])
    await expect(
      pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...virtualTime(), fetch: r.fetch }),
    ).rejects.toThrow("You do not have access to Synapse")
  })

  test("expired_token, and running past expires_in, both say the code expired", async () => {
    const r = recorder([oauthError(400, "expired_token")])
    await expect(
      pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...virtualTime(), fetch: r.fetch }),
    ).rejects.toThrow("expired")
    const pending = recorder(Array.from({ length: 3 }, () => oauthError(400, "authorization_pending")))
    await expect(
      pollDeviceToken(
        { issuer: ISSUER, clientId: "opencode-cli", device: { ...device, expiresIn: 15 } },
        { ...virtualTime(), fetch: pending.fetch },
      ),
    ).rejects.toThrow("expired")
    expect(pending.calls).toHaveLength(2)
  })

  test("other errors carry error, HTTP status and error_description", async () => {
    const r = recorder([oauthError(400, "invalid_grant", "device code already used")])
    await expect(
      pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...virtualTime(), fetch: r.fetch }),
    ).rejects.toThrow("device code already used (invalid_grant, HTTP 400)")
  })

  test("a dropped connection or 5xx keeps polling", async () => {
    const r = recorder([
      () => {
        throw new TypeError("network down")
      },
      () => new Response("bad gateway", { status: 502 }),
      () => Response.json({ access_token: "at", refresh_token: "rt", expires_in: 300 }),
    ])
    const tokens = await pollDeviceToken({ issuer: ISSUER, clientId: "opencode-cli", device }, { ...virtualTime(), fetch: r.fetch })
    expect(tokens.access_token).toBe("at")
  })
})

describe("revokeKeystoneToken and abortableSleep", () => {
  test("revokes the refresh token at the credential's issuer", async () => {
    const r = recorder([() => new Response(null, { status: 200 })])
    expect(await revokeKeystoneToken({ issuer: ISSUER, clientId: "opencode-cli", token: "rt" }, r.fetch)).toBe(true)
    expect(r.calls[0].url).toBe(`${ISSUER}/api/oauth/revoke`)
    expect(Object.fromEntries(r.calls[0].body)).toEqual({
      client_id: "opencode-cli",
      token: "rt",
      token_type_hint: "refresh_token",
    })
  })

  test("a cancelled sign-in stops waiting at once", async () => {
    const controller = new AbortController()
    const waiting = abortableSleep(60_000, controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow("cancelled")
  })
})

function jwt(payload: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none" })}.${part(payload)}.sig`
}

const pluginInput = (client: object) => ({
  client: client as never,
  project: {} as never,
  directory: "",
  worktree: "",
  experimental_workspace: { register() {} },
  serverUrl: new URL("https://example.com"),
  $: {} as never,
})

describe("#334: /connect device sign-in through SynapseAuthPlugin", () => {
  test("authorize opens the confirmation page and the callback saves an opencode-cli credential", async () => {
    const previousBroker = process.env.OPENCODE_KEYSTONE_BROKER_KEY
    delete process.env.OPENCODE_KEYSTONE_BROKER_KEY
    const saved: Array<{ body: { key: string; metadata: Record<string, string> } }> = []
    const opened: string[] = []
    const access = jwt({ aud: "synapse", exp: Math.floor(Date.now() / 1000) + 300 })
    const r = recorder([
      () =>
        Response.json({
          device_code: "dev-code",
          user_code: "WXYZ-1234",
          verification_uri: `${ISSUER}/device`,
          verification_uri_complete: `${ISSUER}/device?user_code=WXYZ-1234`,
          expires_in: 600,
          interval: 5,
        }),
      oauthError(400, "authorization_pending"),
      () => Response.json({ access_token: access, refresh_token: "device-rt", expires_in: 300 }),
    ])
    try {
      const hooks = await SynapseAuthPlugin(pluginInput({ auth: { set: async (req: never) => saved.push(req) } }), {
        issuer: ISSUER,
        fetch: r.fetch,
        sleep: async () => undefined,
        openBrowser: async (url) => opened.push(url),
      })
      const method = hooks.auth?.methods[0]
      if (method?.type !== "oauth") throw new Error("missing oauth method")
      expect(method.label).toBe("Sign in with Keystone (Alterspective SSO)")
      const flow = await method.authorize()
      expect(flow.url).toBe(`${ISSUER}/device?user_code=WXYZ-1234`)
      expect(flow.instructions).toBe("Confirm code WXYZ-1234 in your browser")
      expect(opened).toEqual([flow.url])
      if (flow.method !== "auto") throw new Error("expected an auto callback")
      const result = await flow.callback()
      expect(result).toMatchObject({ type: "success", provider: "synapse", key: access })
      expect(r.calls.some((call) => call.url.includes("/register"))).toBe(false)
      expect(saved).toHaveLength(1)
      expect(saved[0].body.key).toBe(access)
      expect(saved[0].body.metadata).toMatchObject({ clientId: "opencode-cli", refreshToken: "device-rt", issuer: ISSUER })
      expect(saved[0].body.metadata.clientSecret).toBeUndefined()
    } finally {
      if (previousBroker !== undefined) process.env.OPENCODE_KEYSTONE_BROKER_KEY = previousBroker
    }
  })

  test("a refused sign-in is toasted with Keystone's reason and the callback fails", async () => {
    const previousBroker = process.env.OPENCODE_KEYSTONE_BROKER_KEY
    delete process.env.OPENCODE_KEYSTONE_BROKER_KEY
    const toasts: string[] = []
    const r = recorder([
      () =>
        Response.json({ device_code: "d", user_code: "AAAA-BBBB", verification_uri: `${ISSUER}/device`, interval: 1 }),
      oauthError(400, "access_denied", "You do not have access to Synapse"),
    ])
    try {
      const hooks = await SynapseAuthPlugin(
        pluginInput({ tui: { showToast: async (opts: { body: { message: string } }) => toasts.push(opts.body.message) } }),
        { issuer: ISSUER, fetch: r.fetch, sleep: async () => undefined, openBrowser: async () => undefined },
      )
      const method = hooks.auth?.methods[0]
      if (method?.type !== "oauth") throw new Error("missing oauth method")
      const flow = await method.authorize()
      expect(flow.url).toBe(`${ISSUER}/device`)
      if (flow.method !== "auto") throw new Error("expected an auto callback")
      expect(await flow.callback()).toEqual({ type: "failed" })
      expect(toasts).toEqual(["You do not have access to Synapse"])
    } finally {
      if (previousBroker !== undefined) process.env.OPENCODE_KEYSTONE_BROKER_KEY = previousBroker
    }
  })

  test("a device credential refresh sends only grant_type, client_id and refresh_token, to its own issuer", async () => {
    const previous = {
      auth: process.env.OPENCODE_AUTH_CONTENT,
      secret: process.env[CLIENT_SECRET_ENV],
      issuer: process.env.OPENCODE_KEYSTONE_ISSUER,
    }
    const nonce = Math.random().toString(36).slice(2)
    const expired = jwt({ aud: "synapse", exp: Math.floor(Date.now() / 1000) - 60, jti: nonce })
    const fresh = jwt({ aud: "synapse", exp: Math.floor(Date.now() / 1000) + 300, jti: `${nonce}-2` })
    const stored = {
      type: "api",
      key: expired,
      metadata: { clientId: "opencode-cli", refreshToken: `rt-${nonce}`, expiresAt: String(Date.now() - 1000), issuer: ISSUER },
    }
    process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ synapse: stored })
    process.env[CLIENT_SECRET_ENV] = "must-not-be-sent"
    process.env.OPENCODE_KEYSTONE_ISSUER = "https://other.example.test"
    const saved: Array<{ body: { metadata: Record<string, string> } }> = []
    const keystone = recorder([() => Response.json({ access_token: fresh, refresh_token: `rt2-${nonce}`, expires_in: 300 })])
    const previousFetch = globalThis.fetch
    const chatAuth: Array<string | null> = []
    // The chat request itself goes through the global fetch; Keystone goes through the injected one.
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        chatAuth.push(new Headers(init?.headers).get("authorization"))
        return Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }] })
      },
      { preconnect: previousFetch.preconnect },
    )
    try {
      const hooks = await SynapseAuthPlugin(pluginInput({ auth: { set: async (req: never) => saved.push(req) } }), {
        fetch: keystone.fetch,
        refreshLock: (fn) => fn(),
        inferenceUrl: "https://synapse.example.test/v1",
      })
      const loaded = await hooks.auth?.loader?.(async () => stored as never, {} as never)
      if (typeof loaded?.fetch !== "function") throw new Error("auth loader returned no fetch")
      await loaded.fetch("https://synapse.example.test/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      })
      expect(keystone.calls).toHaveLength(1)
      expect(keystone.calls[0].url).toBe(`${ISSUER}/api/oidc/token`)
      expect(keystone.calls[0].headers.has("authorization")).toBe(false)
      // Keystone's device refresh refuses scope / client_secret / Authorization; anything else is noise.
      expect(Object.fromEntries(keystone.calls[0].body)).toEqual({
        grant_type: "refresh_token",
        client_id: "opencode-cli",
        refresh_token: `rt-${nonce}`,
      })
      expect(chatAuth).toEqual([`Bearer ${fresh}`])
      expect(saved[0].body.metadata).toMatchObject({ clientId: "opencode-cli", issuer: ISSUER })
      expect(saved[0].body.metadata.clientSecret).toBeUndefined()
    } finally {
      globalThis.fetch = previousFetch
      for (const [key, value] of [
        ["OPENCODE_AUTH_CONTENT", previous.auth],
        [CLIENT_SECRET_ENV, previous.secret],
        ["OPENCODE_KEYSTONE_ISSUER", previous.issuer],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
