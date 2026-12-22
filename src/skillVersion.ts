import { Resolver } from "node:dns/promises"
import type { IncomingMessage } from "node:http"
import { get } from "node:https"
import type { LookupFunction } from "node:net"
import type { Log } from "./types.js"

// The published QuestDB agent skill. Its SKILL.md frontmatter carries
// `metadata.version`, bumped on every skill release.
export const SKILL_MD_URL =
  "https://raw.githubusercontent.com/questdb/skills/main/questdb/SKILL.md"
export const SKILL_INSTALL_COMMAND = "npx skills add questdb/skills"
export const SKILL_MANUAL_INSTALL_URL =
  "https://github.com/questdb/skills#manual-copy"
export const SKILL_CHECK_ENV = "QUESTDB_SKILL_CHECK"

const FETCH_TIMEOUT_MS = 5_000
const DNS_TIMEOUT_MS = 1_000
const DNS_TRIES = 2

// The version reaches the agent's context, so accept only a short plain
// version string, never arbitrary text from the network.
const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+-]{0,31}$/

// Reads `version` from the `metadata` block of a SKILL.md frontmatter.
export const parseSkillVersion = (text: string): string | null => {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!frontmatter) return null
  const metadata = /^metadata:[ \t]*\r?\n((?:[ \t]+.*(?:\r?\n|$))*)/m.exec(
    frontmatter[1],
  )
  if (!metadata) return null
  const version = /^[ \t]+version:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m.exec(
    metadata[1],
  )
  if (!version || !VERSION_PATTERN.test(version[1])) return null
  return version[1]
}

export const isSkillCheckDisabled = (value: string | undefined): boolean =>
  value !== undefined &&
  ["0", "false", "off", "no"].includes(value.trim().toLowerCase())

// Node's default lookup (also behind global fetch) runs on a thread that
// process.exit() waits for, so a DNS server that never answers would hold up
// shutdown past its budget. Resolver queries don't block exit.
const lookup: LookupFunction = (hostname, options, callback) => {
  const resolver = new Resolver({ timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES })
  void Promise.allSettled([
    resolver.resolve4(hostname),
    resolver.resolve6(hostname),
  ]).then(([v4, v6]) => {
    const addresses = [
      ...(v4.status === "fulfilled" ? v4.value : []).map((address) => ({
        address,
        family: 4,
      })),
      ...(v6.status === "fulfilled" ? v6.value : []).map((address) => ({
        address,
        family: 6,
      })),
    ]
    if (addresses.length === 0) {
      callback(new Error(`could not resolve ${hostname}`), "")
    } else if (options.all) {
      callback(null, addresses)
    } else {
      callback(null, addresses[0].address, addresses[0].family)
    }
  })
}

const fetchText = async (url: string): Promise<string> => {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      url,
      { lookup, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      resolve,
    ).on("error", reject)
  })
  if (res.statusCode !== 200) {
    res.resume()
    throw new Error(`HTTP ${res.statusCode}`)
  }
  res.setEncoding("utf8")
  let body = ""
  for await (const chunk of res) body += chunk as string
  return body
}

export type SkillVersionCheck = { latest: () => string | null }

type StartSkillVersionCheckArgs = {
  fetchSkill?: (url: string) => Promise<string>
  log?: Log
  disabled?: boolean
}

// Fetches the latest skill version once, in the background. Never throws and
// never delays startup: until it settles, or if it fails, latest() is null.
export const startSkillVersionCheck = ({
  fetchSkill = fetchText,
  log,
  disabled = false,
}: StartSkillVersionCheckArgs = {}): SkillVersionCheck & {
  settled: Promise<void>
} => {
  let latest: string | null = null
  if (disabled) {
    log?.("INFO", `questdb skill check: disabled by ${SKILL_CHECK_ENV}`)
    return { latest: () => null, settled: Promise.resolve() }
  }
  const settled = (async () => {
    try {
      latest = parseSkillVersion(await fetchSkill(SKILL_MD_URL))
      log?.(
        "INFO",
        `questdb skill check: latest version ${latest ?? "unknown"}`,
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log?.("INFO", `questdb skill check: skipped (${reason})`)
    }
  })()
  return { latest: () => latest, settled }
}
