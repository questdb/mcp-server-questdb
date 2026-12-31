import { access, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { hasAgentCli } from "../agent/agentPresets.js"
import type { AgentConfig, AgentId, BridgeEnv } from "./agents.js"
import { SERVER_NAME, SETUP_VARIABLES } from "./agents.js"
import {
  execCodex,
  getCodexServer,
  isCodexNotFound,
  putCodexServer,
  sameCodexEntry,
  stringEnv,
  type ExecFn,
} from "./codexCli.js"
import {
  getJsonServerEntry,
  readRawFileOrNull,
  upsertJsonServer,
  writeRawFile,
} from "./configWriter.js"

type EntryChange =
  // Nothing was there, and nothing was added.
  | { kind: "absent" }
  | { kind: "added" }
  | { kind: "current" }
  // Left as it is: Codex's own CLI can only write an entry that is on.
  | { kind: "off" }
  // `before` is the old entry as JSON.
  | { kind: "updated"; before: string; entry: Record<string, unknown> }
  // Codex's own CLI dropped the user's settings named in `lost`.
  | {
      kind: "overwritten"
      before: string
      entry: Record<string, unknown>
      lost: string[]
    }

export type EntryResult = { path: string } & (
  | EntryChange
  | { kind: "failed"; error: string; codexNotFound: boolean }
)

const pathExists = async (p: string): Promise<boolean> => {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

export const detectInstalledAgents = async (
  agents: Record<AgentId, AgentConfig>,
): Promise<Set<AgentId>> => {
  const detected = new Set<AgentId>()
  for (const agent of Object.values(agents)) {
    if (await hasAgentCli(agent.id)) {
      detected.add(agent.id)
      continue
    }
    for (const p of agent.detectPaths) {
      if (await pathExists(p)) {
        detected.add(agent.id)
        break
      }
    }
  }
  return detected
}

// First candidate that already exists, else the first (canonical) one.
export const resolveConfigPath = async (
  candidates: string[],
): Promise<string> => {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return candidates[0]
}

// Agents name the field that turns an entry off differently.
const isOffSwitch = ([key, value]: [string, unknown]): boolean =>
  (key === "disabled" && value === true) ||
  (key === "enabled" && value === false)

// The env an entry gets: its own, in which `setup` replaces only the variables
// it asks about. One without an answer is removed.
const mergeEnv = (
  ownEnv: Record<string, string> = {},
  chosenEnv: BridgeEnv | null,
): Record<string, string> => {
  if (!chosenEnv) return ownEnv
  const env = { ...ownEnv }
  for (const name of SETUP_VARIABLES) delete env[name]
  return Object.assign(env, chosenEnv)
}

const writeJsonEntry = async (
  agent: AgentConfig,
  path: string,
  chosenEnv: BridgeEnv | null,
): Promise<EntryChange> => {
  const raw = await readRawFileOrNull(path)
  const existing =
    raw === null ? null : getJsonServerEntry(raw, agent.configKey, SERVER_NAME)
  if (!existing && !chosenEnv) return { kind: "absent" }
  // Read only the key this agent honors (agents.ts envKey) — a stray inert
  // `env`/`environment` must not shadow or activate the live one.
  const env = mergeEnv(stringEnv(existing?.[agent.envKey]), chosenEnv)
  const kept = Object.entries(existing ?? {}).filter(
    (field) => !chosenEnv || !isOffSwitch(field),
  )
  const entry = agent.buildEntry(env, Object.fromEntries(kept))
  // As the file would hold it, without the fields that are undefined.
  const written: unknown = JSON.parse(JSON.stringify(entry))
  if (isDeepStrictEqual(existing, written)) return { kind: "current" }
  await writeRawFile(
    path,
    upsertJsonServer(raw ?? "", agent.configKey, SERVER_NAME, entry),
  )
  return existing
    ? { kind: "updated", before: JSON.stringify(existing), entry }
    : { kind: "added" }
}

// Read and write go through the codex CLI (`mcp get --json` / `mcp add`),
// which owns config.toml and validates it before writing. `mcp add` replaces
// the whole entry, so one that already starts the same way is left alone.
const writeCodexEntry = async (
  agent: AgentConfig,
  path: string,
  chosenEnv: BridgeEnv | null,
  exec: ExecFn,
): Promise<EntryChange> => {
  // Codex requires an explicitly configured CODEX_HOME to exist.
  if (chosenEnv && process.env.CODEX_HOME)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const existing = await getCodexServer(SERVER_NAME, exec)
  if (!existing && !chosenEnv) return { kind: "absent" }
  const entry = agent.buildEntry(mergeEnv(existing?.env, chosenEnv))
  const isOff = Object.entries(existing ?? {}).some(isOffSwitch)
  if (existing && sameCodexEntry(existing, entry) && !(chosenEnv && isOff))
    return { kind: "current" }
  if (!chosenEnv && isOff) return { kind: "off" }
  await putCodexServer(SERVER_NAME, entry, exec)
  return existing
    ? {
        kind: "overwritten",
        before: existing.text,
        entry,
        lost: existing.settings,
      }
    : { kind: "added" }
}

// How the `questdb` server starts is wholly ours: the entry gets the launch of
// this CLI's version, no matter what launched it before (range pins, corrupted
// specs, node_modules paths). Its other fields are the user's. Everything else
// in the config file, including bridge references outside the `questdb` entry,
// is not ours to touch. The entry keeps its own env, where users hand-add debug
// vars. `setup` passes its answers as `chosenEnv` and turns the entry on. Without
// them the entry stays on or off, and is not added when it is missing.
export const writeAgentEntry = async (
  agent: AgentConfig,
  chosenEnv: BridgeEnv | null,
  codexExec: ExecFn = execCodex,
): Promise<EntryResult> => {
  const path = await resolveConfigPath(agent.configPaths)
  try {
    const change = await (agent.format === "codex-cli"
      ? writeCodexEntry(agent, path, chosenEnv, codexExec)
      : writeJsonEntry(agent, path, chosenEnv))
    return { path, ...change }
  } catch (err) {
    return {
      path,
      kind: "failed",
      error: err instanceof Error ? err.message : String(err),
      codexNotFound: isCodexNotFound(err),
    }
  }
}
