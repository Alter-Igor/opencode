import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

// Delegation guard for the cowork peers unification: the HTTP endpoint must
// answer exactly what the core Cowork.peers service says, for the acting
// session. Against the pre-fix handler (an inline repo-only filter that never
// resolved the acting session) the 404, the self-exclusion, and the required
// sessionID below all fail.
const setup = Effect.gen(function* () {
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    config: { project: false },
    models: { fetch: false },
    fs: { filewatcher: false },
  })
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })
  return { api, handler }
})

const get = (handler: (request: Request) => Promise<Response>, query: string) =>
  Effect.promise(async () => handler(new Request(`http://opencode.local/api/cowork/peers${query}`)))

it.live("cowork peers resolve through the core service: acting session excluded, unknown session is 404", () =>
  Effect.gen(function* () {
    const { api, handler } = yield* setup
    const first = yield* Effect.promise(async () => api.session.create({ title: "Peer probe A" }))
    const second = yield* Effect.promise(async () => api.session.create({ title: "Peer probe B" }))

    const listed = yield* Effect.promise(async () => api["server.cowork"].peers({ sessionID: first.id }))
    const ids = listed.data.peers.map((peer) => peer.sessionID)
    // The acting session is the observer, never a peer of itself (the old
    // inline filter listed every session in the repo, including the actor).
    expect(ids).not.toContain(first.id)
    // Same location => same repo group => the other live session is a peer.
    expect(ids).toContain(second.id)
    // The repo label is resolved by the core service, not re-derived by the
    // handler from a possibly different directory.
    expect(listed.data.repoKey.length).toBeGreaterThan(0)

    // The old handler never touched Session.Service, so an unknown session
    // silently returned the location's session list instead of a 404.
    const missing = yield* get(handler, `?sessionID=${Session.ID.create()}`)
    expect(missing.status).toBe(404)

    // sessionID is a required query param: 4xx from schema validation before
    // the handler ever runs.
    const unscoped = yield* get(handler, "")
    expect(unscoped.status).toBeGreaterThanOrEqual(400)
    expect(unscoped.status).toBeLessThan(500)
  }),
)
