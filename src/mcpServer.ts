import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"
import {
  CONNECT_TOOL,
  WAIT_TOOL,
  createPairingToolHandlers,
  isPairingToolName,
  type PairingToolsContext,
} from "./pairingTools.js"
import { BUNDLED_FUNCTIONAL_TOOLS } from "./bundledTools.js"
import { MCP_BRIDGE_VERSION } from "./protocolVersion.js"
import { openInBrowser } from "./openBrowser.js"
import type { BridgeSession } from "./bridgeSession.js"
import { createSkillCheck } from "./skillVersion.js"
import { toolResultSummary } from "./toolLog.js"
import { withProgress } from "./toolProgress.js"
import type { Log, ToolResultPayload } from "./types.js"
import {
  scopedToolContent,
  toolArgsLogContent,
  toolResultLogContent,
} from "./toolResults.js"

const SERVER_NAME = "mcp-server-questdb"
const SERVER_VERSION = MCP_BRIDGE_VERSION

const SERVER_INSTRUCTIONS = [
  "QuestDB Web Console MCP — author interactive SQL notebooks and dashboards in the user's running QuestDB Web Console.",
  "",
  "Use this MCP whenever the user asks to:",
  "  - draw a chart, build a dashboard, or visualize a query (line, area, bar, stacked bar, scatter, pie, candlestick)",
  "  - create / edit / arrange notebook cells against their QuestDB instance",
  "  - inspect tables / schemas, validate SQL, look up QuestDB function docs",
  "  - run SQL and inspect results in a live UI the user can interact with",
  "",
  "════════════════════ PAIRING FLOW — READ FIRST ════════════════════",
  "",
  "Before ANY functional tool works, the user must pair their browser",
  "to this MCP server. Once the Web Console URL is known, complete the",
  "three steps below in order in the same turn.",
  "",
  "  STEP 1 — Call `get_pairing_credentials`.",
  "    Pass console_origin only when the user supplied their QuestDB Web Console URL.",
  "    Otherwise omit it so the MCP server can use its configured origin. Never guess.",
  "    On console_origin_required, ask the user for their Web Console",
  "    URL and wait for their reply before retrying. Surface any other origin error before continuing.",
  "    On receipt of credentials, the response includes: deepLink, wsUrl, token, userMessage,",
  "    assistantNextActions.",
  "",
  "  STEP 2 — Write a message to the user (MANDATORY — DO NOT SKIP).",
  "    Copy the `userMessage` field from STEP 1's response verbatim",
  "    into your message to the user. It already contains BOTH the",
  "    one-click link AND the manual address + key in a",
  "    ready-to-paste format.",
  "    If you skip STEP 2: the user sees nothing actionable, has no",
  "    credentials to enter, and STEP 3 will just time out forever.",
  '    No exceptions. No "I\'ll wait for status first." Show the',
  "    message, THEN call STEP 3.",
  "",
  "  STEP 3 — Call `wait_for_pairing` in the defined order.",
  "    Do not end your turn between STEP 2 and STEP 3. Do not say",
  '    "I\'ll poll later" and stop — actually call the tool now.',
  "    It blocks up to 50 s. On {paired:false, reason:'timeout'},",
  "    call wait_for_pairing again (up to ~10 retries / ~8 min).",
  "    On {paired:true}, retry whatever functional tool you were",
  "    originally trying to use.",
  "",
  "Common mistakes (DO NOT do these):",
  "  ✗ Calling wait_for_pairing immediately after get_pairing_credentials",
  "    without writing a message to the user. The user never sees the",
  "    credentials and cannot pair. wait_for_pairing will time out and",
  "    you will be stuck in a retry loop.",
  "  ✗ Ending your turn after get_pairing_credentials. The user is left",
  "    hanging with credentials they may not even see because you",
  "    haven't displayed them.",
  '  ✗ Telling the user "QuestDB has no chart tool" or similar — the',
  "    chart tools are in the catalog; they just need pairing first.",
  "  ✗ Skipping the `userMessage` and improvising your own that omits",
  "    either the link OR the address + key. Always show BOTH so",
  "    the user can pick whichever works for them.",
  "",
  "How to talk about it: the user knows this as connecting their",
  'coding agent (you) to the QuestDB Web Console. Say "connect",',
  'not "pair", and never mention MCP, the MCP server, WebSocket or',
  "tokens to them, except to quote the console's own labels. The",
  'console shows "Connect agent" at the bottom of the screen, and',
  'your name (or "Agent") there once you are connected; older',
  'consoles show "MCP not connected" and "MCP connected" there,',
  'and name the address and key fields "WebSocket URL" and "Token".',
  "",
  "═══════════════════════════════════════════════════════════════════",
  "",
  "═══════════════════════ PERMISSIONS — READ FIRST ═══════════════════",
  "",
  "The user grants three independent scopes, reported as",
  "permissions:{grantSchemaAccess,read,write} in the pairing result.",
  "They gate access to the QuestDB INSTANCE and its DATA only — never",
  "the web console itself:",
  "",
  "  • grantSchemaAccess — schema introspection. false ⇒ get_tables,",
  "    get_table_schema, get_table_details return PERMISSION_DENIED.",
  "  • read — whether YOU receive data rows. false ⇒ run_query on a",
  "    SELECT/SHOW returns no data to you. It does NOT stop you from",
  "    authoring DQL cells and running or drawing them: run_cell,",
  "    add_cell(run:true), draw-mode cells, and apply_notebook_state",
  "    execute DQL in the user's browser and the USER sees the",
  "    results — you just never see the rows. Running or drawing a",
  "    DQL cell never needs read.",
  "  • write — DDL/DML execution (CREATE/INSERT/UPDATE/DELETE/DROP/…).",
  "    false ⇒ such statements are rejected by run_query and never run",
  "    by run_cell; a cell containing a write cannot be executed. DQL",
  "    is unaffected.",
  "",
  "ALWAYS AVAILABLE regardless of scope: every notebook authoring and",
  "editing tool (create_notebook, add_cell, update_cell,",
  "apply_notebook_state, set_cell_*, move_cell_*, delete_cell, …). You",
  "can always BUILD and REARRANGE notebooks; permissions only gate",
  "touching the live database and its data.",
  "",
  "Operations outside the granted scope return PERMISSION_DENIED naming",
  "the missing scope — adjust your plan and tell the user how to grant",
  "it (QuestDB Web Console: click the agent status at the bottom of the",
  "screen, then Permissions). Do NOT retry blindly.",
  "",
  "═══════════════════════════════════════════════════════════════════",
  "",
  "Tool surface: the two pairing tools (get_pairing_credentials,",
  "wait_for_pairing) plus a catalog of functional tools, all visible from",
  "`tools/list` from the very first request. Functional tools require a",
  "paired Web Console; calling them while unpaired returns a",
  "`BRIDGE_NOT_PAIRED` error pointing back at the pairing flow above.",
  "",
  "Verifying current state before answering:",
  "  The user can change notebook state at any time (switching tabs,",
  "  editing cells, dragging layout). Before answering questions about",
  '  "current cell", "this notebook", "the active chart", or anything',
  "  that depends on what the user is looking at right now, ALWAYS",
  "  call `get_workspace_state` first. Do not rely on prior tool",
  "  results — the user may have changed things since. Use",
  "  `get_recent_user_actions` when the user asks about recent edits.",
].join("\n")

type PairingHandlers = {
  handleConnectWebConsole: (
    args?: Record<string, unknown>,
  ) => Promise<ToolResultPayload>
  handleWaitForPairing: (
    args: { timeout_ms?: number } | undefined,
  ) => Promise<ToolResultPayload>
}

type DispatchContext = {
  session: Pick<BridgeSession, "callBrowserTool">
  pairing: PairingHandlers
  log?: Log
  debugEnabled?: boolean
  omitErrorReason?: boolean
}

const isChatGptPlugin = (): boolean =>
  process.env.QUESTDB_CHATGPT_PLUGIN === "1"

export const dispatchToolCall = async (
  ctx: DispatchContext,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolResultPayload> => {
  const { session, pairing, log } = ctx
  const omitReason = ctx.omitErrorReason ?? isChatGptPlugin()
  log?.("INFO", `tool_call: ${name}`)
  if (ctx.debugEnabled) {
    log?.("DEBUG", `  args: ${toolArgsLogContent(name, args)}`)
  }
  const startedAt = Date.now()

  try {
    let result: ToolResultPayload
    if (isPairingToolName(name)) {
      result =
        name === "get_pairing_credentials"
          ? await pairing.handleConnectWebConsole(args)
          : await pairing.handleWaitForPairing(args)
    } else {
      const browserResult = await session.callBrowserTool(name, args, signal)
      result = {
        ...browserResult,
        content: scopedToolContent(name, browserResult.content),
      }
    }
    const isError = result.isError === true
    // A failed call is the client's to handle, like a query with a typo:
    // WARN with the reason (unless operational logs omit error payloads).
    // ERROR is for the bridge's own failures.
    log?.(
      isError ? "WARN" : "INFO",
      toolResultSummary(name, result, Date.now() - startedAt, { omitReason }),
    )
    if (ctx.debugEnabled) {
      const content = toolResultLogContent(name, result.content)
      if (content !== null) log?.("DEBUG", `  content: ${content}`)
    }
    return { content: result.content, isError }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    log?.("ERROR", `tool_result: ${name} internal_error ${errMsg}`)
    if (ctx.debugEnabled && err instanceof Error && err.stack) {
      log?.("DEBUG", `  stack: ${err.stack}`)
    }
    return {
      content: [
        {
          type: "text",
          text:
            "INTERNAL_ERROR: the MCP server failed to forward this call. " +
            "Retry; if the failure persists, refresh the browser tab.",
        },
      ],
      isError: true,
    }
  }
}

type StartMcpServerArgs = {
  session: BridgeSession
  log?: Log
  ensureListening: () => Promise<void>
  debugEnabled?: boolean
  transport?: Transport
}

export const startMcpServer = async ({
  session,
  log,
  ensureListening,
  debugEnabled,
  transport,
}: StartMcpServerArgs) => {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false },
        prompts: { listChanged: false },
      },
      instructions: SERVER_INSTRUCTIONS,
    },
  )

  // The console shows the coding agent's name, e.g. "Claude Code connected".
  server.oninitialized = () => {
    session.setMcpClient(server.getClientVersion()?.name)
  }

  const pairingCtx: PairingToolsContext = {
    beginPairingAttempt: (origin) => session.beginPairingAttempt(origin),
    ensureListening,
    buildDeepLink: () => session.buildDeepLink(),
    getCredentials: () => session.getCredentials(),
    openBrowser: (url) => openInBrowser(url, log),
    skillCheck: createSkillCheck(log),
    getPairingState: () => session.getPairingSnapshot(),
    waitForPair: (timeoutMs) => {
      return session.waitForPair(timeoutMs).then((snap) => {
        if (snap.paired) {
          return {
            paired: true,
            sessionId: snap.sessionId,
            consoleOrigin: snap.consoleOrigin,
            permissions: snap.permissions,
            versionMismatch: snap.versionMismatch,
          }
        }
        if ("rateLimited" in snap && snap.rateLimited) {
          return { paired: false, reason: "rate_limited" as const }
        }
        if ("incompatible" in snap && snap.incompatible) {
          return {
            paired: false,
            reason: "incompatible" as const,
            incompatible: snap.incompatible,
          }
        }
        return { paired: false, reason: "timeout" as const }
      })
    },
  }
  const chatGptPlugin = isChatGptPlugin()
  const { handleConnectWebConsole, handleWaitForPairing } =
    createPairingToolHandlers(
      pairingCtx,
      undefined,
      chatGptPlugin ? "chatgpt" : undefined,
    )

  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: [],
  }))
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: [],
  }))
  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: [],
  }))

  const STATIC_TOOL_LIST = [
    CONNECT_TOOL,
    WAIT_TOOL,
    ...BUNDLED_FUNCTIONAL_TOOLS,
  ]
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: STATIC_TOOL_LIST,
  }))

  server.setRequestHandler(CallToolRequestSchema, (req, extra) =>
    withProgress(extra, log, () =>
      dispatchToolCall(
        {
          session,
          pairing: { handleConnectWebConsole, handleWaitForPairing },
          log,
          debugEnabled: Boolean(debugEnabled) && !chatGptPlugin,
          omitErrorReason: chatGptPlugin,
        },
        req.params.name,
        req.params.arguments ?? {},
        extra.signal,
      ),
    ),
  )

  await server.connect(transport ?? new StdioServerTransport())

  return {
    stop: async () => {
      await server.close()
    },
  }
}
