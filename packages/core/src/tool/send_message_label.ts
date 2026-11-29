const MAX_LABEL_LENGTH = 120

// A session title is free text, so make it safe inside one double-quoted attribute.
// Clip first so the cut can never land inside an entity such as `&amp;`.
export function attributeValue(text: string) {
  const oneLine = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
  const clipped = [...oneLine].slice(0, MAX_LABEL_LENGTH).join("")
  return clipped.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// ` from_title="..." from_agent="..."`, or an empty string when neither is known.
export function labelAttributes(info: { title?: string; agent?: string } | undefined) {
  const title = info?.title ? attributeValue(info.title) : ""
  const agent = info?.agent ? attributeValue(info.agent) : ""
  return `${title ? ` from_title="${title}"` : ""}${agent ? ` from_agent="${agent}"` : ""}`
}
