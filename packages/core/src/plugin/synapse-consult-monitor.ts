export * as SynapseConsultMonitor from "./synapse-consult-monitor.js"

// Fork-only monitoring surface for the `synapse_consult` feature (AIESC-03 audit read-side,
// a step toward AIESC-07 fleet observability). synapse_consult itself only WRITES ESCALATION
// diagnostics via the observer plugin; this module parses them back out and answers the
// operational questions:
//   - how many escalations per session, and what happened to each (asked/answered/blocked/
//     rejected/error), broken down by reject code
//   - the recent consult trail for an agent across sessions
// Audit data is hash prefixes and codes only — never question text, by construction of the
// writer (synapse-consult.ts runSynapseConsult); the reader keeps it that way.
//
// Usage: the observer plugin holds the entries in memory (getDiagnosticLogs()); this module
// is pure so tests, a future CLI, or a dashboard surface can share it.

import type { DiagnosticLogEntry } from "./observer"

const consultEvents = new Set(["CONSULT_ASKED", "CONSULT_ANSWERED", "CONSULT_BLOCKED", "CONSULT_REJECTED", "CONSULT_ERROR"])

// Store-side audit lines from the durable consult budget (synapse-consult.ts). They carry
// an event, a session, and an error NAME only - never a path, question text, or body.
const consultBudgetEvents = new Set(["BUDGET_WRITE_FAILED", "BUDGET_STORE_CORRUPT", "BUDGET_LOCK_TIMEOUT"])
for (const event of consultBudgetEvents) consultEvents.add(event)

// The writer's fixed vocabularies (synapse-consult.ts ConsultRejectCode, block reasons,
// quality tiers). The reader accepts ONLY these as map keys: a tampered or foreign log
// line can then neither blow up the stat maps nor reach an assignment like
// rejectedByCode["__proto__"] on the plain object.
const consultCodes = new Set(["empty", "too_long", "credential", "email", "url", "path", "blob", "identifier", "model", "model_unknown"])
const consultBlockReasons = new Set(["disabled", "privacy-tier", "budget", "unconfigured", "ask-denied"])
const consultTiers = new Set(["economy", "balanced", "premium"])

function knownString(details: Record<string, unknown>, key: string): string | undefined {
  const value = details[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export interface ConsultEvent {
  type: string
  sessionID: string
  agent?: string
  hash?: string
  code?: string
  qualityTier?: string
  model?: string
  decidedBy?: string
  reason?: string
  servedModel?: string
  chars?: number
  timestamp?: string
}

export interface ConsultStats {
  asked: number
  answered: number
  blocked: number
  rejected: number
  errors: number
  /** Refusals caused by the ledger itself (corrupt, unwritable, lock timeout). */
  budgetIssues: number
  rejectedByCode: Record<string, number>
  blockedByReason: Record<string, number>
  tiersRequested: Record<string, number>
  lastAskAt?: string
}

// The writer wraps every consult decision as:
//   { type: "ESCALATION", timestamp, details: { event, sessionID, agent, ... } }
// so a consult event is an ESCALATION entry whose details.event names a consult outcome.
export function parseConsultEvent(entry: DiagnosticLogEntry): ConsultEvent | undefined {
  if (entry.type !== "ESCALATION") return undefined
  const details = entry.details
  if (!details || typeof details.event !== "string" || !consultEvents.has(details.event)) return undefined
  const code = knownString(details, "code")
  const reason = knownString(details, "reason")
  const qualityTier = knownString(details, "qualityTier")
  return {
    type: details.event,
    sessionID: typeof details.sessionID === "string" ? details.sessionID : (entry.sessionId ?? ""),
    agent: knownString(details, "agent"),
    hash: knownString(details, "hash"),
    code: code && consultCodes.has(code) ? code : undefined,
    qualityTier: qualityTier && consultTiers.has(qualityTier) ? qualityTier : undefined,
    model: knownString(details, "model"),
    decidedBy: knownString(details, "decidedBy"),
    reason: reason && consultBlockReasons.has(reason) ? reason : undefined,
    servedModel: knownString(details, "servedModel"),
    chars: typeof details.chars === "number" ? details.chars : undefined,
    timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
  }
}

export function parseConsultEvents(entries: readonly DiagnosticLogEntry[]): ConsultEvent[] {
  return entries.map(parseConsultEvent).filter((e): e is ConsultEvent => e !== undefined)
}

export function consultStats(events: readonly ConsultEvent[]): ConsultStats {
  const stats: ConsultStats = {
    asked: 0,
    answered: 0,
    blocked: 0,
    rejected: 0,
    errors: 0,
    budgetIssues: 0,
    rejectedByCode: {},
    blockedByReason: {},
    tiersRequested: {},
  }
  for (const e of events) {
    if (consultBudgetEvents.has(e.type)) {
      stats.budgetIssues++
      continue
    }
    if (e.type === "CONSULT_ASKED") {
      stats.asked++
      if (e.qualityTier) stats.tiersRequested[e.qualityTier] = (stats.tiersRequested[e.qualityTier] ?? 0) + 1
      if (e.timestamp && (!stats.lastAskAt || e.timestamp > stats.lastAskAt)) stats.lastAskAt = e.timestamp
    }
    if (e.type === "CONSULT_ANSWERED") stats.answered++
    if (e.type === "CONSULT_ERROR") stats.errors++
    if (e.type === "CONSULT_BLOCKED" && e.reason) stats.blockedByReason[e.reason] = (stats.blockedByReason[e.reason] ?? 0) + 1
    if (e.type === "CONSULT_BLOCKED") stats.blocked++
    if (e.type === "CONSULT_REJECTED" && e.code) stats.rejectedByCode[e.code] = (stats.rejectedByCode[e.code] ?? 0) + 1
    if (e.type === "CONSULT_REJECTED") stats.rejected++
  }
  return stats
}

// Newest-first trail, optionally narrowed to one session or agent. Hash prefixes only —
// safe to show on any surface; the question text was never logged.
export function consultRecent(
  events: readonly ConsultEvent[],
  filter?: { sessionID?: string; agent?: string; limit?: number },
): ConsultEvent[] {
  return events
    .filter((e) => (!filter?.sessionID || e.sessionID === filter.sessionID) && (!filter?.agent || e.agent === filter.agent))
    .sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""))
    .slice(0, filter?.limit ?? 20)
}

// AIESC-07 signal: a spike in rejects or blocks (vs answers) for one agent is prompt-rot
// or model-regression evidence. Simple, deterministic health reading over a window.
export type ConsultHealth = "healthy" | "no-traffic" | "watch" | "poor"
export function consultHealth(events: readonly ConsultEvent[]): ConsultHealth {
  const s = consultStats(events)
  // A broken ledger is traffic and a health signal even with no consults at all.
  if (s.asked === 0 && s.rejected === 0 && s.blocked === 0 && s.budgetIssues === 0) return "no-traffic"
  const problems = s.rejected + s.blocked + s.errors + s.budgetIssues
  if (s.answered === 0 && problems > 0) return "poor"
  if (problems > s.answered) return "watch"
  return "healthy"
}
