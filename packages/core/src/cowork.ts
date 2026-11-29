export * as Cowork from "./cowork.js"

import { Context, Effect, Layer, Option, Schema, Semaphore, Cause } from "effect"
import path from "node:path"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"
import { KV } from "./kv.js"
import { Session } from "./session.js"
import { SessionErrors } from "./session/error.js"
import { FileSystem } from "./filesystem.js"
import { escapeAttribute, labelAttributes, singleLine } from "./tool/send_message_label.js"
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
 *
 * The whole registry is ONE object: `cowork/registry` =
 *   { claims: { fileKey -> { sessionID, claimedAt, expiresAt } },
 *     touches: { sessionID -> { fileKey -> lastTouchMs } } }
 * One row means read-modify-write of the entire state under a Semaphore, so
 * claims/touches are always consistent with each other, and stale entries are
 * pruned on every write (no second pass, no per-key scatter).
 */

const TOUCH_WINDOW_MS = 5 * 60 * 1000 // same-file conflict evidence window
const CLAIM_TTL_MS = 10 * 60 * 1000 // an unused claim lapses after 10 min

/**
 * Drop expired claims and out-of-window touches. Exported for testing; the
 * service prunes on every write so stale entries never accumulate.
 */
export const pruneRegistry = (registry: Registry, now: number): Registry => {
  const claims: Record<string, Registry["claims"][string]> = {}
  for (const [file, claimEntry] of Object.entries(registry.claims)) {
    if (claimEntry.expiresAt > now) claims[file] = claimEntry
  }
  const touches: Record<string, Record<string, number>> = {}
  for (const [sid, files] of Object.entries(registry.touches)) {
    const kept: Record<string, number> = {}
    for (const [file, ts] of Object.entries(files)) {
      if (now - ts <= TOUCH_WINDOW_MS) kept[file] = ts
    }
    if (Object.keys(kept).length) touches[sid] = kept
  }
  return { claims: claims as Registry["claims"], touches: touches as Registry["touches"] }
}

const KV_REGISTRY = "cowork/registry"

const Registry = Schema.Struct({
  claims: Schema.Record(Schema.String, Schema.Struct({
    sessionID: SessionID,
    claimedAt: Schema.Finite,
    expiresAt: Schema.Finite,
  })),
  touches: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite)),
})
type Registry = Schema.Schema.Type<typeof Registry>

const decodeRegistry = Schema.decodeUnknownOption(Registry)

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

export interface TouchClash {
  readonly file: string
  readonly otherSessions: readonly SessionID[]
}

export interface Interface {
  /** Record a file touch; publishes cowork.clash when a claim conflict exists. */
  readonly recordTouch: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<void>
  /** Advisory claim on a file. Never blocks: conflict is reported, not enforced. */
  readonly claim: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<ClaimResult>
  readonly release: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<{ ok: boolean }>
  /**
   * Same-file touch clash check WITHOUT claiming: returns the other sessions
   * (same repo, touched within the window) for the caller to negotiate with.
   * The HTTP layer reports this; tools can call it before an edit.
   */
  readonly clashes: (input: { sessionID: SessionID; directory: string; filePath: string }) => Effect.Effect<
    readonly TouchClash[]
  >
  /**
   * Peers of ONE session: its repo group plus sessions sharing its recent file
   * touches. Returns the resolved repoKey too, so a caller never has to
   * re-derive the grouping from its own context - a re-derived label drifts
   * from the filter the moment the two directories differ.
   */
  readonly peers: (input: { sessionID: SessionID; directory?: string }) => Effect.Effect<
    { readonly repoKey: string; readonly peers: readonly Peer[] },
    SessionErrors.NotFoundError | SessionErrors.InvalidListCursorError
  >
  /** Send a protocol message into a peer session's loop. The steer text names the sender. */
  readonly coordinate: (input: {
    from: SessionID
    to: SessionID
    kind: "yield" | "status" | "handoff"
    note?: string
  }) => Effect.Effect<{ ok: boolean; kind: string; to: SessionID }, CoordinateError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Cowork") {}

const PROTOCOL: Record<"yield" | "status" | "handoff", string> = {
  yield:
    "Another agent working in this repository needs to proceed. Pause before your next file edit and wait for a status check from the coordinator.",
  status:
    "Report your current task, the files you are editing, and whether you are mid-edit. The coordinator is checking for conflicts with other agents in this repository.",
  handoff: "Another agent is taking over this task. Finish your current edit, write a brief handover note if needed, and stop making further changes.",
}

// The steer text a peer receives from `coordinate`. The marker names who sent
// it (issue #310): the session id is always there, and the sender's title and
// agent ride along through the same sanitizer `send_message` uses, so a
// session title cannot forge attributes or split the marker across lines.
// Without a usable title the marker degrades to the id alone.
export function coordinationText(input: {
  kind: "yield" | "status" | "handoff"
  from: string
  sender?: { title?: string; agent?: string }
  note?: string
}) {
  const marker = `COORDINATION [${input.kind}] from="session:${escapeAttribute(input.from)}"${labelAttributes(input.sender)}:`
  const text = `${marker} ${PROTOCOL[input.kind]}`
  // The note folds to one line (issue #308): a raw note could mimic a second `COORDINATION`
  // marker on its own line inside the same steer payload. Folding also drops a whitespace-only note.
  const note = input.note ? singleLine(input.note).slice(0, 500) : ""
  return note ? `${text} Note: ${note}` : text
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service

    const EMPTY: Registry = { claims: {}, touches: {} }

    const load: Effect.Effect<Registry> = Effect.gen(function* () {
      const raw = yield* kv.get(KV_REGISTRY)
      if (!raw) return EMPTY
      return Option.getOrElse(decodeRegistry(raw), () => EMPTY)
    })
    const save = (value: Registry) => kv.set(KV_REGISTRY, value as unknown as KV.Value)

    // One mutex for read-modify-write: every mutation reads the registry,
    // prunes stale entries, applies its change, and writes back. Cheap at
    // fleet scale (the whole state is a few KB) and always consistent.
    const mutex = Semaphore.makeUnsafe(1)

    const recordTouch: Interface["recordTouch"] = Effect.fn("Cowork.recordTouch")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return
      const touched = yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const now = Date.now()
          const registry = pruneRegistry(yield* load, now)
          const mine: Record<string, number> = { ...(registry.touches[input.sessionID] ?? {}) }
          mine[key] = now
          const nextTouches: Registry["touches"] = { ...registry.touches, [input.sessionID]: mine }
          yield* save({ claims: registry.claims, touches: nextTouches })
          // touch-clash: another session touched this same file in-window
          const others = Object.entries(nextTouches)
            .filter(([sid, files]) => sid !== input.sessionID && files[key] !== undefined)
            .map(([sid]) => sid as SessionID)
          return others
        }),
      )
      if (touched.length) {
        yield* bus
          .publish(CoworkEvent.Clash, { sessionID: input.sessionID, clashers: touched, file: key })
          .pipe(Effect.ignore)
      }
    })

    const clashes: Interface["clashes"] = Effect.fn("Cowork.clashes")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return []
      const now = Date.now()
      const registry = pruneRegistry(yield* load, now)
      const out: TouchClash[] = []
      const others = Object.entries(registry.touches)
        .filter(([sid, files]) => sid !== input.sessionID && files[key] !== undefined)
        .map(([sid]) => sid as SessionID)
      if (others.length) out.push({ file: key, otherSessions: others })
      const claimEntry = registry.claims[key]
      if (claimEntry && claimEntry.expiresAt > now && claimEntry.sessionID !== input.sessionID) {
        if (!out.some((c) => c.otherSessions.includes(claimEntry.sessionID))) {
          out.push({ file: key, otherSessions: [claimEntry.sessionID] })
        }
      }
      return out
    })

    const claim: Interface["claim"] = Effect.fn("Cowork.claim")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return { ok: false, conflict: false }
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const now = Date.now()
          const registry = pruneRegistry(yield* load, now)
          const existing = registry.claims[key]
          if (existing && existing.sessionID !== input.sessionID) {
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
          const claims: Registry["claims"] = Object.assign({}, registry.claims, {
            [key]: { sessionID: input.sessionID, claimedAt: now, expiresAt: now + CLAIM_TTL_MS },
          })
          yield* save({ ...registry, claims })
          yield* bus
            .publish(CoworkEvent.Claim, { sessionID: input.sessionID, file: key, action: "claimed" })
            .pipe(Effect.ignore)
          return { ok: true, conflict: false, expiresAt: now + CLAIM_TTL_MS }
        }),
      )
    })

    const release: Interface["release"] = Effect.fn("Cowork.release")(function* (input) {
      const key = fileKey(input.filePath)
      if (!key) return { ok: false }
      return yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          const now = Date.now()
          const registry = pruneRegistry(yield* load, now)
          const existing = registry.claims[key]
          if (!existing || existing.sessionID !== input.sessionID) return { ok: false }
          const claims: Registry["claims"] = Object.fromEntries(
            Object.entries(registry.claims).filter(([file]) => file !== key),
          )
          yield* save({ ...registry, claims })
          yield* bus
            .publish(CoworkEvent.Claim, { sessionID: input.sessionID, file: key, action: "released" })
            .pipe(Effect.ignore)
          return { ok: true }
        }),
      )
    })

    const peers: Interface["peers"] = Effect.fn("Cowork.peers")(function* (input) {
      const me = yield* sessions.get(input.sessionID)
      const directory = input.directory ?? me.location.directory
      const repo = repoKey(directory)
      const now = Date.now()
      const registry = pruneRegistry(yield* load, now)
      const myTouches = new Set(Object.keys(registry.touches[input.sessionID] ?? {}))
      const listed = yield* sessions.list({ limit: 1000 })
      return {
        repoKey: repo,
        peers: listed.data
          .filter((candidate) => {
            if (candidate.id === me.id) return false
            if (!candidate.location.directory) return false
            // same start folder: the classic co-work group
            if (repoKey(candidate.location.directory) === repo) return true
            // round-23: shared touched files - the actual work overlap, not just
            // the starting folder. Both sessions touched the same file in-window.
            const theirTouches = registry.touches[candidate.id]
            if (!theirTouches) return false
            for (const file of Object.keys(theirTouches)) {
              if (myTouches.has(file)) return true
            }
            return false
          })
          .map((candidate) => ({
            sessionID: candidate.id,
            title: candidate.title,
            directory: candidate.location.directory,
            model: candidate.model ? `${candidate.model.providerID}/${candidate.model.id}` : undefined,
            parentID: candidate.parentID,
          })),
      }
    })

    const coordinate: Interface["coordinate"] = Effect.fn("Cowork.coordinate")(function* (input) {
      if (input.from === input.to) {
        return yield* new InvalidRequestError({ message: "Cannot coordinate with yourself" })
      }
      const sender = yield* sessions.get(input.from).pipe(Effect.orElseSucceed(() => undefined))
      const text = coordinationText({ kind: input.kind, from: input.from, sender, note: input.note })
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
      clashes,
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
// Touch-clash detection: two sessions touching the same file in-window is a
// clash; publishing cowork.clash for it makes the deck/TUI ribbon it.
const TOOL_EVENT = "session.tool.called"
const EDIT_TOOLS = new Set(["edit", "write"])

export const observerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const cowork = yield* Service
    const bus = yield* Bus.Service
    const sessions = yield* Session.Service
    // Handlers must run in the observer's own (global) runtime: bus listeners are
    // invoked in whatever context publishes the event, and a location-scoped
    // runner's context does not carry every global service the handler needs —
    // an unsatisfied requirement there is a silent pre-body defect. Forking onto
    // the captured runtime also keeps publishing latency-free.
    const runtime = yield* Effect.context<Session.Service>()
    // `session.tool.called` carries no tool name; `session.tool.input.started`
    // does. Remember name by call ID (bounded memo) and resolve it at `called`.
    const toolNames = new Map<string, string>()
    const unsubscribe = yield* bus.listen((event) => {
      const type = event.type
      const data = (event as { data?: Record<string, unknown> }).data
      if (type === "session.tool.input.started") {
        const id = data?.id
        if (typeof id === "string") toolNames.set(id, String(data?.name ?? ""))
        if (toolNames.size > 512) {
          // Bound the memo table: oldest entries drop first.
          let dropped = 0
          for (const key of toolNames.keys()) {
            if (dropped++ >= toolNames.size - 512) break
            toolNames.delete(key)
          }
        }
        return Effect.void
      }
      if (type !== TOOL_EVENT) return Effect.void
      const sessionID = data?.sessionID
      const rawInput = data?.input
      if (!sessionID || !rawInput || typeof rawInput !== "object") return Effect.void
      const raw = rawInput as Record<string, unknown>
      const filePath = raw.filePath ?? raw.path
      if (typeof filePath !== "string" || !filePath) return Effect.void
      const name = typeof data?.id === "string" ? (toolNames.get(data.id) ?? "") : ""
      if (!EDIT_TOOLS.has(name)) return Effect.void
      const handler = Effect.gen(function* () {
        // A session that is already gone by the time we observe the event must
        // not break the observer loop; Option-wrapped get, ignored errors.
        const session = yield* sessions.get(sessionID as SessionID).pipe(Effect.option)
        if (Option.isNone(session)) return
        const directory = session.value.location.directory
        // Tools may emit relative paths; anchor them to the session directory so
        // the same file always lands on one registry key.
        const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(directory, filePath)
        const clashes = yield* cowork.clashes({
          sessionID: sessionID as SessionID,
          directory,
          filePath: absolute,
        })
        yield* cowork.recordTouch({
          sessionID: sessionID as SessionID,
          directory,
          filePath: absolute,
        })
        if (clashes.length) {
          yield* bus
            .publish(CoworkEvent.Clash, {
              sessionID: sessionID as SessionID,
              clashers: [...new Set(clashes.flatMap((c) => c.otherSessions))],
              file: fileKey(filePath),
            })
            .pipe(Effect.ignore)
        }
      }).pipe(
        Effect.tapCause((cause) =>
          Effect.logError("cowork observer handler failed", { cause: Cause.pretty(cause).slice(0, 400) }),
        ),
        Effect.ignore,
      )
      // Run the handler in the observer's own (global) runtime: listeners are
      // invoked in whatever context publishes the event, and a location-scoped
      // runner's context does not carry every global service the handler needs —
      // an unsatisfied requirement there is a silent pre-body defect. Forking
      // onto the captured runtime also keeps publishing latency-free.
      return Effect.sync(() => Effect.runForkWith(runtime)(handler))
    })
    yield* Effect.addFinalizer(() => unsubscribe)
  }),
)

export const observerNode = makeGlobalNode({
  name: "cowork-observer",
  layer: observerLayer,
  deps: [node, Bus.node, Session.node],
})