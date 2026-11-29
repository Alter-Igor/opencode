import { Location } from "@opencode/schema/location"
import { SessionID } from "@opencode/schema/session-id"
import { Context, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, OpenApi } from "effect/http-api"
import { SessionNotFoundError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const FileInput = Schema.Struct({
  /** The acting session taking (or releasing) the claim. */
  sessionID: SessionID,
  /** Defaults to the requesting location when omitted. */
  directory: Schema.optional(Schema.String),
  filePath: Schema.String,
})

const PeerInfo = Schema.Struct({
  sessionID: SessionID,
  title: Schema.optional(Schema.String),
  directory: Schema.String,
  model: Schema.optional(Schema.String),
  parentID: Schema.optional(SessionID),
})

/**
 * Peers are always resolved relative to an acting session: the peer set is that
 * session's repo group plus sessions sharing its recently touched files, which
 * cannot be computed from a location alone.
 */
const PeersQuery = Schema.Struct({
  ...LocationQuery.fields,
  sessionID: SessionID,
}).annotate({ identifier: "CoworkPeersQuery" })

/**
 * Co-work awareness + agent coordination (Alterspective port of the Flow Deck
 * round-14 feature). Advisory file claims, peer discovery, and the
 * yield/status/handoff coordination relay. Claim/release/clashes are
 * location-scoped: they operate on the repo of the requesting session/location.
 * Peers is the exception - resolved purely from the acting session (see
 * PeersQuery), matching what the agent tool reports.
 */
export const makeCoworkGroup = <LocationId extends HttpApiMiddleware.AnyId, LocationService>(
  locationMiddleware: Context.Key<LocationId, LocationService>,
) =>
  HttpApiGroup.make("server.cowork")
    .add(
      HttpApiEndpoint.get("cowork.peers", "/api/cowork/peers", {
        query: PeersQuery,
        success: Location.response(
          Schema.Struct({
            repoKey: Schema.String,
            peers: Schema.Array(PeerInfo),
          }),
        ),
        error: [SessionNotFoundError],
      })
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "cowork.peers",
            summary: "List co-working peers",
            description:
              "Peers of the acting session: its repo group plus sessions that touched the same files in-window. The acting session itself is never listed. Discovery is resolved purely from the acting session; the request's location scope does not enter the computation.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("cowork.claim", "/api/cowork/claim", {
        query: LocationQuery,
        payload: FileInput,
        success: Location.response(
          Schema.Struct({
            ok: Schema.Boolean,
            conflict: Schema.Boolean,
            holder: Schema.optional(SessionID),
            expiresAt: Schema.optional(Schema.Finite),
          }),
        ),
      })
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "cowork.claim",
            summary: "Claim a file (advisory)",
            description:
              "Record an advisory claim on a file before editing. A claim held by another session returns conflict=true with the holder; the edit is never blocked.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("cowork.release", "/api/cowork/release", {
        query: LocationQuery,
        payload: FileInput,
        success: Location.response(Schema.Struct({ ok: Schema.Boolean })),
      })
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "cowork.release",
            summary: "Release a file claim",
            description: "Release an advisory claim previously taken by this session.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("cowork.clashes", "/api/cowork/clashes", {
        query: LocationQuery,
        payload: FileInput,
        success: Location.response(
          Schema.Struct({
            clashes: Schema.Array(
              Schema.Struct({
                file: Schema.String,
                otherSessions: Schema.Array(SessionID),
              }),
            ),
          }),
        ),
      })
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "cowork.clashes",
            summary: "Check same-file clashes",
            description:
              "Report other sessions that touched or claimed the same file inside the conflict window, without taking a claim.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("cowork.coordinate", "/api/cowork/coordinate", {
        query: LocationQuery,
        payload: Schema.Struct({
          /** The session requesting the coordination. */
          sessionID: SessionID,
          /** The peer session that receives the protocol message. */
          to: SessionID,
          kind: Schema.Literals(["yield", "status", "handoff"]),
          note: Schema.optional(Schema.String),
        }),
        success: Location.response(
          Schema.Struct({
            ok: Schema.Boolean,
            kind: Schema.String,
            to: SessionID,
          }),
        ),
        error: [SessionNotFoundError],
      })
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "cowork.coordinate",
            summary: "Send a coordination protocol message",
            description:
              "Relay a pre-written yield/status/handoff protocol message into a peer session's agent loop via its prompt admission.",
          }),
        ),
    )
    .middleware(locationMiddleware)
    .annotateMerge(OpenApi.annotations({ title: "cowork", description: "Co-work awareness and coordination routes." }))


