export * as CoworkEvent from "./cowork-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"
import { optional } from "./schema.js"
import { SessionID } from "./session-id.js"

/**
 * Co-work awareness events (Alterspective port of the Flow Deck round-14 feature).
 * Ephemeral by contract: the registry state lives in KV, the events are the
 * real-time signal for observers (TUI, deck, other agents).
 */

/** Two sessions in the same repo touched the same file within the conflict window. */
export const Clash = Event.ephemeral({
  type: "cowork.clash",
  schema: {
    sessionID: SessionID,
    /** Other sessions that touched the same file inside the window. */
    clashers: Schema.Array(SessionID),
    /** Canonicalized relative-ish file key (lowercase, forward slashes). */
    file: Schema.String,
  },
})

/** A coordination protocol message was relayed into a peer session. */
export const Coord = Event.ephemeral({
  type: "cowork.coord",
  schema: {
    sessionID: SessionID,
    /** The session that requested the coordination. */
    from: SessionID,
    kind: Schema.Literals(["yield", "status", "handoff"]),
  },
})

/** A session claimed (or released) a file — advisory lock signal. */
export const Claim = Event.ephemeral({
  type: "cowork.claim",
  schema: {
    sessionID: SessionID,
    file: Schema.String,
    action: Schema.Literals(["claimed", "released"]),
    /** Present when the claim was refused: the current holder. */
    holder: optional(SessionID),
  },
})

export const Definitions = Event.inventory(Clash, Coord, Claim)
