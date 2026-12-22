import { access } from "node:fs/promises"
import type { AgentConfig, AgentId, BridgeEnv } from "./agents.js"
import { SERVER_NAME } from "./agents.js"
import {
  execCodex,
  getCodexServer,
  putCodexServer,
  stringEnv,
  type ExecFn,
} from "./codexCli.js"
import {
  getJsonServerEntry,
  readRawFileOrNull,
  upsertJsonServer,
  writeRawFile,
} from "./configWriter.js"

export type ApplyResult = {
  agent: string
  path: string
  status: "configured" | "reconfigured" | "failed"
  error?: string
}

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
export const resolveConfigPath = async (candidates: string[]): Promise<string> => {
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate
  }
  return candidates[0]
}

export const applyAgentConfig = async (
  agent: AgentConfig,
  env: BridgeEnv,
  codexExec: ExecFn = execCodex,
): Promise<ApplyResult> => {
  // Enter keeps this agent's preference. Don't mutate the answers shared
  // across agents: one agent may have opted out while another has not.
  const buildEntry = (existingEnv?: Record<string, string>) => {
    const previous = existingEnv?.QUESTDB_SKILL_CHECK
    return agent.buildEntry(
      env.QUESTDB_SKILL_CHECK === undefined && previous !== undefined
        ? { ...env, QUESTDB_SKILL_CHECK: previous }
        : env,
    )
  }

  const path = await resolveConfigPath(agent.configPaths)
  try {
    if (agent.format === "codex-cli") {
      const existing = await getCodexServer(SERVER_NAME, codexExec)
      await putCodexServer(SERVER_NAME, buildEntry(existing?.env), codexExec)
      return {
        agent: agent.displayName,
        path,
        status: existing !== null ? "reconfigured" : "configured",
      }
    }
    const raw = (await readRawFileOrNull(path)) ?? ""
    const existing = getJsonServerEntry(raw, agent.configKey, SERVER_NAME)
    const { content, alreadyExists } = upsertJsonServer(
      raw,
      agent.configKey,
      SERVER_NAME,
      buildEntry(stringEnv(existing?.[agent.envKey])),
    )
    await writeRawFile(path, content)
    return {
      agent: agent.displayName,
      path,
      status: alreadyExists ? "reconfigured" : "configured",
    }
  } catch (err) {
    return {
      agent: agent.displayName,
      path,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    }
  }
}
