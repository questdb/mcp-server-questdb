import type * as acp from "@agentclientprotocol/sdk"
import type {
  AgentConfig,
  AgentConfigChoice,
  AgentConfigSetting,
} from "../agentProtocol.js"

// Agents name the same setting differently. The ACP category is preferred;
// these ids cover adapters that leave it out.
const MODEL_IDS = ["model"]
const EFFORT_IDS = [
  "effort",
  "reasoning_effort",
  "thinkingLevel",
  "thought_level",
]

type SelectOption = Extract<acp.SessionConfigOption, { type: "select" }>

const isSelect = (option: acp.SessionConfigOption): option is SelectOption =>
  option.type === "select"

const choicesOf = (option: SelectOption): AgentConfigChoice[] =>
  option.options.flatMap((entry): AgentConfigChoice[] =>
    "group" in entry
      ? entry.options.map((choice) => ({
          value: choice.value,
          name: choice.name,
          description: choice.description ?? null,
          group: entry.name,
        }))
      : [
          {
            value: entry.value,
            name: entry.name,
            description: entry.description ?? null,
            group: null,
          },
        ],
  )

const findSetting = (
  options: acp.SessionConfigOption[],
  category: string,
  ids: string[],
): AgentConfigSetting | null => {
  const option =
    options
      .filter(isSelect)
      .find((candidate) => candidate.category === category) ??
    options.filter(isSelect).find((candidate) => ids.includes(candidate.id))
  return option
    ? {
        id: option.id,
        current: option.currentValue,
        choices: choicesOf(option),
      }
    : null
}

// The id of a model setting that comes from a session's `models` field rather
// than its config options. It is switched with session/set_model.
export const SESSION_MODEL_ID = "session/set_model"

// The `models` field some agents, like Gemini CLI, report instead of a model
// config option. It is not part of the stable ACP schema.
export type SessionModels = {
  currentModelId: string
  availableModels: {
    modelId: string
    name: string
    description?: string | null
  }[]
}

const sessionModelSetting = (
  models: SessionModels | null | undefined,
): AgentConfigSetting | null =>
  models && models.availableModels.length > 0
    ? {
        id: SESSION_MODEL_ID,
        current: models.currentModelId,
        choices: models.availableModels.map((model) => ({
          value: model.modelId,
          name: model.name,
          description: model.description ?? null,
          group: null,
        })),
      }
    : null

// A session's response or update, as far as the console's settings go.
export type SessionSettings = {
  configOptions?: acp.SessionConfigOption[] | null
  models?: SessionModels | null
}

export const toAgentConfig = ({
  configOptions,
  models,
}: SessionSettings): AgentConfig => {
  const options = configOptions ?? []
  const model =
    findSetting(options, "model", MODEL_IDS) ?? sessionModelSetting(models)

  // The protocol selects by value, so duplicate IDs are the same choice.
  // Keep the first entry's label, description, and position.
  const seen = new Set<string>()
  if (model)
    model.choices = model.choices.filter(({ value }) => {
      if (seen.has(value)) return false
      seen.add(value)
      return true
    })

  return {
    model,
    effort: findSetting(options, "thought_level", EFFORT_IDS),
  }
}

// Replies keep the picker's caption, even after the agent's choices change.
// A group qualifies a shared name only if it distinguishes every match.
export const confirmedModelName = (
  model: AgentConfigSetting | null,
): string | null => {
  if (!model) return null
  const current = model.choices.find(({ value }) => value === model.current)
  if (!current) return model.current

  const name = current.name.trim().toLowerCase()
  const groups = model.choices
    .filter((choice) => choice.name.trim().toLowerCase() === name)
    .map(({ group }) => group?.trim().toLowerCase())
  if (groups.length === 1) return current.name

  const useGroups =
    groups.every(Boolean) && new Set(groups).size === groups.length
  const qualifier =
    useGroups && current.group ? current.group.trim() : current.value
  return `${current.name} (${qualifier})`
}

// The choices of a setting whose value in use is not known.
export const withoutCurrent = (
  setting: AgentConfigSetting | null,
): AgentConfigSetting | null => setting && { ...setting, current: null }

export type DesiredAgentConfig = {
  model: string | null
  effort: string | null
}

// Why the actual value of a setting on a session is not known: guessed from the
// agent's last known catalog because a reopened session omitted it, or doubted
// because the agent did not answer a change that can affect it.
type Unconfirmed = false | "guessed" | "doubted"
export type UnconfirmedAgentConfig = {
  model: Unconfirmed
  effort: Unconfirmed
}

// Combines a newer config snapshot onto an earlier one (e.g., repeated
// config_option_update notifications during session/load). A full snapshot
// with a model replaces an earlier full snapshot so switching to a model
// without effort clears effort; partial updates and empty snapshots keep
// the other field.
export const mergeConfigUpdate = (
  previous: AgentConfig | null,
  next: AgentConfig,
): AgentConfig | null => {
  if (!next.model && !next.effort) return previous
  if (!previous) return next
  if (next.model && next.effort) return next
  if (next.model) {
    return previous.model
      ? next
      : { model: next.model, effort: previous.effort }
  }
  return { model: previous.model, effort: next.effort }
}

// Resolves a reopened session's config from the reopen response, any
// config_option_update notifications emitted while reopening, and the agent's
// already-known catalog. Fields taken only from the fallback catalog are
// marked unconfirmed so applySettings still applies explicit user choices.
export const resolveReopenedConfig = (
  response: SessionSettings,
  captured: AgentConfig | null,
  fallback: AgentConfig | null,
): { config: AgentConfig; unconfirmed: UnconfirmedAgentConfig } => {
  const fromResponse = toAgentConfig(response)
  const reported =
    fromResponse.model?.id === SESSION_MODEL_ID && !fromResponse.effort
      ? { model: fromResponse.model, effort: captured?.effort ?? null }
      : mergeConfigUpdate(captured, fromResponse)

  if (!reported) {
    const model = fallback?.model ?? null
    const effort = fallback?.effort ?? null
    return {
      config: { model, effort },
      unconfirmed: {
        model: model !== null && "guessed",
        effort: effort !== null && "guessed",
      },
    }
  }

  const model = reported.model ?? fallback?.model ?? null
  const effort =
    reported.effort ??
    (reported.model && reported.model.id !== SESSION_MODEL_ID
      ? null
      : (fallback?.effort ?? null))

  return {
    config: { model, effort },
    unconfirmed: {
      model: reported.model === null && model !== null && "guessed",
      effort: reported.effort === null && effort !== null && "guessed",
    },
  }
}

// The set_config_option calls that move a session to the console's choices.
// A choice the agent does not offer is skipped, so a stale preference never
// fails a turn.
export const configChanges = (
  config: AgentConfig,
  desired: DesiredAgentConfig,
  unconfirmed?: UnconfirmedAgentConfig,
): { configId: string; value: string }[] => {
  const changes: { configId: string; value: string }[] = []
  for (const [setting, value, force] of [
    [config.model, desired.model, !!unconfirmed?.model],
    [config.effort, desired.effort, !!unconfirmed?.effort],
  ] as const) {
    if (!setting || value === null || (!force && setting.current === value))
      continue
    if (!setting.choices.some((choice) => choice.value === value)) continue
    changes.push({ configId: setting.id, value })
  }
  return changes
}
