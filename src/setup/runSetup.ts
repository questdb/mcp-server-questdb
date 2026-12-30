// Two-screen wizard: pick agents, then review env vars and confirm. Esc clears
// the current field and, when already empty, steps back to the previous prompt.
import { checkbox } from "@inquirer/prompts"
import { agentFlag, installedFirst } from "../agent/agentPresets.js"
import { DEFAULT_CONSOLE_ORIGIN } from "../agent/connectOptions.js"
import { BRIDGE_PACKAGE } from "../bridgePackage.js"
import {
  commandArg,
  DISTRIBUTION_CHANNEL,
  selfPath,
  setupCommand,
  commandShellLabel,
  shellNote,
} from "../distribution.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { brand, gray, green, red, renderBanner } from "./banner.js"
import { armFastEscape, BACK, confirmBack, text } from "./prompts.js"
import {
  buildAgents,
  grokConfigTomlAdvisory,
  SETUP_VARIABLES,
  type AgentConfig,
  type AgentId,
} from "./agents.js"
import {
  detectInstalledAgents,
  writeAgentEntry,
  type EntryResult,
} from "./applyConfig.js"
import {
  buildBridgeEnv,
  DEFAULT_PORT_LABEL,
  type SetupAnswers,
  validateConsoleOrigin,
  validatePort,
} from "./env.js"

const out = (s: string): void => void process.stdout.write(s)

// The pinned launch command, for the hint about `connect`.
const pinnedLaunch = (): string =>
  DISTRIBUTION_CHANNEL === "standalone"
    ? `node ${commandArg(selfPath())}`
    : `npx ${BRIDGE_PACKAGE}@${MCP_BRIDGE_VERSION}`

const brandTheme = { style: { highlight: (t: string) => brand(t) } }

type EnvOutcome = "back" | "cancel" | "apply"

// Returns "back" only when Esc is pressed on the first field; `values` is
// mutated so a revisited field shows the last answer.
const runEnvAndConfirm = async (
  agents: Record<AgentId, AgentConfig>,
  selectedIds: AgentId[],
  values: SetupAnswers,
): Promise<EnvOutcome> => {
  const fields = ["consoleOrigin", "port", "confirm"] as const
  let i = 0
  while (i < fields.length) {
    const field = fields[i]
    let goBack = false

    if (field === "consoleOrigin") {
      const r = await text({
        message: "CONSOLE_ORIGIN",
        default: values.consoleOrigin,
        description:
          "QuestDB Web Console URL (leave blank to choose when connecting from your terminal)",
        validate: validateConsoleOrigin,
        theme: brandTheme,
      })
      if (r === BACK) goBack = true
      else values.consoleOrigin = r
    } else if (field === "port") {
      const r = await text({
        message: "MCP_BRIDGE_PORT",
        default: values.port,
        description:
          "Port the Web Console connects to. A free port is picked by default",
        validate: validatePort,
        theme: brandTheme,
      })
      if (r === BACK) goBack = true
      else values.port = r
    } else {
      printReview(agents, selectedIds, values)
      const r = await confirmBack({
        message: `Apply this to ${selectedIds.length} agent${selectedIds.length === 1 ? "" : "s"}?`,
        default: true,
        theme: brandTheme,
      })
      if (r === BACK) goBack = true
      else return r ? "apply" : "cancel"
    }

    if (goBack) {
      if (i === 0) return "back"
      i--
    } else {
      i++
    }
  }
  return "cancel"
}

const printReview = (
  agents: Record<AgentId, AgentConfig>,
  selectedIds: AgentId[],
  values: SetupAnswers,
): void => {
  out("\n  Review\n")
  out(
    `    Agents: ${selectedIds.map((id) => agents[id].displayName).join(", ")}\n`,
  )
  const env = buildBridgeEnv(values)
  out("    Env:\n")
  for (const name of SETUP_VARIABLES)
    out(`      ${name} ${env[name] ? `= ${env[name]}` : "not set"}\n`)
  out("      Other variables in an existing entry stay.\n\n")
}

// `connect` asks which agent to run; name it when the user set up exactly
// one, so there is nothing to ask.
export const agentFlagOf = (selectedIds: AgentId[]): string =>
  selectedIds.length === 1 ? ` --agent ${agentFlag(selectedIds[0])}` : ""

// What setup did with an agent's entry, after the agent's name.
export const setupLabelOf = (result: EntryResult): string => {
  if (result.kind === "updated") return "configured (updated)"
  if (result.kind !== "overwritten") return "configured"
  // Codex does not list all of an entry's settings.
  const lost = result.lost.length ? `${result.lost.join(", ")} and ` : ""
  return `configured (overwritten; removed ${lost}any other settings you added outside env, like tool approval modes)`
}

export const runSetup = async (): Promise<number> => {
  if (!process.stdin.isTTY) {
    process.stderr.write(
      `setup is interactive and needs a TTY. Run \`${setupCommand()}\` ` +
        `directly in ${commandShellLabel()}.\n`,
    )
    return 1
  }

  armFastEscape()

  const agents = buildAgents()
  out("\n" + renderBanner() + "\n\n")
  out(
    "  Let your coding agents work with the QuestDB Web Console. " +
      `This adds ${BRIDGE_PACKAGE} to their MCP config.\n`,
  )
  out(
    gray(
      DISTRIBUTION_CHANNEL === "standalone"
        ? `  Pinning to v${MCP_BRIDGE_VERSION} (${selfPath()}), the version your QuestDB Web Console expects.`
        : `  Pinning to v${MCP_BRIDGE_VERSION}, the version your QuestDB Web Console expects.`,
    ) + "\n\n",
  )

  const values: SetupAnswers = {
    consoleOrigin: "",
    port: DEFAULT_PORT_LABEL,
  }

  let detected: Set<AgentId>
  try {
    detected = await detectInstalledAgents(agents)
  } catch {
    detected = new Set()
  }
  const preselected = new Set<AgentId>(detected)

  try {
    // Outer loop lets the first env field's Esc return to the agent picker.
    for (;;) {
      const selectedIds = await checkbox<AgentId>({
        message:
          "Step 1 — Select coding agents to configure (Space toggles, Enter confirms)",
        choices: installedFirst(detected).map((id) => ({
          name: detected.has(id)
            ? `${agents[id].displayName}  (detected)`
            : agents[id].displayName,
          value: id,
          checked: preselected.has(id),
        })),
        pageSize: Object.keys(agents).length,
        loop: false,
        theme: {
          icon: { checked: brand(" ◉"), unchecked: " ◯", cursor: "❯" },
          style: {
            highlight: (text: string) => brand(text),
            // Recap lists clean names, one per line; the "(detected)" hint
            // only matters while choosing.
            renderSelectedChoices: (selected: readonly { value: AgentId }[]) =>
              selected
                .map((c) => `\n    ${agents[c.value].displayName}`)
                .join(""),
          },
        },
      })

      if (selectedIds.length === 0) {
        out("\n  No agents selected — nothing to do.\n\n")
        return 0
      }
      preselected.clear()
      for (const id of selectedIds) preselected.add(id)

      out(
        "\n  Step 2 — Environment variables " +
          "(Enter keeps the default · Esc clears the field / goes back)\n\n",
      )
      const outcome = await runEnvAndConfirm(agents, selectedIds, values)
      if (outcome === "back") {
        out("\n")
        continue
      }
      if (outcome === "cancel") {
        out("\n  Cancelled — no files changed.\n\n")
        return 0
      }

      const env = buildBridgeEnv(values)
      out("\n")
      let anyFail = false
      let grokConfigured = false
      for (const id of selectedIds) {
        const { displayName } = agents[id]
        const res = await writeAgentEntry(agents[id], env)
        if (res.kind === "failed") {
          anyFail = true
          out(
            `  ${red("✖")} ${displayName}: ${res.error}\n    ${gray(res.path)}\n\n`,
          )
        } else {
          if (id === "cursor") grokConfigured = true
          out(
            `  ${green("✔")} ${displayName} ${setupLabelOf(res)}\n    ${gray(res.path)}\n\n`,
          )
        }
      }
      if (grokConfigured) {
        const advisory = grokConfigTomlAdvisory()
        if (advisory) out(`  ${advisory}\n\n`)
      }
      out(
        "  Done. Restart your coding agent if it was running, then ask it to connect to the QuestDB Web Console. It will show you a link to open.\n\n",
      )
      const consoleUrl = env.CONSOLE_ORIGIN
      const consoleArg = consoleUrl ? ` ${commandArg(consoleUrl)}` : ""
      const connect = `${pinnedLaunch()} connect${consoleArg}${agentFlagOf(selectedIds)}`
      out(
        `  To let your coding agent work in the Web Console's AI Assistant instead, run ${gray(connect)}${shellNote(connect)}.\n\n`,
      )
      if (!consoleUrl) {
        out(
          "  Add the address from your browser's address bar right after `connect`, because each address has its own tabs, notebooks and chats.\n" +
            `  Without one, \`connect\` uses CONSOLE_ORIGIN or ${DEFAULT_CONSOLE_ORIGIN}.\n\n`,
        )
      }
      if (DISTRIBUTION_CHANNEL === "standalone") {
        out(
          `  Keep the bundle at ${selfPath()}; agent configs launch that exact path. ` +
            "If you move it, run its `upgrade` command from the new location to repair every config.\n\n",
        )
      }
      return anyFail ? 1 : 0
    }
  } catch (err) {
    // Ctrl-C surfaces as ExitPromptError; treat as a clean cancel.
    if (err instanceof Error && err.name === "ExitPromptError") {
      out("\n  Cancelled.\n\n")
      return 0
    }
    throw err
  }
}
