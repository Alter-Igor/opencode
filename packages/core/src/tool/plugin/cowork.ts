export * as CoworkTool from "./cowork.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { Cowork } from "../../cowork.js"
import { Session } from "../../session.js"

const Input = Schema.Struct({
  action: Schema.Literals(["check", "claim", "release", "peers", "coordinate"]).annotate({
    description: "check: who else touched/claimed this file. claim: advisory lock. release: drop your claim. peers: list co-workers. coordinate: send a protocol message.",
  }),
  filePath: Schema.String.annotate({ description: "File path (absolute or relative to the repo). Required for check/claim/release." }).pipe(Schema.optional),
  kind: Schema.Literals(["yield", "status", "handoff"]).annotate({
    description: "Protocol message kind; required for coordinate. yield asks the peer to pause edits, status asks for a report, handoff asks them to wrap up.",
  }).pipe(Schema.optional),
  to: Schema.String.annotate({ description: "Peer session ID to coordinate with (from cowork_peers). Required for coordinate." }).pipe(Schema.optional),
  note: Schema.String.annotate({ description: "Optional short note (max 500 chars) appended to the protocol message for coordinate." }).pipe(Schema.optional),
})
export type Input = typeof Input.Type

const Clash = Schema.Struct({
  file: Schema.String,
  otherSessions: Schema.Array(Schema.String),
})

const Peer = Schema.Struct({
  sessionID: Schema.String,
  title: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
})

export const Output = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["check"]),
    clashes: Schema.Array(Clash),
  }),
  Schema.Struct({
    action: Schema.Literals(["claim"]),
    ok: Schema.Boolean,
    conflict: Schema.Boolean,
    holder: Schema.optional(Schema.String),
    expiresAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    action: Schema.Literals(["release"]),
    ok: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literals(["peers"]),
    peers: Schema.Array(Peer),
  }),
  Schema.Struct({
    action: Schema.Literals(["coordinate"]),
    ok: Schema.Boolean,
    kind: Schema.String,
    to: Schema.String,
  }),
])
export type Output = typeof Output.Type

export const Plugin = {
  id: "opencode.tool.cowork",
  effect: Effect.fn("CoworkTool.Plugin")(function* (ctx: Context) {
    const cowork = yield* Cowork.Service
    const sessions = yield* Session.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "cowork",
          options: { codemode: false },
          description:
            "Co-work awareness for repositories with multiple active agents. Check for same-file conflicts (check), take or release advisory file claims (claim/release), list other agents in this repo (peers), or send a pre-written coordination message (coordinate: yield/status/handoff). All advisory — never blocks an edit.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const me = context.sessionID as Session.ID
              const action = input.action
              if (action === "peers") {
                const { peers } = yield* cowork.peers({ sessionID: me })
                return {
                  output: {
                    action,
                    peers: peers.map((p) => ({ sessionID: p.sessionID, title: p.title, model: p.model })),
                  } as Output,
                  content: [
                    {
                      type: "text" as const,
                      text:
                        peers.length === 0
                          ? "No other agent sessions in this repository."
                          : peers
                              .map((p) => `${p.sessionID}${p.title ? ` — ${p.title}` : ""}${p.model ? ` (${p.model})` : ""}`)
                              .join("\n"),
                    },
                  ],
                  metadata: undefined,
                }
              }
              if (action === "coordinate") {
                if (!input.to) return yield* new ToolFailure({ message: "coordinate requires `to` (peer session ID)" })
                if (!input.kind) return yield* new ToolFailure({ message: "coordinate requires `kind` (yield | status | handoff)" })
                const result = yield* cowork.coordinate({
                  from: me,
                  to: input.to as Session.ID,
                  kind: input.kind,
                  note: input.note,
                })
                return {
                  output: { action, ok: result.ok, kind: result.kind, to: result.to } as Output,
                  content: [
                    {
                      type: "text" as const,
                      text: `Coordination message (${result.kind}) delivered to ${result.to}.`,
                    },
                  ],
                  metadata: undefined,
                }
              }
              // file-based actions
              if (!input.filePath) return yield* new ToolFailure({ message: `${action} requires \`filePath\`` })
              const session = yield* sessions.get(me).pipe(Effect.option)
              if (Option.isNone(session)) return yield* new ToolFailure({ message: "Session not found" })
              const directory = session.value.location.directory
              if (action === "check") {
                const clashes = yield* cowork.clashes({ sessionID: me, directory, filePath: input.filePath })
                return {
                  output: {
                    action,
                    clashes: clashes.map((c) => ({ file: c.file, otherSessions: [...c.otherSessions] })),
                  } as Output,
                  content: [
                    {
                      type: "text" as const,
                      text:
                        clashes.length === 0
                          ? "No conflicts — no other agent has touched or claimed this file recently."
                          : clashes
                              .map((c) => `Conflict evidence on ${c.file}: ${c.otherSessions.join(", ")}`)
                              .join("\n"),
                    },
                  ],
                  metadata: undefined,
                }
              }
              if (action === "claim") {
                const result = yield* cowork.claim({ sessionID: me, directory, filePath: input.filePath })
                return {
                  output: {
                    action,
                    ok: result.ok,
                    conflict: result.conflict,
                    ...(result.holder ? { holder: result.holder } : {}),
                    ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
                  } as Output,
                  content: [
                    {
                      type: "text" as const,
                      text: result.conflict
                        ? `Claim conflict: ${result.holder} already holds a claim on this file. Coordinate before editing (cowork_coordinate) or proceed carefully.`
                        : `Claim recorded (expires in 10 minutes). Other agents will see you on this file.`,
                    },
                  ],
                  metadata: undefined,
                }
              }
              const released = yield* cowork.release({ sessionID: me, directory, filePath: input.filePath })
              return {
                output: { action: "release" as const, ok: released.ok } as Output,
                content: [
                  { type: "text" as const, text: released.ok ? "Claim released." : "No claim of yours on this file." },
                ],
                metadata: undefined,
              }
            }).pipe(Effect.orDie),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
