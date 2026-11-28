import { describe, expect, test } from "bun:test"
import { consultHealth, consultRecent, consultStats, parseConsultEvent, parseConsultEvents } from "../../src/plugin/synapse-consult-monitor"
import type { DiagnosticLogEntry } from "../../src/plugin/observer"

// Mirrors the exact writer shape in synapse.ts: every consult decision rides the
// ESCALATION channel as { type: "ESCALATION", timestamp, details: { event, sessionID, agent, ... } }.
const entry = (event: string, details: Record<string, unknown>, timestamp = "2026-11-28T00:00:00Z"): DiagnosticLogEntry => ({
  timestamp,
  type: "ESCALATION",
  details: { event, sessionID: "ses_a", agent: "small-model", ...details },
})

describe("SynapseConsultMonitor", () => {
  test("parses consult ESCALATION entries and ignores everything else", () => {
    const entries: DiagnosticLogEntry[] = [
      entry("CONSULT_ASKED", { hash: "abcd1234ef567890", chars: 120, qualityTier: "balanced", model: "auto", decidedBy: "human" }, "2026-11-28T10:00:00Z"),
      entry("CONSULT_ANSWERED", { hash: "abcd1234ef567890", servedModel: "gpt-6.1-sol", chars: 900 }, "2026-11-28T10:00:20Z"),
      entry("CONSULT_REJECTED", { code: "path" }, "2026-11-28T10:01:00Z"),
      { timestamp: "2026-11-28T10:02:00Z", type: "ESCALATION", details: { event: "TIER_ESCALATED", sessionID: "ses_a" } },
      { timestamp: "2026-11-28T10:03:00Z", type: "FALLBACK_TRIGGERED", details: { event: "CONSULT_ASKED", sessionID: "ses_a" } },
    ]
    const parsed = parseConsultEvents(entries)
    expect(parsed.length).toBe(3)
    expect(parsed[0].type).toBe("CONSULT_ASKED")
    expect(parsed[0].agent).toBe("small-model")
    expect(parsed[1].servedModel).toBe("gpt-6.1-sol")
    expect(parsed[2].code).toBe("path")
  })

  test("stats tally outcomes with reject-code and block-reason breakdowns", () => {
    const parsed = parseConsultEvents([
      entry("CONSULT_ASKED", { hash: "h1", qualityTier: "balanced", model: "auto", decidedBy: "human" }, "2026-11-28T10:00:00Z"),
      entry("CONSULT_ANSWERED", { hash: "h1", servedModel: "m", chars: 500 }),
      entry("CONSULT_REJECTED", { code: "url" }),
      entry("CONSULT_REJECTED", { code: "url" }),
      entry("CONSULT_REJECTED", { code: "identifier" }),
      entry("CONSULT_BLOCKED", { reason: "privacy-tier" }),
      entry("CONSULT_BLOCKED", { reason: "budget" }),
      entry("CONSULT_ERROR", { hash: "h2", message: "Synapse consult call failed: HTTP 503" }),
    ])
    const s = consultStats(parsed)
    expect(s.asked).toBe(1)
    expect(s.answered).toBe(1)
    expect(s.rejected).toBe(3)
    expect(s.rejectedByCode.url).toBe(2)
    expect(s.rejectedByCode.identifier).toBe(1)
    expect(s.blockedByReason["privacy-tier"]).toBe(1)
    expect(s.blockedByReason.budget).toBe(1)
    expect(s.errors).toBe(1)
    expect(s.tiersRequested.balanced).toBe(1)
    expect(s.lastAskAt).toBe("2026-11-28T10:00:00Z")
  })

  test("recent trail filters by session/agent and orders newest first", () => {
    const parsed = parseConsultEvents([
      entry("CONSULT_ASKED", { hash: "old" }, "2026-11-27T10:00:00Z"),
      entry("CONSULT_ANSWERED", { hash: "new" }, "2026-11-28T10:00:00Z"),
      { timestamp: "2026-11-28T11:00:00Z", type: "ESCALATION", details: { event: "CONSULT_ASKED", sessionID: "ses_b", agent: "other" } },
    ])
    expect(consultRecent(parsed, { sessionID: "ses_a" }).map((e) => e.hash)).toEqual(["new", "old"])
    expect(consultRecent(parsed, { agent: "other" }).length).toBe(1)
    expect(consultRecent(parsed, { limit: 1 }).length).toBe(1)
  })

  test("health reads an AIESC-07 style signal from the mix", () => {
    expect(consultHealth([])).toBe("no-traffic")
    const answered = parseConsultEvents([entry("CONSULT_ASKED", {}), entry("CONSULT_ANSWERED", {})])
    expect(consultHealth(answered)).toBe("healthy")
    const noisy = parseConsultEvents([
      entry("CONSULT_ASKED", {}),
      entry("CONSULT_ANSWERED", {}),
      entry("CONSULT_REJECTED", { code: "path" }),
      entry("CONSULT_REJECTED", { code: "url" }),
      entry("CONSULT_BLOCKED", { reason: "budget" }),
    ])
    expect(consultHealth(noisy)).toBe("watch")
    const allBlocked = parseConsultEvents([entry("CONSULT_BLOCKED", { reason: "privacy-tier" }), entry("CONSULT_REJECTED", { code: "credential" })])
    expect(consultHealth(allBlocked)).toBe("poor")
  })

  test("audit privacy holds: no question text can appear in parsed events", () => {
    // The reader only lifts a fixed set of known fields; anything the writer didn't log
    // (and the writer logs question text under NO field) cannot appear here.
    const e = parseConsultEvent(entry("CONSULT_ASKED", { hash: "h", question: "should never be read", text: "nope" }))
    expect(e).toBeDefined()
    expect(Object.keys(e!)).not.toContain("question")
    expect(JSON.stringify(e)).not.toContain("should never be read")
  })

  test("foreign or hostile keys are dropped, not echoed into stats", () => {
    // code/reason/qualityTier bind to the writer's fixed vocabularies; a tampered log
    // line (e.g. code "__proto__" or a multi-MB reason) cannot key the stat maps.
    const hostile = parseConsultEvent(
      entry("CONSULT_BLOCKED", { reason: "__proto__", code: "x".repeat(10_000), qualityTier: "" }),
    )
    expect(hostile?.reason).toBeUndefined()
    expect(hostile?.code).toBeUndefined()
    expect(hostile?.qualityTier).toBeUndefined()
    const parsed = parseConsultEvents([
      entry("CONSULT_REJECTED", { code: "__proto__" }),
      entry("CONSULT_BLOCKED", { reason: "constructor" }),
    ])
    const s = consultStats(parsed)
    expect(Object.keys(s.rejectedByCode).length).toBe(0)
    expect(Object.keys(s.blockedByReason).length).toBe(0)
    expect((s as unknown as { __proto__: unknown }).__proto__).toBe(Object.prototype)
  })
})
