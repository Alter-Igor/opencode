const MAX_LABEL_LENGTH = 120

// A session title is free text, so make it safe inside one double-quoted attribute.
// Clip first so the cut can never land inside an entity such as `&amp;`.
export function attributeValue(text: string) {
  const oneLine = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  const clipped = [...oneLine].slice(0, MAX_LABEL_LENGTH).join("")
  return clipped.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// ` from_title="..." from_agent="..."`. The title leads: with no usable title this returns an
// empty string, so the tag stays exactly as it was before labels existed (issue #305).
// `agent` is the agent id, the same value `agent:<id>` accepts.
export function labelAttributes(info: { title?: string; agent?: string } | undefined) {
  const title = info?.title ? attributeValue(info.title) : ""
  if (!title) return ""
  const agent = info?.agent ? attributeValue(info.agent) : ""
  return ` from_title="${title}"${agent ? ` from_agent="${agent}"` : ""}`
}
