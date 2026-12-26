import type { Log } from "./types.js"

// The published QuestDB agent skill. Its frontmatter carries metadata.version.
const SKILL_MD_URL =
  "https://raw.githubusercontent.com/questdb/skills/main/questdb/SKILL.md"
const FETCH_TIMEOUT_MS = 5_000

// The version ends up in the agent's context, so accept only a short plain
// version string, never arbitrary text from the network.
export const parseSkillVersion = (text: string): string | null => {
  const frontmatter = text.split(/^---\s*$/m)[1] ?? ""
  const version =
    /^[ \t]+version:[ \t]*["']?(\d[\w.+-]{0,31})["']?[ \t]*\r?$/m.exec(
      frontmatter,
    )
  return version?.[1] ?? null
}

const isDisabled = (): boolean =>
  ["0", "false", "off", "no"].includes(
    (process.env.QUESTDB_SKILL_CHECK ?? "").trim().toLowerCase(),
  )

export type SkillCheck = { start: () => void; note: () => string | null }

// Looks up the latest skill version once, in the background, when pairing
// starts. Until it is known, or if the lookup fails, note() is null.
export const createSkillCheck = (log?: Log): SkillCheck => {
  let started = false
  let latest: string | null = null

  const fetchLatest = async (): Promise<void> => {
    try {
      const res = await fetch(SKILL_MD_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      latest = parseSkillVersion(await res.text())
      log?.("INFO", `latest questdb skill: ${latest ?? "unknown"}`)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log?.("INFO", `questdb skill check failed: ${reason}`)
    }
  }

  return {
    start: () => {
      if (started || isDisabled()) return
      started = true
      void fetchLatest()
    },
    // Hosts such as Claude Code hide the frontmatter, so the agent has to read
    // the version from the file.
    note: () =>
      latest &&
      `The QuestDB MCP server works best with the QuestDB agent skill. The latest skill version is ${latest}. ` +
        "Look up metadata.version in the first 50 lines of the installed skill file; it may not be visible in your context. " +
        "The file is usually .claude/skills/questdb/SKILL.md or .agents/skills/questdb/SKILL.md, in the project or the home directory. " +
        "If the skill is not installed, or its version is missing or older, suggest once that the user installs the latest one with " +
        "`npx skills add questdb/skills` (or by copying it from https://github.com/questdb/skills). " +
        "If you cannot read the file, say nothing.",
  }
}
