import { isFallbackTitle } from "@opencode/util/session-title-fallback"

const MAX_LABEL_LENGTH = 120

type Labelled = { title?: string; agent?: string }

// Invisible format characters (bidi overrides, zero-width, tag characters). ZWNJ and ZWJ (U+200C,
// U+200D) are format characters too, but emoji sequences and some scripts need them, so they stay.
const FORMAT_CHARACTERS = new RegExp(`(?![${String.fromCodePoint(0x200c, 0x200d)}])\\p{Cf}`, "gu")

// The variation selectors supplement (U+E0100 to U+E01EF) can carry hidden data. U+FE0F, the emoji
// style selector, is outside this range and stays.
const HIDDEN_SELECTORS = new RegExp(`[${String.fromCodePoint(0xe0100)}-${String.fromCodePoint(0xe01ef)}]`, "gu")

// Unassigned code points (Cn: covers the noncharacters U+FFFE/U+FFFF, U+FDD0-U+FDEF, and U+2065)
// and lone surrogates (Cs) can carry hidden data but never render text, so they go (issue #308).
const UNRESERVED_CHARACTERS = /[\p{Cn}\p{Cs}]/gu

// The remaining default-ignorable code points that Unicode still assigns: CGJ U+034F, the Hangul
// fillers U+115F/U+1160/U+3164, the Mongolian free variation separators U+180B-U+180E, ZWSP
// U+200B, and the BOM U+FEFF. Emoji variation selectors U+FE00-FE0F stay, matching the
// ZWJ/ZWNJ exception above. Built from code points so no invisible character lands in this file.
const FILLER_CHARACTERS = new RegExp(
  `[${[0x034f, 0x115f, 0x1160, 0x180b, 0x180c, 0x180d, 0x180e, 0x200b, 0x3164, 0xfeff]
    .map((code) => String.fromCodePoint(code))
    .join("")}]`,
  "gu",
)

// Fallback titles with millisecond or digit-count variants render like the real fallback label, so
// they are not usable either. The shared policy in @opencode/util is exact; this catch-all runs on
// the folded title, so padded and invisible-character-prefixed lookalikes fall to it too.
const FALLBACK_LOOKALIKE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

const JOINERS = new RegExp(`[${String.fromCodePoint(0x200c, 0x200d)}]`, "g")

// For bodies, the joiner exemption of FORMAT_CHARACTERS is not needed: the text is not a title,
// and a joiner hidden between `<` and a tag name would render the forgery to the reader. Strips
// every format character, the C1 controls, and the BMP private use area (which can render blank).
const BODY_INVISIBLE = new RegExp(
  `[\\p{Cf}\\u0080-\\u009f\\uE000-\\uF8FF]`,
  "gu",
)

// Escapes text for one double-quoted attribute. No clipping: use it for values that must stay whole.
export function escapeAttribute(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// Fold free text to one line: controls become a space, invisible characters are dropped,
// whitespace is collapsed. Nothing that survives can split the tag across lines. Exported for
// other single-line guarantees (the cowork coordinate note, issue #308).
export function singleLine(text: string) {
  return text
    // C0 controls, DEL and C1 controls (this includes U+0085).
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(FORMAT_CHARACTERS, "")
    .replace(HIDDEN_SELECTORS, "")
    .replace(UNRESERVED_CHARACTERS, "")
    .replace(FILLER_CHARACTERS, "")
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
// A missing title, a timestamped fallback title or lookalike ("New session - 2026-..."), or one
// that folds to nothing or only the preserved joiners is not usable.
// `agent` is the agent id, the same value `agent:<id>` accepts.
export function labelAttributes(info: Labelled | undefined) {
  const title = info?.title ? singleLine(info.title) : ""
  // The guard text drops the preserved joiners, so a lookalike cannot hide one inside "New ses<ZWJ>ion".
  const guarded = title.replace(JOINERS, "")
  if (!guarded || isFallbackTitle(guarded) || FALLBACK_LOOKALIKE.test(guarded)) return ""
  const agent = info?.agent ? attributeValue(info.agent) : ""
  return ` from_title="${attributeValue(title)}"${agent ? ` from_agent="${agent}"` : ""}`
}

// Bodies are wrapped in tags, so tag-like text inside a body must not end the real tag early and
// open a forged one (issue #308). Invisible characters go first (controls, all Cf including the
// joiners, C1, unassigned/surrogates, ignorable fillers, hidden selectors, private use), because
// `<` + invisible + name dodges the escape while still rendering as a tag to the reader. Then the
// `<` before any wrapper tag name is escaped; the reader still sees what was written, just not as
// markup. An entity that decodes to `<` before a wrapper name (`&lt;`, `&#60;`, `&#x3c;`, any case,
// with optional leading zeros) is double-encoded first so a decoding renderer cannot re-materialize
// the forged tag. Only the real opening tag's `from` is a sender.
export function neutralizeBody(text: string) {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(BODY_INVISIBLE, "")
    .replace(UNRESERVED_CHARACTERS, "")
    .replace(HIDDEN_SELECTORS, "")
    .replace(FILLER_CHARACTERS, "")
    .replace(
      /&((?:lt|#0*60|#0*[xX]0*3c));\s*(\/?)\s*(incoming_message|message_reply|message_delivery)/gi,
      "&amp;$1;$2$3",
    )
    .replace(/<\s*(\/?)\s*(incoming_message|message_reply|message_delivery)/gi, "&lt;$1$2")
}

// The opening tag the receiver reads. Every value that came from a model or a person is escaped,
// so none of them can add an attribute of its own (such as a forged `from_title`).
export function incomingOpenTag(from: string, sender: Labelled | undefined, correlationId?: string) {
  // The schema bounds the id to a 128-char token set, so folding is a no-op for accepted values;
  // it stays so a bypassed schema still cannot split the tag line, and an id that folds away is omitted.
  const correlation = correlationId ? singleLine(correlationId) : ""
  return `<incoming_message from="${escapeAttribute(from)}"${labelAttributes(sender)}${correlation ? ` correlation_id="${escapeAttribute(correlation)}"` : ""}>`
}

export function replyOpenTag(from: string, session: string, replier: Labelled | undefined) {
  return `<message_reply from="${escapeAttribute(from)}" session="${escapeAttribute(session)}"${labelAttributes(replier)}>`
}
