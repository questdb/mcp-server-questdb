import { BRIDGE_PACKAGE, LEGACY_BRIDGE_PACKAGE } from "../bridgePackage.js"
import { setupCommand, shellNote } from "../distribution.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import {
  buildAgents,
  grokConfigTomlAdvisory,
  type AgentConfig,
} from "./agents.js"
import { writeAgentEntry } from "./applyConfig.js"
import type { ExecFn } from "./codexCli.js"

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Best-effort description of what the old entry launched, for the report line:
// the pinned spec when one is present ("0.1.0", "^0.1.0", even a corrupted
// "0.2.0@^0.1.0"), "unpinned" when the package appears without a version (bare
// npx spec, node_modules path of a global install), null when the entry never
// references the bridge at all.
const PINNABLE_PACKAGES = [BRIDGE_PACKAGE, LEGACY_BRIDGE_PACKAGE]

// Reporting must inspect only executable argv. Environment values are opaque
// user data and may coincidentally contain a package or bundle name.
const launchStrings = (entryText: string): string[] => {
  try {
    const parsed = JSON.parse(entryText) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return typeof parsed === "string" ? [parsed] : []
    }
    const parsedEntry = parsed as Record<string, unknown>
    const entry =
      parsedEntry.transport && typeof parsedEntry.transport === "object"
        ? (parsedEntry.transport as Record<string, unknown>)
        : parsedEntry
    const values: string[] = []
    if (typeof entry.command === "string") values.push(entry.command)
    if (Array.isArray(entry.command))
      values.push(
        ...entry.command.filter(
          (value): value is string => typeof value === "string",
        ),
      )
    if (Array.isArray(entry.args))
      values.push(
        ...entry.args.filter(
          (value): value is string => typeof value === "string",
        ),
      )
    return values
  } catch {
    return [entryText]
  }
}

export const describeOldPin = (entryText: string): string | null => {
  const launchText = JSON.stringify(launchStrings(entryText))
  for (const pkg of PINNABLE_PACKAGES) {
    const m = new RegExp(`${escapeRe(pkg)}@([^\\s"'\\]]+)`).exec(launchText)
    if (m) return m[1]
  }
  // Standalone entries reference the bundle file, whose name carries the pin
  // (mcp-server-questdb-<version>.mjs).
  const bundle = /mcp-server-questdb-(\d+\.\d+\.\d+[^\s"'\\/]*)\.mjs/.exec(
    launchText,
  )
  if (bundle) return bundle[1]
  return PINNABLE_PACKAGES.some((pkg) => launchText.includes(pkg))
    ? "unpinned"
    : null
}

export const describeBundlePath = (entryText: string): string | null =>
  launchStrings(entryText).find((value) =>
    /(?:^|[\\/])[^\\/]+\.mjs$/.test(value),
  ) ?? null

const bundlePathChange = (
  existingText: string,
  entry: Record<string, unknown>,
): { fromBundlePath?: string; toBundlePath?: string } => {
  const fromBundlePath = describeBundlePath(existingText)
  const toBundlePath = describeBundlePath(JSON.stringify(entry))
  return fromBundlePath && toBundlePath && fromBundlePath !== toBundlePath
    ? { fromBundlePath, toBundlePath }
    : {}
}

type AgentOutcome =
  | {
      agent: string
      kind: "updated"
      from: string | null
      path: string
      fromBundlePath?: string
      toBundlePath?: string
      lost?: string[]
    }
  | { agent: string; kind: "current"; path: string }
  | { agent: string; kind: "absent" }
  | { agent: string; kind: "off" }
  | { agent: string; kind: "failed"; path: string; error: string }

// Pins an entry that is there to this CLI's version. A missing codex binary
// means the agent isn't installed — "absent", like a missing config file for
// the JSON agents. Every other failure — a config that can't be read, codex too
// old for `--json` — may hide an entry that still pins the bridge, so it
// surfaces as "failed".
export const upgradeAgent = async (
  config: AgentConfig,
  codexExec?: ExecFn,
): Promise<AgentOutcome> => {
  const result = await writeAgentEntry(config, null, codexExec)
  const { path } = result
  const agent = config.displayName
  switch (result.kind) {
    case "absent":
    case "added":
      return { agent, kind: "absent" }
    case "current":
      return { agent, kind: "current", path }
    case "off":
      return { agent, kind: "off" }
    case "failed":
      return result.codexNotFound
        ? { agent, kind: "absent" }
        : { agent, kind: "failed", path, error: result.error }
    case "updated":
    case "overwritten":
      return {
        agent,
        kind: "updated",
        from: describeOldPin(result.before),
        path,
        ...bundlePathChange(result.before, result.entry),
        ...(result.kind === "overwritten" ? { lost: result.lost } : {}),
      }
  }
}

export const runUpgrade = async (): Promise<number> => {
  const target = MCP_BRIDGE_VERSION
  const agents = buildAgents()
  console.log(
    `${BRIDGE_PACKAGE} upgrade — pinning coding-agent configs to v${target}\n`,
  )

  const reported: string[] = []
  let changed = 0
  let failed = 0
  let grokActive = false
  const setup = setupCommand(target)
  for (const agent of Object.values(agents)) {
    const r = await upgradeAgent(agent)
    if (r.kind === "updated") {
      if (agent.id === "cursor") grokActive = true
      const baseLine =
        r.fromBundlePath && r.toBundlePath
          ? `  ✓ ${r.agent}: bundle path ${r.fromBundlePath} → ${r.toBundlePath}  (${r.path})`
          : r.from !== null
            ? `  ✓ ${r.agent}: ${r.from} → ${target}  (${r.path})`
            : `  ✓ ${r.agent}: replaced existing "questdb" entry → ${target}  (${r.path})`
      const lostNote =
        r.lost !== undefined
          ? ` (overwritten; removed ${r.lost.length ? `${r.lost.join(", ")} and ` : ""}any other settings you added outside env, like tool approval modes)`
          : ""
      reported.push(`${baseLine}${lostNote}`)
      changed++
    } else if (r.kind === "current") {
      if (agent.id === "cursor") grokActive = true
      reported.push(`  • ${r.agent}: already v${target}`)
    } else if (r.kind === "off") {
      reported.push(
        `  • ${r.agent}: turned off, so it was not changed. Run \`${setup}\`${shellNote(setup)} to turn it on with v${target}.`,
      )
    } else if (r.kind === "failed") {
      reported.push(`  ✗ ${r.agent}: ${r.error}  (${r.path})`)
      failed++
    }
    // "absent" agents (no `questdb` server entry) stay silent.
  }

  if (reported.length === 0) {
    console.log(
      `  No coding agent is set up for the QuestDB Web Console yet.\n` +
        `  Run \`${setup}\`${shellNote(setup)} to set one up.`,
    )
  } else {
    console.log(reported.join("\n"))
  }
  if (grokActive) {
    const advisory = grokConfigTomlAdvisory()
    if (advisory) console.log(`\n${advisory}`)
  }
  if (changed > 0) {
    console.log(
      `\nRestart your coding agent (or reload its MCP servers) so it uses v${target}, then ask it to connect to the QuestDB Web Console again.`,
    )
  }
  return failed > 0 ? 1 : 0
}
