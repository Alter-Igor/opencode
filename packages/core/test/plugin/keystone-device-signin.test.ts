import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { clearStoredSynapseSignIn, syncRefreshedSynapseCredential } from "@opencode/core/plugin/provider/synapse"
import { readStoredSynapseCredential, writeAuthJsonEntry } from "@opencode/core/plugin/synapse-models"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { startDeviceAuthorization, startKeystoneDeviceSignIn } from "../../src/plugin/keystone-device"
import { testEffect } from "../lib/effect"

// #334 review follow-ups: cancel, missing refresh token, issuer-only browser pages, sign-out revoke,
// the bounded replaced-token list, and moving the V2 credential to rotated tokens.

const ISSUER = "https://keystone.example.test"
const it = testEffect(LayerNode.compile(LayerNode.group([Credential.node, Bus.node, Database.node])))

const deviceStart = () =>
  Response.json({
    device_code: "dev-code",
    user_code: "WXYZ-1234",
    verification_uri: `${ISSUER}/device`,
    verification_uri_complete: `${ISSUER}/device?user_code=WXYZ-1234`,
    expires_in: 600,
    interval: 5,
  })

function signIn(poll: (init?: RequestInit) => Promise<Response>, signal?: AbortSignal) {
  const saved: unknown[] = []
  const failures: string[] = []
  let calls = 0
  const fetcher = Object.assign(
    async (_input: RequestInfo | URL, init?: RequestInit) => (calls++ === 0 ? deviceStart() : poll(init)),
    { preconnect: fetch.preconnect },
  )
  const started = startKeystoneDeviceSignIn({
    issuer: ISSUER,
    audience: "synapse",
    fetch: fetcher,
    sleep: async () => undefined,
    signal,
    openUrl: async () => undefined,
    save: async (cred) => {
      saved.push(cred)
    },
    reportFailure: (error) => {
      const message = error instanceof Error ? error.message : String(error)
      failures.push(message)
      return message
    },
  })
  return { started, saved, failures }
}

describe("device sign-in: cancel and token answers", () => {
  test("a cancel that lands while the last poll is in flight saves nothing and reports nothing", async () => {
    const controller = new AbortController()
    const run = signIn(async () => {
      controller.abort()
      return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600 })
    }, controller.signal)
    const flow = await run.started
    expect(await flow.callback()).toEqual({ type: "failed" })
    expect(run.saved).toEqual([])
    expect(run.failures).toEqual([])
  })

  test("a hung poll request is stopped by the cancel", async () => {
    const controller = new AbortController()
    const run = signIn(
      (init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
          setTimeout(() => controller.abort(), 0)
        }),
      controller.signal,
    )
    const flow = await run.started
    expect(await flow.callback()).toEqual({ type: "failed" })
    expect(run.saved).toEqual([])
    expect(run.failures).toEqual([])
  })

  test("a token answer without a refresh token fails the sign-in with a reason", async () => {
    const run = signIn(async () => Response.json({ access_token: "at", expires_in: 3600 }))
    const flow = await run.started
    expect(await flow.callback()).toEqual({ type: "failed" })
    expect(run.saved).toEqual([])
    expect(run.failures).toEqual([expect.stringContaining("without a refresh token")])
  })
})

describe("device sign-in: browser pages", () => {
  const start = (body: object) =>
    startDeviceAuthorization(
      { issuer: ISSUER, clientId: "opencode-cli", audience: "synapse", scope: "s" },
      Object.assign(async () => Response.json(body), { preconnect: fetch.preconnect }),
    )

  test("only pages on the issuer's own origin are accepted", async () => {
    const base = { device_code: "d", user_code: "AAAA-BBBB", expires_in: 600, interval: 5 }
    await expect(start({ ...base, verification_uri: "https://elsewhere.example.test/device" })).rejects.toThrow(
      "incomplete answer",
    )
    const started = await start({
      ...base,
      verification_uri: `${ISSUER}/device`,
      verification_uri_complete: "http://keystone.example.test/device?user_code=AAAA-BBBB",
    })
    expect(started.verificationUri).toBe(`${ISSUER}/device`)
    expect(started.verificationUriComplete).toBeUndefined()
  })
})

describe("stored Synapse sign-in", () => {
  const authFile = path.join(Global.Path.data, "auth.json")
  let previous: string | undefined

  beforeEach(async () => {
    previous = await fs.readFile(authFile, "utf8").catch(() => undefined)
    await fs.rm(authFile, { force: true })
  })
  afterEach(async () => {
    if (previous === undefined) await fs.rm(authFile, { force: true })
    else await fs.writeFile(authFile, previous)
  })

  const deviceEntry = (token: string, refresh: string, expiresAt: number) => ({
    type: "api",
    key: token,
    metadata: { clientId: "opencode-cli", refreshToken: refresh, expiresAt: String(expiresAt), issuer: ISSUER },
  })

  test("signing out clears the sign-in and revokes a device refresh token at its issuer", async () => {
    await writeAuthJsonEntry("synapse", deviceEntry("at", "rt", Date.now() + 3600_000))
    const revoked: unknown[] = []
    const result = await clearStoredSynapseSignIn(async (input) => {
      revoked.push(input)
      return true
    })
    expect(await result?.revoked).toBe(true)
    expect(revoked).toEqual([{ issuer: ISSUER, clientId: "opencode-cli", token: "rt" }])
    expect(await readStoredSynapseCredential()).toBeUndefined()
  })

  test("signing out of a non-device sign-in revokes nothing", async () => {
    await writeAuthJsonEntry("synapse", { type: "api", key: "at", metadata: { clientId: "ai-office-cli", refreshToken: "rt" } })
    const result = await clearStoredSynapseSignIn(async () => {
      throw new Error("must not revoke")
    })
    expect(result).toBeUndefined()
    expect(await readStoredSynapseCredential()).toBeUndefined()
  })

  test("the replaced-token list keeps the sign-in pair plus the newest, 32 in all", async () => {
    await writeAuthJsonEntry("synapse", deviceEntry("a0", "r0", 1))
    for (const i of Array.from({ length: 20 }, (_, n) => n + 1)) {
      await writeAuthJsonEntry("synapse", deviceEntry(`a${i}`, `r${i}`, i + 1), { fromRefresh: true })
    }
    const replaced = (await readStoredSynapseCredential())?.replacedTokens ?? []
    expect(replaced).toHaveLength(32)
    expect(replaced.slice(0, 2)).toEqual(["a0", "r0"])
    expect(replaced.slice(-2)).toEqual(["a19", "r19"])
  })

  it.effect("a refresh moves the active V2 credential to the rotated tokens, and leaves another login alone", () =>
    Effect.gen(function* () {
      const credentials = yield* Credential.Service
      const integrationID = Integration.ID.make("synapse")
      const oauth = (access: string, refresh: string, expires: number) =>
        Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("keystone-sso"),
          access,
          refresh,
          expires,
          metadata: { refreshToken: refresh, expiresAt: String(expires) },
        })
      const active = yield* credentials.create({ integrationID, value: oauth("a0", "r0", 1_000) })
      yield* Effect.promise(async () => {
        await writeAuthJsonEntry("synapse", deviceEntry("a0", "r0", 1_000))
        await writeAuthJsonEntry("synapse", deviceEntry("a1", "r1", 2_000), { fromRefresh: true })
      })
      yield* syncRefreshedSynapseCredential(credentials)
      expect((yield* credentials.get(active.id))?.value).toMatchObject({ access: "a1", refresh: "r1", expires: 2_000 })

      // A different login's later token is not a successor of this one.
      yield* Effect.promise(() => writeAuthJsonEntry("synapse", deviceEntry("other", "other-rt", 9_000)))
      yield* syncRefreshedSynapseCredential(credentials)
      expect((yield* credentials.get(active.id))?.value).toMatchObject({ access: "a1", refresh: "r1" })
    }),
  )
})
