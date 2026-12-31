import type * as acp from "@agentclientprotocol/sdk"
import {
  BASE64_RE,
  IMAGE_TYPES,
  MAX_IMAGE_DATA_CHARS,
} from "./inboundMessages.js"

// Agents reply in content blocks; the console shows a reply as markdown.
// Everything other than text becomes the markdown that shows it, so nothing
// the agent sends is lost on the way.

// Inline images are kept with the conversation; larger ones are not shown.
// The same size as an image the user can attach: 5 MB, in base64.
export const MAX_INLINE_IMAGE_CHARS = MAX_IMAGE_DATA_CHARS
// An embedded file is shown as a code block up to this many characters.
export const MAX_EMBEDDED_TEXT_CHARS = 20_000

const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(IMAGE_TYPES)
const ASCII_WHITESPACE = /[\t\n\f\r ]+/g
const UNSAFE_URL_CHARS = /[\s\\\p{Cc}]/u

const inlineImageMimeType = (
  mimeType: string | null | undefined,
): string | null => {
  if (!mimeType) return null
  const normalized = mimeType.toLowerCase()
  return INLINE_IMAGE_TYPES.has(normalized) ? normalized : null
}

export const parseHttpUrl = (value: string): URL | null => {
  if (!/^https?:\/\/[^/?#]/i.test(value) || UNSAFE_URL_CHARS.test(value)) {
    return null
  }
  try {
    const parsed = new URL(value)
    return (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
      ? parsed
      : null
  } catch {
    return null
  }
}

const markdownHttpUrl = (uri: string): string | null => {
  const parsed = parseHttpUrl(uri)
  if (!parsed) return null
  return parsed.href.replace(/[()`]/g, (char) =>
    char === "(" ? "%28" : char === ")" ? "%29" : "%60",
  )
}

const pathOf = (uri: string): string => {
  if (!uri.startsWith("file://")) return uri
  const raw = uri.slice(7)
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

const baseName = (uri: string): string => {
  const path = pathOf(uri).replace(/[\\/]+$/, "")
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
}

const longestBacktickRun = (text: string): number => {
  let longest = 0
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length
  }
  return longest
}

// Markdown text cannot break out of a label or a code span.
const escapeLabel = (text: string): string =>
  text.replace(/[\r\n]+/g, " ").replace(/([[\]\\`*_])/g, "\\$1")

const codeSpan = (text: string): string => {
  const safe = text.replace(/[\r\n]+/g, " ")
  const fence = "`".repeat(longestBacktickRun(safe) + 1)
  const needsPadding =
    safe.startsWith("`") ||
    safe.endsWith("`") ||
    (safe.startsWith(" ") && safe.endsWith(" ") && /[^ ]/.test(safe))
  return needsPadding ? `${fence} ${safe} ${fence}` : `${fence}${safe}${fence}`
}

const paragraph = (text: string): string => `\n\n${text}\n\n`

const imageMarkdown = (
  mimeType: string,
  data: string,
  uri: string | null | undefined,
): string => {
  const safeMimeType = inlineImageMimeType(mimeType)
  const compactData = data.replace(ASCII_WHITESPACE, "")
  if (
    safeMimeType &&
    compactData.length > 0 &&
    compactData.length <= MAX_INLINE_IMAGE_CHARS &&
    BASE64_RE.test(compactData)
  ) {
    return paragraph(
      `![Image from the agent](data:${safeMimeType};base64,${compactData})`,
    )
  }
  // A remote image is linked, not loaded: the chat does not fetch from
  // addresses an agent picks.
  const remoteUri = uri ? markdownHttpUrl(uri) : null
  if (remoteUri) return paragraph(`[Image](${remoteUri})`)
  if (safeMimeType && compactData.length > MAX_INLINE_IMAGE_CHARS) {
    return paragraph("*The agent sent an image too large to show here.*")
  }
  return paragraph("*The agent sent an image that cannot be shown here.*")
}

const fenceFor = (text: string): string =>
  "`".repeat(Math.max(2, longestBacktickRun(text)) + 1)

const LANGUAGES: ReadonlyMap<string, string> = new Map([
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["py", "python"],
  ["sql", "sql"],
  ["json", "json"],
  ["md", "markdown"],
  ["sh", "bash"],
  ["yml", "yaml"],
  ["yaml", "yaml"],
])

const languageOf = (uri: string): string => {
  const extension = /\.([a-z0-9]+)$/i.exec(baseName(uri))?.[1]?.toLowerCase()
  return extension ? (LANGUAGES.get(extension) ?? "") : ""
}

const embeddedMarkdown = (
  resource: acp.EmbeddedResource["resource"],
): string => {
  const name = baseName(resource.uri) || resource.uri
  if ("text" in resource) {
    const cut = resource.text.length > MAX_EMBEDDED_TEXT_CHARS
    const text = cut
      ? `${resource.text.slice(0, MAX_EMBEDDED_TEXT_CHARS)}\n…`
      : resource.text
    const fence = fenceFor(text)
    return paragraph(
      `${codeSpan(name)}\n\n${fence}${languageOf(resource.uri)}\n${text}\n${fence}`,
    )
  }
  const safeMimeType = inlineImageMimeType(resource.mimeType)
  if (safeMimeType) {
    return imageMarkdown(safeMimeType, resource.blob, resource.uri)
  }
  return paragraph(`${codeSpan(name)} *(a binary file, not shown)*`)
}

const linkMarkdown = (link: acp.ResourceLink): string => {
  const label = link.title ?? link.name
  const remoteUri = markdownHttpUrl(link.uri)
  if (remoteUri) return ` [${escapeLabel(label)}](${remoteUri}) `
  const path = pathOf(link.uri)
  return label && label !== baseName(link.uri)
    ? ` ${escapeLabel(label)} (${codeSpan(path)}) `
    : ` ${codeSpan(path)} `
}

// The markdown that shows a content block; null for an empty one.
export const contentMarkdown = (content: acp.ContentBlock): string | null => {
  switch (content.type) {
    case "text":
      return content.text || null
    case "image":
      return imageMarkdown(content.mimeType, content.data, content.uri)
    case "audio":
      return paragraph("*The agent sent audio, which the chat cannot play.*")
    case "resource_link":
      return linkMarkdown(content)
    case "resource":
      return embeddedMarkdown(content.resource)
    default:
      return null
  }
}
