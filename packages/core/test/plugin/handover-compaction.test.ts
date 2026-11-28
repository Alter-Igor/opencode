import { describe, expect, test } from "bun:test"
import {
  buildHandoverSummary,
  extractTranscriptTail,
  handoverForModel,
  renderNote,
  type CompactionMessage,
  type HandoverFacts,
} from "../../src/plugin/handover-compaction.js"

const facts: HandoverFacts = {
  sessionID: "ses_0123456789abcdef0123456789",
  written: "2026-11-28T10:00:00.000Z",
  root: "C:/GitHub/repo---task",
  common: "C:/GitHub/repo/.git",
  main: "C:/GitHub/repo",
  branch: "handover-prototype",
  dirty: 3,
  remote: "https://github.com/Alter-Igor/repo",
  ahead: 2,
  behind: 1,
  commits: ["abc1234 fix(tui): thing (2 hours ago)"],
  tail: ["user: finish the plugin", "assistant: writing tests now"],
}

const message = (role: string, texts: string[]): CompactionMessage => raw(role, texts.map((text) => ({ type: "text", text })))

const raw = (role: string, content: unknown[]): CompactionMessage => ({ role, content }) as unknown as CompactionMessage

describe("handoverForModel", () => {
  test("env kill switch wins over everything", () => {
    expect(handoverForModel({ env: { OPENCODE_HANDOVER_COMPACTION: "0" }, options: { enabled: true }, contextLimit: 100_000 })).toBe(false)
  })

  test("env force wins over a large window", () => {
    expect(handoverForModel({ env: { OPENCODE_HANDOVER_COMPACTION: "1" }, contextLimit: 1_000_000 })).toBe(true)
  })

  test("small windows use the default 300k gate", () => {
    expect(handoverForModel({ env: {}, contextLimit: 200_000 })).toBe(true)
    expect(handoverForModel({ env: {}, contextLimit: 400_000 })).toBe(false)
  })

  test("unknown context limits stay on the standard path", () => {
    expect(handoverForModel({ env: {}, contextLimit: undefined })).toBe(false)
  })

  test("threshold is configurable via env and options, options win", () => {
    expect(handoverForModel({ env: { OPENCODE_HANDOVER_THRESHOLD: "100000" }, contextLimit: 200_000 })).toBe(false)
    expect(handoverForModel({ env: { OPENCODE_HANDOVER_THRESHOLD: "100000" }, options: { threshold: 500_000 }, contextLimit: 200_000 })).toBe(true)
  })
})

describe("extractTranscriptTail", () => {
  test("keeps user and assistant text in order and skips other roles and parts", () => {
    const tail = extractTranscriptTail([
      message("system", ["ignored"]),
      message("user", ["first"]),
      raw("assistant", [{ type: "tool-call", toolCallId: "1", toolName: "x", input: {} }]),
      raw("assistant", [{ type: "reasoning", text: "hidden" }]),
      message("assistant", ["second"]),
      raw("tool", [{ type: "tool-content", content: "ignored" }]),
      message("user", [" third ", ""]),
    ])
    expect(tail).toEqual(["user: first", "assistant: second", "user: third"])
  })

  test("caps the number of blocks at the tail", () => {
    const messages = Array.from({ length: 20 }, (_, index) => message("user", [`block ${index}`]))
    const tail = extractTranscriptTail(messages)
    expect(tail).toHaveLength(8)
    expect(tail[0]).toBe("user: block 12")
    expect(tail[7]).toBe("user: block 19")
  })

  test("truncates long blocks", () => {
    const tail = extractTranscriptTail([message("user", ["x".repeat(1000)])])
    expect(tail[0].length).toBeLessThanOrEqual("user: ".length + 480)
    expect(tail[0].endsWith("[truncated]")).toBe(true)
  })
})

describe("renderNote", () => {
  test("follows the MAI-001-60 note shape", () => {
    const note = renderNote(facts)
    expect(note).toContain("kind: topic")
    expect(note).toContain("worktree: none")
    expect(note).toContain("status: open")
    expect(note).toContain(`written: ${facts.written}`)
    for (const section of ["## Where it stopped", "## Next, in order", "## Needs the owner", "## Traps"]) {
      expect(note).toContain(section)
    }
    expect(note).toContain("Uncommitted files: 3")
    expect(note).toContain("Ahead/behind upstream: 2/1")
    expect(note).toContain("> user: finish the plugin")
    // MAI-001-60: no `#` comment after a frontmatter value.
    expect(note.split("\n").find((line) => line.startsWith("written:"))).toBe(`written: ${facts.written}`)
  })
})

describe("buildHandoverSummary", () => {
  test("carries the pointer, git state, tail and continue rules", () => {
    const summary = buildHandoverSummary(facts, "C:/GitHub/repo/.handovers/opencode-ses_0123456789abcdef.md")
    expect(summary).toContain("<handover-checkpoint>")
    expect(summary).toContain("Note: C:/GitHub/repo/.handovers/opencode-ses_0123456789abcdef.md")
    expect(summary).toContain("branch handover-prototype")
    expect(summary).toContain("3 uncommitted file(s)")
    expect(summary).toContain("MAI-001-60")
    expect(summary).toContain("user: finish the plugin")
    expect(summary).toContain("trust git over this checkpoint")
    expect(summary.length).toBeLessThanOrEqual(8000)
  })

  test("unknown upstream is reported as unknown", () => {
    const summary = buildHandoverSummary({ ...facts, ahead: undefined, behind: undefined }, "note.md")
    expect(summary).toContain("ahead/behind upstream: unknown")
  })
})
