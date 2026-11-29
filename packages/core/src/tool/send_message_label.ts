import { isFallbackTitle } from "@opencode/util/session-title-fallback"

const MAX_LABEL_LENGTH = 120

type Labelled = { title?: string; agent?: string }

// Invisible format characters (bidi overrides, zero-width, tag characters). ZWNJ and ZWJ (U+200C,
// U+200D) are format characters too, but emoji sequences and some scripts need them, so they stay.
const FORMAT_CHARACTERS = new RegExp(`(?![${String.fromCodePoint(0x200c, 0x200d)}])\\p{Cf}`, "gu")

// The variation selectors supplement (U+E0100 to U+E01EF) can carry hidden data. U+FE0F, the emoji
// style selector, is outside this range and stays.
const HIDDEN_SELECTORS = new RegExp(`[${String.fromCodePoint(0xe0100)}-${String.fromCodePoint(0xe01ef)}]`, "gu")

// Escapes text for one double-quoted attribute. No clipping: use it for values that must stay whole.
export function escapeAttribute(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// Fold free text to one line: controls become a space, invisible characters are dropped,
// whitespace is collapsed. Nothing that survives can split the tag across lines.
function singleLine(text: string) {
  return text
    // C0 controls, DEL and C1 controls (this includes U+0085).
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(FORMAT_CHARACTERS, "")
    .replace(HIDDEN_SELECTORS, "")
    .replace(/\s+/g, " ")
    .trim()
}

// A session title is free text, so make it safe inside one double-quoted attribute.
// Clip first so the cut can never land inside an entity such as `&amp;`.
export function attributeValue(text: string) {
  const clipped = [...singleLine(text)].slice(0, MAX_LABEL_LENGTH).join("").trim()
  return escapeAttribute(clipped)
}

// ` from_title="..." from_agent="..."`. The title leads: with no usable title this returns an
// empty string, so the tag stays exactly as it was before labels existed (issue #305).
// A missing title or an old timestamped fallback title ("New session - 2026-...") is not usable.
// `agent` is the agent id, the same value `agent:<id>` accepts.
export function labelAttributes(info: Labelled | undefined) {
  const title = info?.title && !isFallbackTitle(info.title) ? attributeValue(info.title) : ""
  if (!title) return ""
  const agent = info?.agent ? attributeValue(info.agent) : ""
  return ` from_title="${title}"${agent ? ` from_agent="${agent}"` : ""}`
}

// The opening tag the receiver reads. Every value that came from a model or a person is escaped,
// so none of them can add an attribute of its own (such as a forged `from_title`).
export function incomingOpenTag(from: string, sender: Labelled | undefined, correlationId?: string) {
  // The id is caller-written, so it gets the same single-line folding as the labels
  // (no clip: the id must stay whole to match); one that folds away is omitted.
  const correlation = correlationId ? singleLine(correlationId) : ""
  return `<incoming_message from="${escapeAttribute(from)}"${labelAttributes(sender)}${correlation ? ` correlation_id="${escapeAttribute(correlation)}"` : ""}>`
}

export function replyOpenTag(from: string, session: string, replier: Labelled | undefined) {
  return `<message_reply from="${escapeAttribute(from)}" session="${escapeAttribute(session)}"${labelAttributes(replier)}>`
}
