import { isFallbackTitle } from "@opencode/util/session-title-fallback"

const MAX_LABEL_LENGTH = 120

type Labelled = { title?: string; agent?: string }

// Escapes text for one double-quoted attribute. No clipping: use it for values that must stay whole.
export function escapeAttribute(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// A session title is free text, so make it safe inside one double-quoted attribute.
// Clip first so the cut can never land inside an entity such as `&amp;`.
export function attributeValue(text: string) {
  const oneLine = text
    // C0 controls, DEL and C1 controls (this includes U+0085).
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    // Invisible format characters (bidi overrides, zero-width, tag characters). ZWJ and ZWNJ stay:
    // emoji sequences and some scripts need them.
    .replace(/(?![‌‍])\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
  const clipped = [...oneLine].slice(0, MAX_LABEL_LENGTH).join("").trim()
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
  const correlation = correlationId ? ` correlation_id="${escapeAttribute(correlationId)}"` : ""
  return `<incoming_message from="${escapeAttribute(from)}"${labelAttributes(sender)}${correlation}>`
}

export function replyOpenTag(from: string, session: string, replier: Labelled | undefined) {
  return `<message_reply from="${escapeAttribute(from)}" session="${escapeAttribute(session)}"${labelAttributes(replier)}>`
}
