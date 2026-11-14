export * as Cowork from "./cowork.js"

import { Context, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"
import { KV } from "./kv.js"
import { Session } from "./session.js"
import { SessionErrors } from "./session/error.js"
import { FileSystem } from "./filesystem.js"
import { CoworkEvent } from "@opencode/schema/cowork-event"
import { SessionID } from "@opencode/schema/session-id"

/**
 * Co-work awareness + agent coordination (Alterspective port of the Flow Deck
 * round-14 feature). Always-on: a background observer watches the Bus for
 * edit/write tool calls, tracks file touches per session, and publishes
 * `cowork.clash` when two sessions touch the same file inside the window.
 * The claim registry is an advisory lock store in KV — it surfaces
 * disagreement, it never blocks an edit. The coordination relay sends
 * pre-written protocol messages into a peer session's loop via Session.prompt.
 */

const TOUCH_WINDOW_MS = 5 * 60 * 1000 // same-file conflict evidence window
const CLAIM_TTL_MS = 10 * 60 * 1000 // an unused claim lapses after 10 min

const KV_CLAIMS = "cowork/claims"
const touchKey = (sessionID: SessionID) => `cowork/touch/${sessionID}`

const Claims = Schema.Struct({
  /** fileKey -> { sessionID, claimedAt, expiresAt } */
  files: Schema.Record(Schema.String, Schema.Struct({
    sessionID: SessionID,
    claimedAt: Schema.Finite,
    expiresAt: Schema.Finite,
  })),
})
type Claims = Schema.Schema.Type<typeof Claims>

const Touches = Schema.Struct({
  /** fileKey -> last touch (epoch ms) */
  files: Schema.Record(Schema.String, Schema.Finite),
})
type Touches = Schema.Schema.Type<typeof Touches>

const decodeClaims = Schema.decodeUnknownOption(Claims)
const decodeTouches = Schema.decodeUnknownOption(Touches)

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()("Cowork.InvalidRequestError", {
  message: Schema.String,
}) {}

export interface ClaimResult {
  readonly ok: boolean
  readonly conflict: boolean
  readonly holder?: SessionID
  readonly expiresAt?: number
}

/** Canonical file key: forward slashes, lowercase. */
export const fileKey = (filePath: string) => filePath.replace(/\\/g, "/").replace(/^\//, "").toLowerCase()

/** Repo key: last meaningful path segment of the directory, lowercased. */
export const repoKey = (directory: string) => {
  const norm = directory.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  const segments = norm.split("/").filter(Boolean)
  return segments.length ? segments[segments.length - 1] : norm
}

export interface Peer {
  readonly sessionID: SessionID
  readonly title?: string
  readonly directory: string
  readonly model?: string
  readonly parentID?: SessionID
}

/** Errors `coordinate` can fail with (session prompt channel passes through). */
export type CoordinateError =
  | InvalidRequestError
  | SessionErrors.NotFoundError
  | SessionErrors.PromptConflictError
  | SessionErrors.AttachmentError
  | SessionErrors.SkillNotFoundError
  | SessionErrors.BusyError
  | FileSystem.DirectoryNotFoundError

export interface Interface {
  /** Record a file touch; publishes cowork.clash when a claim conflict exists. */
  readonly recordTouch: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<void>
  /** Advisory claim on a file. Never blocks: conflict is reported, not enforced. */
  readonly claim: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<ClaimResult>
  readonly release: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<{ ok: boolean }>
  /** Active sessions (other than the given one) in the same repo. */
  readonly peers: (input: { sessionID: SessionID; directory?: string }) => Effect.Effect<
    readonly Peer[],
    SessionErrors.NotFoundError | SessionErrors.InvalidListCursorError
  >
  /** Send a protocol message into a peer session's loop. */
  readonly coordinate: (input: {
    from: SessionID
    to: SessionID
    kind: "yield" | "status" | "handoff"
    note?: string
  }) => Effect.Effect<{ ok: boolean; kind: string; to: SessionID }, CoordinateError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Cowork") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service

    const loadClaims: Effect.Effect<Claims> = Effect.gen(function* () {
      const raw = yield* kv.get(KV_CLAIMS)
      if (!raw) return { files: {} }
      return Option.getOrElse(decodeClaims(raw), () => ({ files: {} }) as Claims)
    })
    const saveClaims = (value: Claims) => kv.set(KV_CLAIMS, value as unknown as KV.Value)

    const loadSessionTouches = (sessionID: SessionID): Effect.Effect<Touches> =>
      Effect.gen(function* () {
        const raw = yield* kv.get(touchKey(sessionID))
        if (!raw) return { files: {} }
        return Option.getOrElse(decodeTouches(raw), () => ({ files: {} }) as Touches)
      })

    const recordTouch: Interface["recordTouch"] = Effect.fn("Cowork.recordTouch")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return
      const now = Date.now()

      // per-session touch ledger (pruned on write; entries older than the window drop off)
      const sessionTouches = yield* loadSessionTouches(input.sessionID)
      const prunedFiles: Record<string, number> = {}
      for (const [file, ts] of Object.entries(sessionTouches.files)) {
        if (now - ts <= TOUCH_WINDOW_MS) prunedFiles[file] = ts
      }
      prunedFiles[key] = now
      yield* kv.set(touchKey(input.sessionID), { files: prunedFiles } as unknown as KV.Value)

      // clash evidence: another session's ACTIVE claim on this exact file
      const claims = yield* loadClaims
      const clashers = new Set<SessionID>()
      for (const [file, claimEntry] of Object.entries(claims.files)) {
        if (file !== key) continue
        if (claimEntry.expiresAt > now && claimEntry.sessionID !== input.sessionID) clashers.add(claimEntry.sessionID)
      }
      if (clashers.size) {
        yield* bus
          .publish(CoworkEvent.Clash, { sessionID: input.sessionID, clashers: [...clashers], file: key })
          .pipe(Effect.ignore)
      }
    })

    const claim: Interface["claim"] = Effect.fn("Cowork.claim")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return { ok: false, conflict: false }
      const now = Date.now()
      const claims = yield* loadClaims
      const existing = claims.files[key]
      if (existing && existing.sessionID !== input.sessionID && existing.expiresAt > now) {
        yield* bus
          .publish(CoworkEvent.Claim, {
            sessionID: input.sessionID,
            file: key,
            action: "claimed",
            holder: existing.sessionID,
          })
          .pipe(Effect.ignore)
        return { ok: false, conflict: true, holder: existing.sessionID }
      }
      const nextFiles = Object.fromEntries(Object.entries(claims.files)) as Claims["files"]
      ;(nextFiles as Record<string, Claims["files"][string]>)[key] = {
        sessionID: input.sessionID,
        claimedAt: now,
        expiresAt: now + CLAIM_TTL_MS,
      }
      yield* saveClaims({ files: nextFiles })
      yield* bus
        .publish(CoworkEvent.Claim, { sessionID: input.sessionID, file: key, action: "claimed" })
        .pipe(Effect.ignore)
      return { ok: true, conflict: false, expiresAt: now + CLAIM_TTL_MS }
    })

    const release: Interface["release"] = Effect.fn("Cowork.release")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return { ok: false }
      const claims = yield* loadClaims
      const existing = claims.files[key]
      if (!existing || existing.sessionID !== input.sessionID) return { ok: false }
      const nextFiles = Object.fromEntries(Object.entries(claims.files).filter(([file]) => file !== key)) as Claims["files"]
      yield* saveClaims({ files: nextFiles })
      yield* bus
        .publish(CoworkEvent.Claim, { sessionID: input.sessionID, file: key, action: "released" })
        .pipe(Effect.ignore)
      return { ok: true }
    })

    const peers: Interface["peers"] = Effect.fn("Cowork.peers")(function* (input) {
      const me = yield* sessions.get(input.sessionID)
      const directory = input.directory ?? me.location.directory
      const repo = repoKey(directory)
      const listed = yield* sessions.list({ limit: 1000 })
      return listed.data
        .filter(
          (candidate) =>
            candidate.id !== me.id &&
            candidate.location.directory &&
            repoKey(candidate.location.directory) === repo,
        )
        .map((candidate) => ({
          sessionID: candidate.id,
          title: candidate.title,
          directory: candidate.location.directory,
          model: candidate.model ? `${candidate.model.providerID}/${candidate.model.id}` : undefined,
          parentID: candidate.parentID,
        }))
    })

    const PROTOCOL: Record<"yield" | "status" | "handoff", string> = {
      yield:
        "COORDINATION [yield]: Another agent working in this repository needs to proceed. Pause before your next file edit and wait for a status check from the coordinator.",
      status:
        "COORDINATION [status]: Report your current task, the files you are editing, and whether you are mid-edit. The coordinator is checking for conflicts with other agents in this repository.",
      handoff:
        "COORDINATION [handoff]: Another agent is taking over this task. Finish your current edit, write a brief handover note if needed, and stop making further changes.",
    }

    const coordinate: Interface["coordinate"] = Effect.fn("Cowork.coordinate")(function* (input) {
      if (input.from === input.to) {
        return yield* new InvalidRequestError({ message: "Cannot coordinate with yourself" })
      }
      const base = PROTOCOL[input.kind]
      const text = input.note ? `${base} Note: ${input.note.slice(0, 500)}` : base
      yield* sessions.prompt({ sessionID: input.to, text, delivery: "steer" })
      yield* bus
        .publish(CoworkEvent.Coord, { sessionID: input.to, from: input.from, kind: input.kind })
        .pipe(Effect.ignore)
      return { ok: true, kind: input.kind, to: input.to }
    })

    return Service.of({
      recordTouch,
      claim,
      release,
      peers,
      coordinate,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [KV.node, Bus.node, Session.node],
})

// ---------- always-on observer ----------
// Watches the Bus for edit/write tool calls and records file touches. Boots
// with the server: the node is part of applicationServiceNodes in routes.ts.
const TOOL_EVENT = "session.tool.called"
const EDIT_TOOLS = new Set(["edit", "write"])

export const observerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const cowork = yield* Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    const unsubscribe = yield* bus.listen((event) => {
      if (event.type !== TOOL_EVENT) return Effect.void
      const data = (event as { data?: { sessionID?: string; name?: string; input?: unknown } }).data
      if (!data || !EDIT_TOOLS.has(data.name ?? "")) return Effect.void
      const sessionID = data.sessionID
      const rawInput = data.input
      if (!sessionID || !rawInput || typeof rawInput !== "object") return Effect.void
      const filePath = (rawInput as Record<string, unknown>).filePath ?? (rawInput as Record<string, unknown>).path
      if (typeof filePath !== "string" || !filePath) return Effect.void
      return Effect.gen(function* () {
        // A session that is already gone by the time we observe the event must
        // not break the observer loop; Option-wrapped get, ignored errors.
        const session = yield* sessions.get(sessionID as SessionID).pipe(Effect.option)
        if (Option.isNone(session)) return
        yield* cowork.recordTouch({
          sessionID: sessionID as SessionID,
          directory: session.value.location.directory,
          filePath,
        })
      }).pipe(Effect.ignore)
    })
    yield* Effect.addFinalizer(() => unsubscribe)
  }),
)

export const observerNode = makeGlobalNode({
  name: "cowork-observer",
  layer: observerLayer,
  deps: [node, Bus.node, Session.node],
})
