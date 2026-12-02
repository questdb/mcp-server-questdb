export class InvalidConsoleOriginError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidConsoleOriginError"
  }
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
