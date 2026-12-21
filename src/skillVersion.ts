import type { Log } from "./types.js"

// The published QuestDB agent skill. Its SKILL.md frontmatter carries
// `metadata.version`, bumped on every skill release.
export const SKILL_MD_URL =
  "https://raw.githubusercontent.com/questdb/skills/main/questdb/SKILL.md"
export const SKILL_INSTALL_COMMAND = "npx skills add questdb/skills"
export const SKILL_CHECK_ENV = "QUESTDB_SKILL_CHECK"

const FETCH_TIMEOUT_MS = 5_000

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

export type SkillVersionCheck = { latest: () => string | null }

type StartSkillVersionCheckArgs = {
  fetchImpl?: typeof fetch
  log?: Log
  disabled?: boolean
}

// Fetches the latest skill version once, in the background. Never throws and
// never delays startup: until it settles, or if it fails, latest() is null.
export const startSkillVersionCheck = ({
  fetchImpl,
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
      const fetchSkill = fetchImpl ?? globalThis.fetch
      if (typeof fetchSkill !== "function") {
        log?.("INFO", "questdb skill check: skipped (fetch unavailable)")
        return
      }
      const res = await fetchSkill(SKILL_MD_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      latest = parseSkillVersion(await res.text())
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
