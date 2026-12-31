import type { ToolContent } from "./types.js"

// Older consoles append a workspace digest to the last content item. Match
// only the console's trailing block, leaving the tool's own text intact.
const digestStart = "<since_last_check>\n"
const digestEnd = "\n</since_last_check>"

export const scopedToolContent = (
  name: string,
  content: ToolContent[],
): ToolContent[] => {
  if (name === "get_workspace_state" || name === "get_recent_user_actions")
    return content
  const last = content.at(-1)
  if (last?.type !== "text" || !last.text.endsWith(digestEnd)) return content
  const index = last.text.lastIndexOf("\n\n" + digestStart)
  if (index >= 0)
    return [
      ...content.slice(0, -1),
      { ...last, text: last.text.slice(0, index) },
    ]
  return last.text.startsWith(digestStart) ? content.slice(0, -1) : content
}

// A permission change can prefix the console's JSON with this notice.
const permissionNotice = /^\[Permissions updated since last call: [^\n]*\]\n\n/

export const withoutQueryRows = (item: ToolContent): ToolContent => {
  if (item.type !== "text") return item
  const prefix = item.text.match(permissionNotice)?.[0] ?? ""
  try {
    const payload = JSON.parse(item.text.slice(prefix.length)) as {
      rows?: unknown
    } | null
    if (Array.isArray(payload?.rows)) {
      delete payload.rows
      return { ...item, text: prefix + JSON.stringify(payload) }
    }
  } catch {
    // The console can return a plain-text error.
  }
  return item
}

export const safePairingCredentialsSummary = (
  content: ToolContent[],
): string | null => {
  const first = content[0]
  if (first?.type !== "text") return null
  try {
    const parsed = JSON.parse(first.text) as Record<string, unknown>
    return JSON.stringify({
      paired: parsed.paired,
      consoleOrigin: parsed.consoleOrigin,
      permissions: parsed.permissions,
      browserOpened: parsed.browserOpened,
    })
  } catch {
    return null
  }
}

export const toolResultLogContent = (
  name: string,
  content: ToolContent[],
): string | null => {
  if (name === "get_pairing_credentials")
    return safePairingCredentialsSummary(content)
  return JSON.stringify(
    scopedToolContent(name, content).map((item) => {
      if (item.type === "image") {
        return {
          type: item.type,
          mimeType: item.mimeType,
          base64Chars: item.data.length,
        }
      }
      return name === "run_query" ? withoutQueryRows(item) : item
    }),
  )
}
