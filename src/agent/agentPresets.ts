import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { promisify } from "node:util"
import type { Log } from "../types.js"
import { pathFolders, resolveUserPath } from "../userPaths.js"
import {
  needsWindowsShell,
  spawnArgsOf,
  spawnCommandOf,
} from "./acpAgentProcess.js"
import {
  agentInstallOf,
  ensureAgentInstalled,
  isAgentInstalled,
  packageBinPath,
} from "./agentInstaller.js"

export type AgentLaunch = {
  id: string
  label: string
  command: string
  args: string[]
  env: Record<string, string>
  // The ACP auth method the bridge calls before the first session, for agents
  // that need one even when their own CLI is signed in.
  authMethodId?: string
  // Runs a separate agent process for each conversation, for agents that
  // share the MCP servers of all their sessions.
  processPerConversation?: boolean
  // Runs the command through the shell, for Windows .cmd/.bat launchers.
  shell?: boolean
}

type CliCheck = {
  args: string[]
  // Says why the CLI cannot be used, from what it printed, or null when it can.
  // Throws when the output does not tell.
  problemIn: (output: string) => string | null
}

type AgentPreset = {
  label: string
  cli: string
  args: string[]
  adapterEnv?: "CLAUDE_CODE_EXECUTABLE" | "CODEX_PATH" | "PI_ACP_PI_PACKAGE_DIR"
  check?: CliCheck
  authMethodId?: string
  processPerConversation?: boolean
}

const isWindows = process.platform === "win32"

const cursorProblem = (output: string): string | null =>
  /^Usage: \S+ acp\b/m.test(output)
    ? null
    : "Your Cursor CLI is too old to work with the QuestDB Web Console. Update it with `cursor-agent update`, then run the connect command again."

// Before 0.68.0, Gemini CLI still sends a reopened session's old history after
// it answered session/load, so it would show up in the next reply. 0.68 and
// 0.69 do not load the QuestDB tools on Node.js 26. A nightly build can be older
// than the release it is named after, so its date tells.
const GEMINI_MIN_MINOR = 70
const GEMINI_MIN_NIGHTLY = 20261120

const geminiProblem = (output: string): string | null => {
  const match =
    /^v?((\d+)\.(\d+)\.\d+(?:-nightly\.(\d{8}))?(?:[-+.]\S*)?)\s*$/m.exec(
      output,
    )
  if (!match) throw new Error("it did not print its version")
  const [, version, major, minor, nightly] = match
  const isRecent = nightly
    ? Number(nightly) >= GEMINI_MIN_NIGHTLY
    : Number(major) > 0 || Number(minor) >= GEMINI_MIN_MINOR
  return isRecent
    ? null
    : `Your Gemini CLI is version ${version}, but the QuestDB Web Console needs 0.${GEMINI_MIN_MINOR}.0 or later. Update it, for example with \`npm install -g @google/gemini-cli@latest\`, then run the connect command again.`
}

export const AGENT_PRESETS = {
  claude: {
    label: "Claude Code",
    cli: "claude",
    args: [],
    adapterEnv: "CLAUDE_CODE_EXECUTABLE",
  },
  codex: { label: "Codex", cli: "codex", args: [], adapterEnv: "CODEX_PATH" },
  cursor: {
    label: "Cursor",
    cli: "cursor-agent",
    args: ["acp"],
    authMethodId: "cursor_login",
    check: { args: ["help", "acp"], problemIn: cursorProblem },
  },
  antigravity: { label: "Antigravity", cli: "agy", args: ["acp"] },
  opencode: {
    label: "OpenCode",
    cli: "opencode",
    args: ["acp"],
    processPerConversation: true,
  },
  pi: { label: "Pi", cli: "pi", args: [], adapterEnv: "PI_ACP_PI_PACKAGE_DIR" },
  copilot: { label: "GitHub Copilot", cli: "copilot", args: ["--acp"] },
  gemini: {
    label: "Gemini CLI",
    cli: "gemini",
    args: ["--acp"],
    check: { args: ["--version"], problemIn: geminiProblem },
  },
} as const satisfies Record<string, AgentPreset>

export type AgentPresetId = keyof typeof AGENT_PRESETS

// An agent that connect cannot start for a reason the user can fix. The
// message says how, so connect prints it as is instead of as a crash.
export class AgentNotRunnable extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentNotRunnable"
  }
}

// Preset ids also identify saved conversations. The CLI can use a shorter name.
export const agentFlag = (id: AgentPresetId): string =>
  id === "antigravity" ? AGENT_PRESETS.antigravity.cli : id

export const ALL_AGENT_IDS = Object.keys(AGENT_PRESETS) as AgentPresetId[]
export const AGENT_FLAGS = ALL_AGENT_IDS.map(agentFlag)

const AGENT_ID_BY_FLAG: ReadonlyMap<string, AgentPresetId> = new Map(
  ALL_AGENT_IDS.flatMap((id): [string, AgentPresetId][] => {
    const flag = agentFlag(id)
    return flag === id
      ? [[id, id]]
      : [
          [id, id],
          [flag, id],
        ]
  }),
)

export const resolveAgentIdFromFlag = (
  value: string,
): AgentPresetId | undefined => AGENT_ID_BY_FLAG.get(value)

export const installedFirst = (
  found: ReadonlySet<AgentPresetId>,
): AgentPresetId[] => [
  ...ALL_AGENT_IDS.filter((id) => found.has(id)),
  ...ALL_AGENT_IDS.filter((id) => !found.has(id)),
]

export const isAgentPresetId = (value: string): value is AgentPresetId =>
  Object.hasOwn(AGENT_PRESETS, value)

export type AgentChoice =
  | { kind: "preset"; id: AgentPresetId }
  | { kind: "custom"; launch: AgentLaunch }

const executablePaths = (path: string) =>
  isWindows && !/\.(exe|cmd|bat)$/i.test(path)
    ? [path + ".exe", path + ".cmd", path + ".bat"]
    : [path]

const executable = (path: string): boolean => {
  if (!isAbsolute(path)) return false
  try {
    accessSync(path, isWindows ? constants.F_OK : constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// Group a quoted word or a quoted value after `=`. Other words, including
// Windows paths with backslashes, pass through literally.
const commandWords = (line: string) =>
  Array.from(
    line.matchAll(/([^\s=]+=)?(?:"([^"]*)"|'([^']*)')(?=\s|$)|(\S+)/g),
    ([, prefix = "", double, single, bare]) =>
      bare ?? prefix + (double ?? single),
  )

export const customAgentLaunch = (
  commandLine: string,
  label: string,
  workspace = process.cwd(),
): AgentLaunch => {
  const line = commandLine.trim()
  // The shell already removed the outer quotes around --agent-command.
  // Prefer an existing explicit path before splitting it into words.
  const wholePath =
    /[\\/]/.test(line) &&
    /\s/.test(line) &&
    executablePaths(resolveUserPath(line, workspace)).some(executable)
  const [command = "", ...args] = wholePath ? [line] : commandWords(line)
  // The console keeps model and effort per agent id, and the session store
  // keys on it, so each command gets its own. The hash keeps the command's
  // arguments out of both.
  const hash = createHash("sha256")
    .update(JSON.stringify([command, ...args]))
    .digest("hex")
  return { id: `custom-${hash.slice(0, 16)}`, label, command, args, env: {} }
}

const cliOverride = ({ adapterEnv }: AgentPreset, env: NodeJS.ProcessEnv) => {
  // Pi's adapter setting locates the SDK package, not the CLI.
  if (!adapterEnv || adapterEnv === "PI_ACP_PI_PACKAGE_DIR") return
  const path = env[adapterEnv]
  return path ? { name: adapterEnv, path } : undefined
}

// The folder Pi itself uses. Its adapter does not expand a ~ and runs in the
// workspace, so connect passes it this resolved folder.
export const piAgentDir = (env = process.env, home = homedir()): string =>
  resolveUserPath(
    env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
    undefined,
    home,
  )

// The Claude adapter spawns its CLI without a shell, which Windows refuses for
// npm's claude.cmd. Only the claude.exe that the shim runs can be used.
const CLAUDE_WINDOWS_CLIS = [
  "claude.exe",
  join("node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
]

// Both the picker and connect must resolve the same runnable file. A settings
// folder outlives an uninstall and a freshly installed CLI may have none.
// Relative PATH folders are skipped unless `cwd` says where they start.
export const findAgentCli = (
  id: AgentPresetId,
  home = homedir(),
  env = process.env,
  cwd?: string,
): string | undefined => {
  const preset = AGENT_PRESETS[id]
  const override = cliOverride(preset, env)
  if (override) return executable(override.path) ? override.path : undefined
  const names =
    isWindows && id === "claude" ? CLAUDE_WINDOWS_CLIS : [preset.cli]
  const dirs = pathFolders(env.PATH, cwd)
  dirs.push(join(home, ".local", "bin"))
  if (id === "opencode") dirs.push(join(home, ".opencode", "bin"))
  if (id === "pi") dirs.push(join(piAgentDir(env, home), "bin"))
  if (isWindows && env.APPDATA) dirs.push(join(env.APPDATA, "npm"))
  const paths = dirs.flatMap((dir) =>
    names.flatMap((name) => executablePaths(join(dir, name))),
  )
  if (id === "cursor")
    paths.push(join(home, ".local", "bin", isWindows ? "agent.exe" : "agent"))
  return paths.find(executable)
}

// Pi's standalone installer uses a launcher outside the SDK package.
const piPackageFor = (cli: string): string => {
  if (process.env.PI_ACP_PI_PACKAGE_DIR)
    return process.env.PI_ACP_PI_PACKAGE_DIR
  const bin = dirname(realpathSync(cli))
  const installs = join(bin, "..", "install")
  try {
    const version = readFileSync(
      join(installs, "current-version"),
      "utf8",
    ).trim()
    if (/^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/.test(version)) {
      const pkg = join(
        installs,
        "releases",
        version,
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
      )
      if (existsSync(join(pkg, "package.json"))) return pkg
    }
  } catch {
    /* npm installs are resolved by the adapter from the CLI path */
  }
  const npmPackage = join(
    bin,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  )
  return existsSync(join(npmPackage, "package.json")) ? npmPackage : cli
}

// What resolving a preset tells the user, like that it installs the agent.
export type ResolveContext = {
  log: Log
  notify: (line: string) => void
  workspace?: string
}

const CHECK_TIMEOUT_MS = 15_000

// A check that cannot run does not block the agent: it is logged, and the
// agent's own start reports a real problem.
const runCliCheck = async (command: string, check: CliCheck, log: Log) => {
  const shell = needsWindowsShell(command)
  let problem: string | null
  try {
    const { stdout, stderr } = await promisify(execFile)(
      spawnCommandOf({ command, shell }),
      spawnArgsOf({ args: check.args, shell }),
      { timeout: CHECK_TIMEOUT_MS, shell, windowsHide: true },
    )
    problem = check.problemIn(`${stdout}${stderr}`)
  } catch (err) {
    log(
      "WARN",
      `could not check ${command}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }
  if (problem) throw new AgentNotRunnable(problem)
}

const adapterEntry = async (
  id: AgentPresetId,
  { log, notify }: ResolveContext,
): Promise<string> => {
  const install = agentInstallOf(id)
  const label = AGENT_PRESETS[id].label
  if (!isAgentInstalled(id, install)) {
    notify(
      `Installing the ${label} ACP adapter (${install.package}@${install.version}).`,
    )
  }
  const root = await ensureAgentInstalled(id, install, log)
  const entry = await packageBinPath(root, install.package)
  if (entry) return entry
  notify(
    `Reinstalling the ${label} ACP adapter because its executable is missing.`,
  )
  await ensureAgentInstalled(id, install, log, { replace: true })
  const repaired = await packageBinPath(root, install.package)
  if (!repaired)
    throw new Error(
      `The ${label} ACP adapter is missing its executable after installation.`,
    )
  return repaired
}

export const resolveAgentLaunch = async (
  choice: AgentChoice,
  context: ResolveContext,
): Promise<AgentLaunch> => {
  if (choice.kind === "custom") {
    const { command } = choice.launch
    const path = /[\\/]/.test(command)
      ? resolveUserPath(command, context.workspace)
      : undefined
    const paths = path
      ? [path]
      : pathFolders(process.env.PATH).map((dir) => join(dir, command))
    const found = paths.flatMap(executablePaths).find(executable)
    const where = path && path !== command ? ` at ${path}` : ""
    if (!found)
      throw new AgentNotRunnable(
        `Could not find the custom agent command '${command}'${where}. Check the executable path and run connect again.`,
      )
    return {
      ...choice.launch,
      command: found,
      // A custom executable may share MCP registrations across sessions.
      // Never let a later conversation replace an earlier one's tool route.
      processPerConversation: true,
      ...(needsWindowsShell(found) && { shell: true }),
    }
  }
  const preset: AgentPreset = AGENT_PRESETS[choice.id]
  const cli = findAgentCli(choice.id)
  if (!cli) {
    const override = cliOverride(preset, process.env)
    if (override)
      throw new AgentNotRunnable(
        `${override.name} does not point to a runnable ${preset.label} CLI. Set it to the absolute path of the executable or unset it to use PATH, then run connect again.`,
      )
    const shim =
      isWindows &&
      choice.id === "claude" &&
      pathFolders(process.env.PATH)
        .map((dir) => join(dir, "claude.cmd"))
        .find(executable)
    if (shim)
      throw new AgentNotRunnable(
        `Found ${shim}, but connect needs the claude.exe of Claude Code. Set CLAUDE_CODE_EXECUTABLE to the absolute path of claude.exe, then run connect again. If you do not have a claude.exe, update Claude Code first.`,
      )
    throw new AgentNotRunnable(
      `Could not find ${preset.label} (${preset.cli}). Make sure its CLI is installed and available on PATH, then run connect again.`,
    )
  }
  if (preset.check) await runCliCheck(cli, preset.check, context.log)
  if (choice.id === "pi") {
    const [major, minor] = process.versions.node.split(".").map(Number)
    if (major < 22 || (major === 22 && minor < 19))
      throw new AgentNotRunnable(
        "The Pi ACP adapter requires Node.js 22.19 or later. Update Node.js, then run connect again.",
      )
  }
  const adapter = preset.adapterEnv
  const command = adapter ? process.execPath : cli
  const args = adapter ? [await adapterEntry(choice.id, context)] : preset.args
  const env: Record<string, string> = {}
  if (adapter) env[adapter] = choice.id === "pi" ? piPackageFor(cli) : cli
  if (choice.id === "pi") {
    env.PI_ACP_QUIET_STARTUP = "1"
    env.PI_CODING_AGENT_DIR = piAgentDir()
  }
  const authMethodId =
    choice.id === "antigravity" && process.env.GEMINI_API_KEY
      ? "gemini-api-key"
      : preset.authMethodId
  context.log("INFO", `using installed ${preset.label}: ${cli}`)
  return {
    id: choice.id,
    label: preset.label,
    command,
    args,
    env,
    ...(authMethodId && { authMethodId }),
    ...(preset.processPerConversation && { processPerConversation: true }),
    ...(needsWindowsShell(command) && { shell: true }),
  }
}
