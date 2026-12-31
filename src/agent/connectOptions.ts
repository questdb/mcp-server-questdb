import { homedir } from "node:os"
import { sep } from "node:path"
import { parseArgs } from "node:util"
import { ENV_PORT_PIN, type PortPin } from "../bindWithRetry.js"
import { parsePort } from "../cli.js"
import {
  InvalidConsoleOriginError,
  inspectUrlCredentials,
  parseConsoleUrl,
  redactUrlCredentials,
} from "../consoleOrigin.js"
import { resolveUserPath } from "../userPaths.js"
import {
  AGENT_FLAGS,
  customAgentLaunch,
  resolveAgentIdFromFlag,
  type AgentChoice,
} from "./agentPresets.js"
import { defaultAgentWorkspace } from "./bridgeHome.js"

export const DEFAULT_CONSOLE_ORIGIN = "http://localhost:9000"
export const DEFAULT_AGENT_NAME = "Custom agent"

export type ConnectOptions = {
  // null: --agent was left out, so `connect` asks which agent to run.
  agent: AgentChoice | null
  workspace: string
  // True when --workspace was omitted and connect chose the default folder.
  isDefaultWorkspace: boolean
  // The console's address: its origin, and the path it is served under.
  consoleUrl: string
  // Neither an argument nor CONSOLE_ORIGIN gave the address.
  isDefaultConsoleUrl: boolean
  // The fixed port, and the option or variable that fixed it.
  pinnedPort: { port: number; by: PortPin } | null
  openBrowser: boolean
}

// After `connect` asked for a left-out --agent.
export type ResolvedConnectOptions = ConnectOptions & { agent: AgentChoice }

export type ConnectOptionsResult =
  | { kind: "options"; options: ConnectOptions }
  | { kind: "help" }
  | { kind: "error"; error: string }

const PORT_OPTION_PIN: PortPin = { name: "--port", unpin: "leave out --port" }

// A path under the home folder, written the short way.
export const tildePath = (
  path: string,
  home = homedir(),
  separator: string = sep,
): string => {
  if (!home) return path
  const stripped = home.replace(separator === "\\" ? /\\+$/ : /\/+$/, "")
  const isRoot =
    stripped === "" || (separator === "\\" && /^[A-Za-z]:\\+$/.test(home))
  if (isRoot) {
    const root = `${stripped}${separator}`
    if (path === root) return "~"
    return path.startsWith(root)
      ? `~${separator}${path.slice(root.length)}`
      : path
  }
  if (path === stripped) return "~"
  return path.startsWith(`${stripped}${separator}`)
    ? `~${path.slice(stripped.length)}`
    : path
}

// Option descriptions start in this column and wrap before this width.
const DESCRIPTION_COLUMN = 29
const LINE_WIDTH = 80

// `text` wrapped into the description column.
const describe = (text: string): string => {
  const lines: string[] = []
  let line = ""
  for (const word of text.split(" ")) {
    if (
      line &&
      DESCRIPTION_COLUMN + line.length + 1 + word.length > LINE_WIDTH
    ) {
      lines.push(line)
      line = word
    } else {
      line = line ? `${line} ${word}` : word
    }
  }
  lines.push(line)
  return lines.join(`\n${" ".repeat(DESCRIPTION_COLUMN)}`)
}

// The `connect` part of the help, for the main help and `connect --help`.
export const connectUsage = (launch: string): string =>
  `Let your coding agent work in the Web Console's AI Assistant:
  ${launch} connect [console-url] [options]
      Run your coding agent on this computer for the console at console-url.
      Default console-url: $CONSOLE_ORIGIN, or ${DEFAULT_CONSOLE_ORIGIN}

  Options:
    --agent <name>           ${describe(`Agent to run: ${AGENT_FLAGS.join(", ")}.`)}
                             Asks when left out.
    --workspace <dir>        Folder the agent works in.
                             Default: ${tildePath(defaultAgentWorkspace())}
    -h, --help               Print this help and exit

  Advanced:
    --agent-command "<cmd>"  ${describe("Run another ACP agent instead of --agent. A relative path starts at the workspace.")}
    --agent-name <name>      Name shown for that agent. Default: ${DEFAULT_AGENT_NAME}
    --port <n>               Fixed port for the console's connection.
                             Default: $MCP_BRIDGE_PORT, or a free one
    --no-open                Print the console link without opening it

The agent's own tools, like file edits and commands, run without asking.
Questions the agent asks you appear in the Web Console's AI Assistant.
`

const consoleUrlErrorOf = (
  raw: string,
  source: string,
  err: InvalidConsoleOriginError,
): string => {
  const { parsed, hasCredentials, mayContainCredentials } =
    inspectUrlCredentials(raw)
  if (hasCredentials) {
    return `${source} must not include credentials.`
  }
  if (!parsed) {
    return mayContainCredentials
      ? `${source} is not a URL. Use the Web Console's address, like https://questdb.example.com.`
      : `${source} '${raw}' is not a URL. Use the Web Console's address, like https://questdb.example.com.`
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return mayContainCredentials
      ? `${source} must start with http:// or https://.`
      : `${source} '${raw}' must start with http:// or https://.`
  }
  return `${source}: ${err.message}`
}

// The Web Console's address from the URL the user gave, without its query,
// fragment or trailing slash; `source` names where it came from, for the
// error. A console can be served under a path, like https://host/questdb.
const consoleUrlOf = (
  raw: string,
  source: string,
): { url: string } | { error: string } => {
  let url: URL
  try {
    url = parseConsoleUrl(raw)
  } catch (err) {
    if (err instanceof InvalidConsoleOriginError) {
      return { error: consoleUrlErrorOf(raw, source, err) }
    }
    throw err
  }
  const path = url.pathname.replace(/\/(index\.html)?$/, "")
  return { url: `${url.origin}${path}` }
}

const resolveAgentChoice = (
  agent: string | undefined,
  agentCommand: string | undefined,
  agentName: string | undefined,
  workspace: string,
): AgentChoice | null | string => {
  if (agent !== undefined && agentCommand !== undefined) {
    return "use either --agent or --agent-command, not both"
  }
  if (agentCommand !== undefined) {
    const launch = customAgentLaunch(
      agentCommand,
      agentName ?? DEFAULT_AGENT_NAME,
      workspace,
    )
    if (!launch.command.trim()) {
      return "--agent-command must not be empty"
    }
    return { kind: "custom", launch }
  }
  if (agentName !== undefined) {
    return "--agent-name can only be used with --agent-command"
  }
  if (agent === undefined) return null
  const id = resolveAgentIdFromFlag(agent)
  if (id) {
    return agent === "cursor"
      ? { kind: "preset", id, preferLegacy: true }
      : { kind: "preset", id }
  }
  return `unknown agent '${agent}'. Use one of: ${AGENT_FLAGS.join(", ")}`
}

export const parseConnectOptions = (
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): ConnectOptionsResult => {
  let parsed
  try {
    parsed = parseArgs({
      args,
      options: {
        agent: { type: "string" },
        "agent-command": { type: "string" },
        "agent-name": { type: "string" },
        workspace: { type: "string" },
        port: { type: "string" },
        "no-open": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    })
  } catch (err) {
    return {
      kind: "error",
      error: err instanceof Error ? err.message : String(err),
    }
  }
  const { values, positionals } = parsed
  if (values.help) return { kind: "help" }

  if (positionals.length > 1) {
    const joined = positionals.join(" ")
    const display =
      inspectUrlCredentials(joined).mayContainCredentials ||
      positionals.some(
        (arg) => inspectUrlCredentials(arg).mayContainCredentials,
      )
        ? "[redacted arguments]"
        : positionals.map(redactUrlCredentials).join(" ")
    return {
      kind: "error",
      error: `connect takes one Web Console URL, but got ${positionals.length}: ${display}`,
    }
  }
  const consoleUrl =
    positionals[0] !== undefined
      ? consoleUrlOf(positionals[0], "The console URL")
      : env.CONSOLE_ORIGIN !== undefined
        ? consoleUrlOf(env.CONSOLE_ORIGIN, "CONSOLE_ORIGIN")
        : { url: DEFAULT_CONSOLE_ORIGIN }
  if ("error" in consoleUrl) return { kind: "error", error: consoleUrl.error }

  if (values.workspace !== undefined && !values.workspace.trim()) {
    return { kind: "error", error: "--workspace must not be empty" }
  }
  const isDefaultWorkspace = values.workspace === undefined
  const workspace =
    values.workspace !== undefined
      ? resolveUserPath(values.workspace, cwd)
      : defaultAgentWorkspace()

  if (values["agent-name"] !== undefined && !values["agent-name"].trim()) {
    return { kind: "error", error: "--agent-name must not be empty" }
  }
  const agentName = values["agent-name"]?.trim()

  const agent = resolveAgentChoice(
    values.agent,
    values["agent-command"],
    agentName,
    workspace,
  )
  if (typeof agent === "string") return { kind: "error", error: agent }

  const port =
    values.port !== undefined
      ? parsePort(values.port, "--port")
      : parsePort(env.MCP_BRIDGE_PORT)
  if ("error" in port) return { kind: "error", error: port.error }

  return {
    kind: "options",
    options: {
      agent,
      workspace,
      isDefaultWorkspace,
      consoleUrl: consoleUrl.url,
      isDefaultConsoleUrl:
        positionals[0] === undefined && env.CONSOLE_ORIGIN === undefined,
      pinnedPort:
        "pinned" in port
          ? {
              port: port.pinned,
              by: values.port !== undefined ? PORT_OPTION_PIN : ENV_PORT_PIN,
            }
          : null,
      openBrowser: !values["no-open"],
    },
  }
}
