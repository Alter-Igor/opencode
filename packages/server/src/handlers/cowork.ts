import { Cowork } from "@opencode/core/cowork"
import { Location } from "@opencode/core/location"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { InvalidRequestError, SessionNotFoundError } from "@opencode/protocol/errors"

const missingSession = (sessionID: string) =>
  new SessionNotFoundError({ sessionID, message: `Session not found: ${sessionID}` })

export const CoworkHandler = HttpApiBuilder.group(Api, "server.cowork", (handlers) =>
  Effect.gen(function* () {
    const cowork = yield* Cowork.Service
    return handlers
      .handle(
        "cowork.peers",
        Effect.fn(function* (ctx) {
          // One definition of "peer": the core service, which matches the repo
          // group AND shared touched files. Do not re-implement the filter here.
          const location = yield* Location.Service
          return yield* response(
            Effect.gen(function* () {
              const peers = yield* cowork
                .peers({ sessionID: ctx.query.sessionID, directory: location.directory })
                .pipe(
                  Effect.catchTag("Session.InvalidListCursorError", () =>
                    Effect.die(new Error("unreachable: list without a cursor cannot produce an invalid-cursor error")),
                  ),
                  Effect.catchTag("Session.NotFoundError", (error) => Effect.fail(missingSession(error.sessionID))),
                )
              return { repoKey: Cowork.repoKey(location.directory), peers }
            }),
          )
        }),
      )
      .handle(
        "cowork.claim",
        Effect.fn(function* (ctx) {
          const location = yield* Location.Service
          return yield* response(
            cowork.claim({
              sessionID: ctx.payload.sessionID,
              directory: ctx.payload.directory || location.directory,
              filePath: ctx.payload.filePath,
            }),
          )
        }),
      )
      .handle(
        "cowork.release",
        Effect.fn(function* (ctx) {
          const location = yield* Location.Service
          return yield* response(
            cowork.release({
              sessionID: ctx.payload.sessionID,
              directory: ctx.payload.directory || location.directory,
              filePath: ctx.payload.filePath,
            }),
          )
        }),
      )
      .handle(
        "cowork.clashes",
        Effect.fn(function* (ctx) {
          const location = yield* Location.Service
          return yield* response(
            Effect.gen(function* () {
              const clashes = yield* cowork.clashes({
                sessionID: ctx.payload.sessionID,
                directory: ctx.payload.directory || location.directory,
                filePath: ctx.payload.filePath,
              })
              return { clashes: clashes.map((c) => ({ file: c.file, otherSessions: [...c.otherSessions] })) }
            }),
          )
        }),
      )
      .handle(
        "cowork.coordinate",
        Effect.fn(function* (ctx) {
          return yield* response(
            cowork
              .coordinate({
                from: ctx.payload.sessionID,
                to: ctx.payload.to,
                kind: ctx.payload.kind,
                note: ctx.payload.note,
              })
              .pipe(
                Effect.catchTag("Cowork.InvalidRequestError", (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                ),
                Effect.catchTag("Session.NotFoundError", (error) => Effect.fail(missingSession(error.sessionID))),
                Effect.catchTag("Session.PromptConflictError", (error) =>
                  Effect.fail(
                    new InvalidRequestError({
                      message: `Prompt conflict on the peer session: ${error.messageID}`,
                    }),
                  ),
                ),
                Effect.catchTag("Session.AttachmentError", (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                ),
                Effect.catchTag("Session.SkillNotFoundError", (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                ),
                Effect.catchTag("Session.BusyError", (error) =>
                  Effect.fail(
                    new InvalidRequestError({ message: `Peer session is busy: ${error.sessionID}` }),
                  ),
                ),
                Effect.catchTag("FileSystem.DirectoryNotFoundError", (error) =>
                  Effect.fail(missingSession(ctx.payload.to)),
                ),
              ),
          )
        }),
      )
  }),
)
