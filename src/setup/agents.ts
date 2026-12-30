import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  grokHome,
  piAgentDir,
  type AgentPresetId,
} from "../agent/agentPresets.js"
import { BRIDGE_PACKAGE } from "../bridgePackage.js"
import {
  DISTRIBUTION_CHANNEL,
  launchSpec,
  type DistributionChannel,
} from "../distribution.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"

export type AgentId = AgentPresetId

// The variables `setup` asks about. LOG_PATH / LOG_LEVEL are deliberately
// omitted; users add them by hand to debug.
export const SETUP_VARIABLES = ["CONSOLE_ORIGIN", "MCP_BRIDGE_PORT"] as const

export type BridgeEnv = Partial<
  Record<(typeof SETUP_VARIABLES)[number], string>
>

export type AgentConfig = {
  id: AgentId
  displayName: string
  // The first release whose `setup` and `upgrade` know this agent.
  setupSince: string
  // "json": we edit the config file directly (comment-preserving).
  // "codex-cli": the agent's own CLI owns its config; we shell out to it.
  format: "json" | "codex-cli"
  configPaths: string[]
  configKey: string
  envKey: "env" | "environment"
  // `existing` is the entry that is there. Codex's is not passed: its own CLI
  // replaces it.
  buildEntry: (
    env: BridgeEnv,
    existing?: Record<string, unknown>,
  ) => Record<string, unknown>
  detectPaths: string[]
}

export const SERVER_NAME = "questdb"
// Pin the spawned bridge to the version that ran setup: a console expects a
// specific bridge version, so `npx @questdb/mcp-server-questdb@X setup` must
// write a config that launches @X (not whatever "latest" later resolves to).
// On the standalone channel the pin is the bundle file itself.
export const BRIDGE_PACKAGE_SPEC = `${BRIDGE_PACKAGE}@${MCP_BRIDGE_VERSION}`

const hasEnv = (env: BridgeEnv): boolean => Object.keys(env).length > 0

// Claude Code honors CLAUDE_CONFIG_DIR; otherwise the user-scope MCP servers
// live in ~/.claude.json (same file `claude mcp add --scope user` writes).
const claudeConfigDir = (): string =>
  process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
const claudeGlobalConfigPath = (): string =>
  process.env.CLAUDE_CONFIG_DIR
    ? join(claudeConfigDir(), ".claude.json")
    : join(homedir(), ".claude.json")

const codexHome = (): string =>
  process.env.CODEX_HOME || join(homedir(), ".codex")

export const grokConfigTomlAdvisory = (
  env = process.env,
  home = homedir(),
): string | null => {
  const tomlPath = join(grokHome(env, home), "config.toml")
  if (!existsSync(tomlPath)) return null
  return `Note: ${tomlPath} exists and was not edited. Grok Build reads [mcp_servers.questdb] from config.toml (and ~/.claude.json) before ~/.cursor/mcp.json.`
}

export const buildAgents = (
  channel: DistributionChannel = DISTRIBUTION_CHANNEL,
): Record<AgentId, AgentConfig> => {
  const copilotHome = process.env.COPILOT_HOME || join(homedir(), ".copilot")
  const agyConfig = join(homedir(), ".gemini", "config", "mcp_config.json")
  const spec = launchSpec(channel)
  const jsonStdioEntry = (env: BridgeEnv): Record<string, unknown> => ({
    command: spec.command,
    args: [...spec.args],
    ...(hasEnv(env) ? { env } : {}),
  })
  // Only how the server starts is ours. The other fields, like tool limits,
  // are the user's. `launchKeys` are the fields the agent documents for
  // choosing the transport or reaching a remote server, which can't stay next
  // to a command, and other agents' names for ours.
  const userFieldsOf = (
    existing: Record<string, unknown> = {},
    launchKeys: string[],
  ) =>
    Object.fromEntries(
      Object.entries(existing).filter(([key]) => !launchKeys.includes(key)),
    )
  const keepUserFields =
    (transportKeys: string[]): AgentConfig["buildEntry"] =>
    (env, existing) => ({
      ...userFieldsOf(existing, [...transportKeys, "environment"]),
      env: undefined,
      ...jsonStdioEntry(env),
    })
  const copilotEntry = keepUserFields([
    "url",
    "headers",
    "oauthClientId",
    "oauthScopes",
    "oauthPublicClient",
    "oauthGrantType",
  ])
  return {
    claude: {
      id: "claude",
      displayName: "Claude Code",
      setupSince: "0.2.0",
      format: "json",
      configPaths: [claudeGlobalConfigPath()],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: keepUserFields([
        "type",
        "url",
        "headers",
        "headersHelper",
        "oauth",
      ]),
      detectPaths: [claudeGlobalConfigPath(), claudeConfigDir()],
    },
    codex: {
      id: "codex",
      displayName: "Codex",
      setupSince: "0.2.0",
      // config.toml is written by `codex mcp add`, never by us; configPaths is
      // only the display path in reports. Honors CODEX_HOME like codex does.
      format: "codex-cli",
      configPaths: [join(codexHome(), "config.toml")],
      configKey: "mcp_servers",
      envKey: "env",
      buildEntry: jsonStdioEntry,
      detectPaths: [codexHome()],
    },
    cursor: {
      id: "cursor",
      displayName: "Grok Build",
      setupSince: "0.2.0",
      format: "json",
      configPaths: [join(homedir(), ".cursor", "mcp.json")],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: keepUserFields([
        "type",
        "url",
        "headers",
        "auth",
        "tls",
        "placement",
      ]),
      detectPaths: [grokHome(), join(homedir(), ".cursor")],
    },
    antigravity: {
      id: "antigravity",
      displayName: "Antigravity",
      setupSince: "0.7.0",
      format: "json",
      configPaths: [agyConfig],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: keepUserFields([
        "serverUrl",
        "url",
        "headers",
        "authProviderType",
        "oauth",
      ]),
      detectPaths: [join(homedir(), ".gemini", "antigravity-cli"), agyConfig],
    },
    opencode: {
      id: "opencode",
      displayName: "OpenCode",
      setupSince: "0.2.0",
      format: "json",
      // OpenCode accepts several config filenames; write to whichever exists.
      configPaths: [
        join(homedir(), ".config", "opencode", "opencode.json"),
        join(homedir(), ".config", "opencode", "opencode.jsonc"),
        join(homedir(), ".config", "opencode", ".opencode.json"),
        join(homedir(), ".config", "opencode", ".opencode.jsonc"),
      ],
      configKey: "mcp",
      envKey: "environment",
      buildEntry: (env, existing) => ({
        enabled: true,
        ...userFieldsOf(existing, ["url", "headers", "oauth", "args", "env"]),
        type: "local",
        command: [spec.command, ...spec.args],
        environment: hasEnv(env) ? env : undefined,
      }),
      detectPaths: [join(homedir(), ".config", "opencode")],
    },
    pi: {
      id: "pi",
      displayName: "Pi",
      setupSince: "0.7.0",
      format: "json",
      configPaths: [join(piAgentDir(), "mcp.json")],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: keepUserFields(["type", "url", "headers", "oauth", "auth"]),
      detectPaths: [piAgentDir()],
    },
    copilot: {
      id: "copilot",
      displayName: "GitHub Copilot",
      setupSince: "0.7.0",
      format: "json",
      configPaths: [join(copilotHome, "mcp-config.json")],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: (env, existing) => ({
        ...copilotEntry(env, { tools: ["*"], ...existing }),
        type: "local",
      }),
      detectPaths: [copilotHome],
    },
    gemini: {
      id: "gemini",
      displayName: "Gemini CLI",
      setupSince: "0.2.0",
      format: "json",
      configPaths: [join(homedir(), ".gemini", "settings.json")],
      configKey: "mcpServers",
      envKey: "env",
      buildEntry: keepUserFields([
        "type",
        "url",
        "httpUrl",
        "headers",
        "tcp",
        "oauth",
        "authProviderType",
        "targetAudience",
        "targetServiceAccount",
      ]),
      detectPaths: [join(homedir(), ".gemini", "settings.json")],
    },
  }
}
