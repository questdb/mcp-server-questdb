import { bridgePackageForVersion } from "./bridgePackage.js"
import {
  bundleDownloadUrl,
  bundleInstallPath,
  commandArg,
  commandShell,
  commandShellLabel,
  DISTRIBUTION_CHANNEL,
  type DistributionChannel,
} from "./distribution.js"
import { requireBridgeVersion } from "./protocolVersion.js"
import {
  SKILL_INSTALL_COMMAND,
  SKILL_MANUAL_INSTALL_URL,
} from "./skillVersion.js"
import type {
  MCPPermissions,
  ToolResultPayload,
  AnnotatedToolSchema,
} from "./types.js"

export const CONNECT_TOOL: AnnotatedToolSchema = {
  name: "get_pairing_credentials",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
  description:
    "Get the credentials the user needs to pair their browser with this " +
    "MCP server — calling this tool does NOT itself pair anything. It " +
    "returns a deep_link, ws_url, token, AND a pre-rendered `userMessage` " +
    "with the exact text to show the user. " +
    "REQUIRED FLOW — do all three in the defined: " +
    "(1) call this tool with the user's Web Console URL if they provided one, " +
    "otherwise omit console_origin. If console_origin_required is returned, ask the user " +
    "for their Web Console URL and wait for their answer before continuing. On success, " +
    "(2) write a message to the user containing the `userMessage` text " +
    "(or your own equivalent showing deep_link + ws_url + token), " +
    "(3) call `wait_for_pairing`. " +
    "DO NOT skip step (2). Calling `wait_for_pairing` without first " +
    "showing the credentials guarantees a timeout — the user has no " +
    "credentials to enter, so they cannot pair. " +
    "By default this also auto-opens the deep link in the user's default browser; " +
    "pass auto_open_browser:false to suppress that and just return the " +
    "credentials. " +
    "Returns paired:true if already paired.",
  inputSchema: {
    type: "object",
    properties: {
      console_origin: {
        type: "string",
        description:
          "HTTP(S) URL of the QuestDB Web Console supplied by the user. " +
          "Omit to use CONSOLE_ORIGIN or the origin already selected for this MCP server. Never guess a URL.",
      },
      auto_open_browser: {
        type: "boolean",
        description:
          "Whether to automatically open the pairing deep link in the " +
          "user's browser. Defaults to true. Pass false to suppress the " +
          "auto-open (e.g. headless / CI / background contexts, or when you " +
          "don't want to steal the user's focus) and just return the " +
          "credentials for them to open manually.",
      },
    },
    additionalProperties: false,
  },
}

export const WAIT_TOOL: AnnotatedToolSchema = {
  name: "wait_for_pairing",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
  description:
    "Poll for completion of pairing started by `get_pairing_credentials`. " +
    "PREREQUISITE: you have already written a message to the user " +
    "containing the deep_link + ws_url + token from " +
    "`get_pairing_credentials`'s last response. If you have NOT yet shown " +
    "those credentials, do that first — calling this tool without " +
    "showing credentials only burns 50 s of polling while the user " +
    "sees nothing actionable. " +
    "Blocks for `timeout_ms` (default 50 s, max 50 s — sized to fit " +
    "under typical MCP client tool-call timeouts). " +
    "Returns `{paired:true, consoleOrigin, permissions:{grantSchemaAccess,read,write}}` " +
    "on success, or `{paired:false, reason:'timeout', retryCount, " +
    "maxRetriesHint:10}` on timeout — call again to keep waiting (up " +
    "to ~10 retries / ~8 min) until the user pairs. " +
    "If the MCP server version doesn't match what the web console expects, " +
    "the success payload includes a `warning`, a pre-rendered `userMessage`, " +
    "and `assistantNextActions`; you MUST show the `userMessage` to the user " +
    "verbatim AND suggest the exact upgrade instruction it " +
    "contains (offer to run it for them) before proceeding. " +
    "If pairing is refused outright for an incompatible MCP server, the result " +
    "is `{paired:false, reason:'incompatible_bridge', userMessage, " +
    "assistantNextActions}` — show the `userMessage` verbatim and STOP " +
    "polling; pairing cannot succeed until the user reinstalls the MCP server " +
    "version named in the message. " +
    "`permissions` describes the user-granted MCP scopes: " +
    "`grantSchemaAccess=true` allows schema introspection (tables/columns); " +
    "`read=true` allows DQL (SELECT/SHOW); `write=true` additionally allows " +
    "DDL/DML (CREATE/INSERT/UPDATE/DELETE/DROP/…). " +
    "Operations outside the granted scope return PERMISSION_DENIED " +
    "with a message naming the missing scope — adjust your plan " +
    "accordingly rather than retrying.",
  inputSchema: {
    type: "object",
    properties: {
      timeout_ms: {
        type: "integer",
        minimum: 1000,
        maximum: 50000,
        description:
          "Override the default 50,000 ms poll length. Useful for tests.",
      },
    },
    additionalProperties: false,
  },
}

const PAIRING_TOOL_NAMES = [
  "get_pairing_credentials",
  "wait_for_pairing",
] as const
type PairingToolName = (typeof PAIRING_TOOL_NAMES)[number]

export const isPairingToolName = (name: string): name is PairingToolName =>
  (PAIRING_TOOL_NAMES as readonly string[]).includes(name)

export type VersionMismatch = {
  bridgeVersion: string
  expectedBridgeVersion: string
}

export type PairingSnapshot =
  | { paired: false; incompatible?: VersionMismatch }
  | {
      paired: true
      sessionId: string
      consoleOrigin: string
      permissions: MCPPermissions
      versionMismatch: VersionMismatch | null
    }

export type WaitForPairResult =
  | {
      paired: true
      sessionId: string
      consoleOrigin: string
      permissions: MCPPermissions
      versionMismatch: VersionMismatch | null
    }
  | { paired: false; reason: "timeout" | "rate_limited" }
  | { paired: false; reason: "incompatible"; incompatible: VersionMismatch }

export type PairingToolsContext = {
  beginPairingAttempt: (
    origin?: unknown,
  ) => { reason: string; userMessage: string } | void
  buildDeepLink: () => string
  getCredentials: () => { wsUrl: string; token: string }
  getPairingState: () => PairingSnapshot
  waitForPair: (timeoutMs: number) => Promise<WaitForPairResult>
  openBrowser?: (url: string) => Promise<boolean>
  ensureListening: () => Promise<void>
  // Latest published QuestDB agent skill version, or null when unknown.
  getLatestSkillVersion?: () => string | null
}

const DEFAULT_PAIRING_POLL_TIMEOUT_MS = 50_000
const MAX_PAIRING_POLL_TIMEOUT_MS = 50_000
const MIN_PAIRING_POLL_TIMEOUT_MS = 1_000
const RECOMMENDED_MAX_RETRIES = 10

type UpgradeCommand = {
  command: string
  args: string[]
  shell: "posix" | "powershell"
  rendered: string
  downloadUrl?: string
  installPath?: string
}

const buildUpgradeCommand = (
  version: string,
  channel: DistributionChannel,
): UpgradeCommand => {
  const target = requireBridgeVersion(version)
  const shell = commandShell()
  if (channel !== "standalone") {
    const spec = `${bridgePackageForVersion(target)}@${target}`
    return {
      command: "npx",
      args: [spec, "upgrade"],
      shell,
      rendered: `npx ${spec} upgrade`,
    }
  }
  const installPath = bundleInstallPath(target, channel)
  return {
    command: "node",
    args: [installPath, "upgrade"],
    shell,
    rendered: `node ${commandArg(installPath, shell)} upgrade`,
    downloadUrl: bundleDownloadUrl(target),
    installPath,
  }
}

// The exact version-switch instruction for a target version, rendered per
// distribution channel. The target bundle is saved beside the current durable
// install.
const upgradeInstruction = (
  version: string,
  channel: DistributionChannel = DISTRIBUTION_CHANNEL,
): string => {
  const upgrade = buildUpgradeCommand(version, channel)
  if (channel !== "standalone") return `run \`${upgrade.rendered}\``
  return (
    `download ${upgrade.downloadUrl} to ${upgrade.installPath} and in ` +
    `${commandShellLabel(upgrade.shell)} run \`${upgrade.rendered}\``
  )
}

// Pre-rendered text the assistant SHOULD show the user verbatim — same forcing
// pattern as get_pairing_credentials' `userMessage`. `expectedBridgeVersion` is
// the exact version the console was verified against, so it doubles as the
// pin to install.
const buildVersionUserMessage = (
  m: VersionMismatch,
  channel: DistributionChannel,
): string => {
  const pkg = bridgePackageForVersion(m.expectedBridgeVersion)
  const instruction = upgradeInstruction(m.expectedBridgeVersion, channel)
  return (
    `Web Console expects ${pkg} v${m.expectedBridgeVersion} but ` +
    `you're running v${m.bridgeVersion}. ` +
    `${instruction.charAt(0).toUpperCase()}${instruction.slice(1)}, then restart ` +
    `this coding agent (the running MCP server keeps the old version until restart).`
  )
}

const buildVersionWarning = (
  m: VersionMismatch,
  channel: DistributionChannel,
  paired = true,
): string =>
  `version_mismatch (MCP server v${m.bridgeVersion} vs console-expected ` +
  `v${m.expectedBridgeVersion}): show the \`userMessage\` to the user verbatim ` +
  `and offer to run the ${channel === "standalone" ? "standalone download-and-upgrade steps" : "version-switch command"} for them. ` +
  (paired
    ? `Newer features need the matching MCP server; existing tools keep working meanwhile.`
    : `Pairing was refused; no console tools are available until the versions match.`)

// Ordered imperatives so weaker models can't skim past the prose `warning`:
// they MUST tell the user and MUST surface the `upgrade` command as a suggestion.
const buildVersionMismatchActions = (
  m: VersionMismatch,
  channel: DistributionChannel,
): string[] => [
  "You MUST show the `userMessage` text to the user verbatim — they need to know the MCP server is out of date.",
  `You MUST suggest the version switch: ${upgradeInstruction(m.expectedBridgeVersion, channel)} — offer to carry it out for them; it re-pins your coding-agent config to the matching MCP server version.`,
  "After it succeeds, tell the user to restart this coding agent so the upgraded MCP server launches (the running process stays on the old version until restart).",
]

// ChatGPT manages its packaged bridge. Standalone CLI upgrade commands
// update coding-agent configs and cannot switch the plugin's bridge.
type PairingChannel = DistributionChannel | "chatgpt"

const versionMismatchDetails = (
  m: VersionMismatch,
  channel: PairingChannel,
  paired: boolean,
): Record<string, unknown> => {
  if (channel === "chatgpt") {
    const userMessage =
      `The QuestDB Web Console expects MCP server v${m.expectedBridgeVersion}. ` +
      `Your ChatGPT plugin includes v${m.bridgeVersion}. Check for a compatible ` +
      `QuestDB plugin or Web Console update.`
    return { warning: "version_mismatch", userMessage }
  }
  const assistantNextActions = paired
    ? buildVersionMismatchActions(m, channel)
    : [
        "Show the `userMessage` text to the user verbatim.",
        `Suggest the version switch: ${upgradeInstruction(m.expectedBridgeVersion, channel)} — offer to carry it out for them; it re-pins your coding-agent config to the matching MCP server version.`,
        "After it succeeds, have them restart this coding agent so the new MCP server launches.",
        "Stop calling wait_for_pairing — pairing cannot succeed until the MCP server version is updated.",
      ]
  return {
    warning: buildVersionWarning(m, channel, paired),
    userMessage: buildVersionUserMessage(m, channel),
    upgradeCommand: buildUpgradeCommand(m.expectedBridgeVersion, channel),
    assistantNextActions,
  }
}

const buildIncompatiblePayload = (
  inc: VersionMismatch,
  channel: PairingChannel,
): ToolResultPayload => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        paired: false,
        reason: "incompatible_bridge",
        ...versionMismatchDetails(inc, channel, false),
      }),
    },
  ],
  isError: true,
})

const buildBindFailurePayload = (err: unknown): ToolResultPayload => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        paired: false,
        reason: "bridge_bind_failed",
        error: err instanceof Error ? err.message : String(err),
        userMessage:
          "The QuestDB MCP server could not open its local connection — its " +
          "WebSocket port could not be bound. If you set MCP_BRIDGE_PORT, make " +
          "sure that port is free (or unset it to auto-allocate a port), then " +
          "try pairing again.",
        assistantNextActions: [
          "Show the `userMessage` text to the user.",
          "If MCP_BRIDGE_PORT is pinned, suggest freeing that port or unsetting it, then call get_pairing_credentials again to retry.",
        ],
      }),
    },
  ],
  isError: true,
})

// Lets the agent tell the user once when their QuestDB agent skill is missing
// or older than the published one. Hosts such as Claude Code drop the
// frontmatter when they load a skill, so the agent has to read the file.
const skillDetails = (
  latest: string | null | undefined,
  channel: PairingChannel,
): Record<string, unknown> => {
  if (!latest) return {}
  // A standalone user cannot run npx.
  const [install, remedy] =
    channel === "standalone"
      ? [
          { installUrl: SKILL_MANUAL_INSTALL_URL },
          `copying the skill as described at ${SKILL_MANUAL_INSTALL_URL}`,
        ]
      : [
          { installCommand: SKILL_INSTALL_COMMAND },
          `\`${SKILL_INSTALL_COMMAND}\``,
        ]
  return {
    questdbSkill: {
      latestVersion: latest,
      ...install,
      assistantNote:
        "Check which `questdb` skill the user has before saying anything. " +
        "If one is loaded or listed as available, open its SKILL.md file (for example " +
        ".claude/skills/questdb/SKILL.md or .agents/skills/questdb/SKILL.md, in the project or the home directory) " +
        "and read its first 50 lines to find metadata.version in the frontmatter; shorter reads can miss it. " +
        "Many hosts hide the frontmatter, so a version you cannot see in your context is not a missing version. " +
        "Only if no `questdb` skill is available, or the file has no version or one older than latestVersion, " +
        `tell the user once, in one sentence, that ${remedy} installs or updates it. ` +
        "If you cannot read the file, say nothing. Do not repeat it this session.",
    },
  }
}

type Counters = { waitRetries: number }

export const createPairingToolHandlers = (
  ctx: PairingToolsContext,
  counters: Counters = { waitRetries: 0 },
  channel: PairingChannel = DISTRIBUTION_CHANNEL,
) => {
  const handleConnectWebConsole = async (
    args?: Record<string, unknown>,
  ): Promise<ToolResultPayload> => {
    const issue = ctx.beginPairingAttempt(args?.console_origin)
    if (issue) {
      return {
        content: [{ type: "text", text: JSON.stringify(issue) }],
        isError: true,
      }
    }
    const state = ctx.getPairingState()
    if (state.paired) {
      const payload: Record<string, unknown> = {
        paired: true,
        consoleOrigin: state.consoleOrigin,
        permissions: state.permissions,
        message:
          "Already paired with the QuestDB Web Console; notebook tools are available.",
        ...skillDetails(ctx.getLatestSkillVersion?.(), channel),
      }
      if (state.versionMismatch) {
        Object.assign(
          payload,
          versionMismatchDetails(state.versionMismatch, channel, true),
        )
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      }
    }
    if (state.incompatible) {
      return buildIncompatiblePayload(state.incompatible, channel)
    }
    try {
      await ctx.ensureListening()
    } catch (err) {
      return buildBindFailurePayload(err)
    }
    const url = ctx.buildDeepLink()
    const { wsUrl, token } = ctx.getCredentials()
    const autoOpen = args?.auto_open_browser !== false
    const opened =
      autoOpen && ctx.openBrowser ? await ctx.openBrowser(url) : false
    const browserOpened = opened
      ? "Browser automatically opened with the pairing deep link — the user may already see the pairing dialog."
      : autoOpen
        ? "Browser could not be opened automatically. The user needs to click the deep link or enter the credentials manually — show them the userMessage."
        : "Automatic browser open was skipped (auto_open_browser:false). Show the user the userMessage so they can open the deep link or pair manually."
    const userMessage =
      (opened
        ? `A browser tab pointing at the QuestDB Web Console should have just ` +
          `opened — follow the pairing instructions there.\n\n` +
          `If no tab opened, pair manually:\n\n`
        : `To pair with the QuestDB Web Console:\n\n`) +
      `  Option 1 — click this link and follow the instructions: ${url}\n\n` +
      `  Option 2 — open the QuestDB Web Console, click the MCP connection status at\n` +
      `  the bottom of the screen, and enter these values manually:\n` +
      `    WebSocket URL: ${wsUrl}\n` +
      `    Token:         ${token}\n`
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            paired: false,
            deepLink: url,
            wsUrl,
            token,
            browserOpened,
            nextStep: "wait_for_pairing",
            // Pre-rendered text the assistant SHOULD show the user. Smaller
            // models often skim past prose instructions about "show these
            // to the user" — having the rendered message inline makes the
            // next step trivially copy-pasteable.
            userMessage,
            // Explicit ordered steps in case the model still skips ahead.
            // Phrased as imperatives because that's what weaker models
            // follow most reliably.
            assistantNextActions: [
              "Write a message to the user containing the `userMessage` text above (or your own equivalent — the user must see deepLink AND wsUrl+token).",
              "Then, in the SAME turn, call wait_for_pairing.",
              "Do NOT skip step 1. Calling wait_for_pairing before showing the user the credentials only burns 50s — the user cannot pair without seeing them.",
            ],
          }),
        },
      ],
    }
  }

  const clampTimeout = (raw: unknown): number => {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return Math.min(
        MAX_PAIRING_POLL_TIMEOUT_MS,
        Math.max(MIN_PAIRING_POLL_TIMEOUT_MS, Math.floor(raw)),
      )
    }
    return DEFAULT_PAIRING_POLL_TIMEOUT_MS
  }

  const handleWaitForPairing = async (
    args: { timeout_ms?: number } | undefined,
  ): Promise<ToolResultPayload> => {
    const initial = ctx.getPairingState()
    if (!initial.paired && initial.incompatible) {
      counters.waitRetries = 0
      return buildIncompatiblePayload(initial.incompatible, channel)
    }
    if (initial.paired) {
      counters.waitRetries = 0
      const payload: Record<string, unknown> = {
        paired: true,
        consoleOrigin: initial.consoleOrigin,
        permissions: initial.permissions,
        ...skillDetails(ctx.getLatestSkillVersion?.(), channel),
      }
      if (initial.versionMismatch) {
        Object.assign(
          payload,
          versionMismatchDetails(initial.versionMismatch, channel, true),
        )
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      }
    }

    const timeoutMs = clampTimeout(args?.timeout_ms)
    const result = await ctx.waitForPair(timeoutMs)
    if (result.paired) {
      counters.waitRetries = 0
      const payload: Record<string, unknown> = {
        paired: true,
        consoleOrigin: result.consoleOrigin,
        permissions: result.permissions,
        ...skillDetails(ctx.getLatestSkillVersion?.(), channel),
      }
      if (result.versionMismatch) {
        Object.assign(
          payload,
          versionMismatchDetails(result.versionMismatch, channel, true),
        )
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      }
    }
    if (result.reason === "incompatible") {
      counters.waitRetries = 0
      return buildIncompatiblePayload(result.incompatible, channel)
    }
    if (result.reason === "rate_limited") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              paired: false,
              reason: "rate_limited",
              message:
                "Too many concurrent wait_for_pairing calls; wait for the outstanding calls to resolve before issuing more.",
            }),
          },
        ],
        isError: true,
      }
    }
    counters.waitRetries += 1
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            paired: false,
            reason: "timeout",
            retryCount: counters.waitRetries,
            maxRetriesHint: RECOMMENDED_MAX_RETRIES,
            hint:
              "Call wait_for_pairing again to keep waiting. The user may " +
              "still be authenticating. " +
              "CHECK FIRST: did you write a message to the user containing " +
              "the deepLink + wsUrl + token from your last get_pairing_credentials " +
              "response? If not, do that NOW — the user cannot pair without " +
              "seeing those credentials, and continuing to poll will just " +
              "keep timing out. " +
              "Recommend giving up after ~10 retries (~8 minutes) and asking " +
              "the user to ping back when ready.",
          }),
        },
      ],
    }
  }

  return { handleConnectWebConsole, handleWaitForPairing, counters }
}
