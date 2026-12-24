export class InvalidConsoleOriginError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidConsoleOriginError"
  }
}

// Matches authority userinfo before any path, query, fragment, or backslash
// delimiter, with or without a scheme (e.g. `https://user:pass@host`,
// `user:pass@host`, `user@host:9000`, `:pass@host`).
const AUTHORITY_CREDENTIALS_RE =
  /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?(?:\/\/)?[^/?#\\]+@/

export type UrlCredentialInspection = {
  parsed: URL | null
  // Authority credentials detected either via WHATWG URL parsing or an
  // authority-userinfo prefix (including schemeless or unparseable forms).
  hasCredentials: boolean
  // True whenever raw input might carry credentials (including unencoded
  // `/`, `?`, `#`, or `\` inside credentials before `@`), so callers must not
  // interpolate raw input verbatim into logs or error messages.
  mayContainCredentials: boolean
  // Safe URL with authority userinfo replaced by `[redacted]`, only when
  // cleanly parsed without remaining `@` ambiguity in host/path/query/hash.
  redactedUrl: string | null
}

export const inspectUrlCredentials = (raw: string): UrlCredentialInspection => {
  let parsed: URL | null
  try {
    parsed = new URL(raw)
  } catch {
    parsed = null
  }
  const parsedHasCredentials = Boolean(
    parsed && (parsed.username || parsed.password),
  )
  const hasCredentials =
    parsedHasCredentials || AUTHORITY_CREDENTIALS_RE.test(raw.trim())
  const mayContainCredentials = hasCredentials || raw.includes("@")
  let redactedUrl: string | null = null
  if (parsed && parsedHasCredentials) {
    const remainder = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`
    if (!remainder.includes("@")) {
      redactedUrl = `${parsed.protocol}//[redacted]@${remainder}`
    }
  }
  return { parsed, hasCredentials, mayContainCredentials, redactedUrl }
}

export const redactUrlCredentials = (raw: string): string => {
  const { parsed, redactedUrl, mayContainCredentials } =
    inspectUrlCredentials(raw)
  if (redactedUrl !== null) return redactedUrl
  if (mayContainCredentials) {
    return parsed ? "[redacted URL]" : "[redacted malformed URL]"
  }
  return raw
}

export const parseConsoleUrl = (consoleUrl: unknown): URL => {
  if (typeof consoleUrl !== "string") {
    throw new InvalidConsoleOriginError("The Web Console URL must be a string.")
  }
  let parsed: URL
  try {
    parsed = new URL(consoleUrl)
  } catch {
    throw new InvalidConsoleOriginError(
      "The Web Console URL is not a valid URL.",
    )
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidConsoleOriginError(
      "The Web Console URL must use http:// or https://.",
    )
  }
  if (parsed.username || parsed.password) {
    throw new InvalidConsoleOriginError("Use a Web Console URL without credentials.")
  }
  parsed.search = ""
  parsed.hash = ""
  return parsed
}

export const deriveAllowedOrigins = (parsed: URL): string[] => {
  const result = new Set<string>([parsed.origin])
  const loopbackHosts = new Set(["127.0.0.1", "localhost"])
  const normalizedHost = parsed.hostname.toLowerCase()
  if (loopbackHosts.has(normalizedHost)) {
    for (const alt of loopbackHosts) {
      if (alt === normalizedHost) continue
      const url = new URL(parsed.origin)
      url.hostname = alt
      result.add(url.origin)
    }
  }
  return Array.from(result)
}
