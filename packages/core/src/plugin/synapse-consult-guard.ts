export * as SynapseConsultGuardPlugin from "./synapse-consult-guard.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Unattended } from "../permission.js"
import { SYNAPSE_CONSULT_TOOL } from "./synapse-consult"

// Fork-only V2 guard for `synapse_consult` (AIESC-02: the escalation gate is human-owned).
// A config wildcard (`permission: {"*": "allow"}`), an agent rule, or any saved rule must
// not auto-approve an outbound escalation, so this hook upgrades a computed "allow" for
// the synapse_consult action back to "ask" before the assert short-circuit (permission.ts
// returns on "allow" without prompting).
//
// It must also DENY in unattended runs, not merely force ask: permission.ts settles a
// forced "ask" against configured+unattended rules and can restore allow afterwards
// (permission.ts unattended settlement), which would silently approve escalations in
// headless mode. Deny is returned to the caller verbatim, so the gate fails closed.
//
// Combined with the tool's `always: []` (no rule is ever saved), every distinct question
// requires a fresh, informed human approval. This plugin's id is in the `guarded` set in
// internal.ts: repository config cannot remove it while the consult tool exists.

// The hook mutation, exported as a plain function so tests can exercise the real logic
// without an Effect host context. Mutates the event; returns whether the guard enforced
// (or deliberately left) a non-allow gate for this action.
export function consultGuardEvent(event: { action: string; effect: string; message?: string }, unattended: boolean): boolean {
  if (event.action !== SYNAPSE_CONSULT_TOOL) return false
  if (event.effect === "deny") return false
  if (event.effect === "allow") event.effect = "ask"
  if (unattended) {
    event.effect = "deny"
    event.message = "synapse_consult needs approval and nobody is present to give it (AIESC-02: the escalation gate is human-owned; unattended runs must not escalate)."
  }
  return true
}

export const Plugin = define({
  id: "opencode.fork.synapse-consult-guard",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.gen(function* () {
        const unattended = (yield* Unattended) !== undefined
        consultGuardEvent(event, unattended)
      }),
    )
  }),
})
