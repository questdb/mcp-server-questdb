import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname } from "node:path"
import {
  AGENT_FLAGS,
  ALL_AGENT_IDS,
  installedFirst,
  AGENT_PRESETS,
  hasAgentCli,
  isAgentPresetId,
  type AgentPresetId,
} from "./agentPresets.js"
import { gray } from "../setup/banner.js"
import { lastAgentPath } from "./bridgeHome.js"

// `connect` without --agent asks which agent to run. Agents the user already
// uses come first, and the last choice is preselected, so it is one Enter.

export const installedAgents = async (
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<Set<AgentPresetId>> => {
  const found = await Promise.all(
    ALL_AGENT_IDS.map(async (id) =>
      (await hasAgentCli(id, home, env)) ? id : null,
    ),
  )
  return new Set(found.filter((id): id is AgentPresetId => id !== null))
}

export type AgentOption = {
  id: AgentPresetId
  label: string
  installed: boolean
}

// The agents in the order to offer them: the installed ones first,
// each group in the usual order. The default is the last choice, else the
// first installed agent.
export const agentOptionsOf = (
  found: Set<AgentPresetId>,
  last: AgentPresetId | null,
): { options: AgentOption[]; preselected: AgentPresetId | undefined } => {
  const options = installedFirst(found).map((id) => ({
    id,
    label: AGENT_PRESETS[id].label,
    installed: found.has(id),
  }))
  return {
    options,
    preselected: last ?? options.find((o) => o.installed)?.id,
  }
}

export const readLastAgent = async (
  path: string = lastAgentPath(),
): Promise<AgentPresetId | null> => {
  try {
    const id = (await readFile(path, "utf8")).trim()
    return isAgentPresetId(id) ? id : null
  } catch {
    return null
  }
}

export const writeLastAgent = async (
  id: AgentPresetId,
  path: string = lastAgentPath(),
): Promise<void> => {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${id}\n`)
  } catch {
    // Only a convenience: the next run asks without a preselection.
  }
}

export const NO_TTY_AGENT_ERROR = `connect cannot ask which agent to run here. Name it with --agent: ${AGENT_FLAGS.join(", ")}.`

// The question, for @inquirer/prompts' select.
export const agentQuestionOf = (
  found: Set<AgentPresetId>,
  last: AgentPresetId | null,
) => {
  const { options, preselected } = agentOptionsOf(found, last)
  return {
    message: "Select an agent to use in QuestDB Web Console",
    default: preselected,
    pageSize: options.length,
    choices: options.map((option) => ({
      value: option.id,
      name: option.installed
        ? `${option.label}  ${gray("installed")}`
        : option.label,
      short: option.label,
    })),
  }
}

// Asks in the terminal. Rejects when the user cancels (Ctrl+C).
export const askForAgent = async (): Promise<AgentPresetId> => {
  const { select } = await import("@inquirer/prompts")
  return select<AgentPresetId>(
    agentQuestionOf(await installedAgents(), await readLastAgent()),
  )
}
