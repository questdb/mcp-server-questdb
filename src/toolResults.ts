import type { ToolContent } from "./types.js"

const REDACTED = "[redacted]"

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
const trailingPermissionNotice =
  /\n\n\[Permissions updated since last call: [^\n]*\]$/

const SENSITIVE_RESULT_KEYS = new Set([
  "current_variable_values",
  "current_global_variable_values",
])
const SENSITIVE_TEXT_LINE =
  /^([ \t]*current_(?:global_)?variable_values:)[^\r\n]*/gm
const SENSITIVE_KEY_REFERENCE = /\bcurrent_(?:global_)?variable_values\b/
const SENSITIVE_JSON_KEY_PATTERN = /"current_(?:global_)?variable_values"\s*:/
const SENSITIVE_JSON_TOOLS = new Set([
  "get_notebook_state",
  "get_global_variables",
])
const VARIABLE_WRITING_TOOLS = new Set([
  "apply_notebook_state",
  "apply_global_variables",
])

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

const unwrapNotices = (
  text: string,
): { prefix: string; body: string; suffix: string } => {
  const prefix = text.match(permissionNotice)?.[0] ?? ""
  let body = text.slice(prefix.length)
  let suffix = ""
  for (;;) {
    if (body.endsWith(digestEnd)) {
      const index = body.lastIndexOf("\n\n" + digestStart)
      if (index >= 0) {
        suffix = body.slice(index) + suffix
        body = body.slice(0, index)
        continue
      }
      if (body.startsWith(digestStart)) {
        suffix = body + suffix
        body = ""
        break
      }
    }
    const trailing = body.match(trailingPermissionNotice)
    if (trailing) {
      suffix = trailing[0] + suffix
      body = body.slice(0, -trailing[0].length)
      continue
    }
    break
  }
  return { prefix, body, suffix }
}

const redactSensitiveJsonKeys = (
  value: unknown,
): { value: unknown; changed: boolean } => {
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const res = redactSensitiveJsonKeys(item)
      if (res.changed) changed = true
      return res.value
    })
    return changed ? { value: next, changed: true } : { value, changed: false }
  }
  if (typeof value !== "object" || value === null) {
    return { value, changed: false }
  }
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_RESULT_KEYS.has(key)) {
      out[key] = REDACTED
      changed = true
      continue
    }
    const res = redactSensitiveJsonKeys(field)
    if (res.changed) changed = true
    out[key] = res.value
  }
  return changed ? { value: out, changed: true } : { value, changed: false }
}

export const redactToolResultTextForDebug = (
  name: string,
  text: string,
): string | null => {
  const { prefix, body, suffix } = unwrapNotices(text)
  if (body.length === 0) return text

  try {
    const parsed: unknown = JSON.parse(body)
    const redacted = redactSensitiveJsonKeys(parsed)
    return redacted.changed
      ? prefix + JSON.stringify(redacted.value) + suffix
      : text
  } catch {
    // Non-JSON payloads are handled below.
  }

  if (name === "get_workspace_state" || body.includes("<notebook_context>")) {
    const redactedBody = body.replace(SENSITIVE_TEXT_LINE, `$1 ${REDACTED}`)
    if (SENSITIVE_JSON_KEY_PATTERN.test(redactedBody)) return null
    return redactedBody === body ? text : prefix + redactedBody + suffix
  }

  if (
    SENSITIVE_KEY_REFERENCE.test(body) ||
    (SENSITIVE_JSON_TOOLS.has(name) && body.trimStart().startsWith("{"))
  ) {
    return null
  }
  return text
}

const redactVariableArgForDebug = (entry: unknown): unknown => {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return REDACTED
  }
  const record = entry as Record<string, unknown>
  const hasValue =
    Object.hasOwn(record, "value") &&
    record.value !== null &&
    record.value !== undefined
  const hasSelected =
    Object.hasOwn(record, "selected") &&
    record.selected !== null &&
    record.selected !== undefined
  if (!hasValue && !hasSelected) return entry
  return {
    ...record,
    ...(hasValue ? { value: REDACTED } : {}),
    ...(hasSelected ? { selected: REDACTED } : {}),
  }
}

export const toolArgsLogContent = (
  name: string,
  args: Record<string, unknown>,
): string => {
  if (
    !VARIABLE_WRITING_TOOLS.has(name) ||
    !Object.hasOwn(args, "variables") ||
    args.variables === null ||
    args.variables === undefined
  ) {
    return JSON.stringify(args)
  }
  const variables = Array.isArray(args.variables)
    ? args.variables.map(redactVariableArgForDebug)
    : REDACTED
  return JSON.stringify({ ...args, variables })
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
  const items: unknown[] = []
  for (const item of scopedToolContent(name, content)) {
    if (item.type === "image") {
      items.push({
        type: item.type,
        mimeType: item.mimeType,
        base64Chars: item.data.length,
      })
      continue
    }
    const base = name === "run_query" ? withoutQueryRows(item) : item
    if (base.type !== "text") {
      items.push(base)
      continue
    }
    const redactedText = redactToolResultTextForDebug(name, base.text)
    if (redactedText === null) return null
    items.push(
      redactedText === base.text ? base : { ...base, text: redactedText },
    )
  }
  return JSON.stringify(items)
}
