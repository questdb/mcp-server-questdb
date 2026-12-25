import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  CallToolRequestSchema,
  CancelledNotificationSchema,
  ListToolsRequestSchema,
  type RequestId,
} from "@modelcontextprotocol/sdk/types.js"
import type { BridgeSession } from "../bridgeSession.js"
import { CHAT_TOOL_RETRY } from "../bundledTools.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { tokensMatch } from "../sessionStore.js"
import { toolResultSummary } from "../toolLog.js"
import { scopedToolContent, toolResultLogContent } from "../toolResults.js"
import type { Log, ToolResultPayload } from "../types.js"

const MCP_PATH_PREFIX = "/mcp/"

// The name the agent knows the QuestDB tools by (mcp__questdb_console__*).
export const QUESTDB_MCP_SERVER_NAME = "questdb_console"
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
// OpenCode and Pi give up on a call after 60 s. Each progress notification
// starts that wait again.
const PROGRESS_INTERVAL_MS = 20_000

export const AGENT_MODE_INSTRUCTIONS = [
  "QuestDB Web Console tools. The user talks to you from the chat panel",
  "inside the QuestDB Web Console. The console is already paired: every",
  "tool works without a pairing step.",
  "",
  "Each user message can start with <workspace>, <notebook_context> and",
  "<user_events> blocks. They describe the open notebooks, the notebook",
  "bound to this chat, and the user's recent edits. Read them first.",
  "",
  "Rules:",
  "  • buffer_id is internal. Refer to notebooks by label, never by id.",
  "  • Before your first edit to a notebook each turn, call",
  "    get_notebook_state with its buffer_id and wait for it to succeed,",
  "    even if the message includes <notebook_context>.",
  "  • Validate SQL with validate_query before you put it in a cell.",
  "  • Check your changes with these tools: get_notebook_state, get_cell",
  "    and list_cells show notebooks and cells with their results,",
  "    get_cell_image shows how a chart looks, and run_query shows query",
  "    results. Think about whether they can show what you need before",
  "    you reach for screenshots, a browser or other computer-use tools:",
  "    those take far longer. Use them only for what these tools cannot",
  "    show, or when the user asks for them.",
  "  • Permission scopes (schema, read, write) gate the database only.",
  "    PERMISSION_DENIED names the missing scope: tell the user, do not",
  "    retry.",
  "  • Your reply text shows in the console chat. Keep it short and do not",
  "    repeat SQL that you already put into cells.",
  "  • The user knows this as using their coding agent in the AI",
  "    Assistant. Never mention MCP, the MCP server, WebSocket, tokens or",
  "    pairing to them.",
  "  • Use only these tools for QuestDB. If you also have another QuestDB",
  "    server (often named questdb), do not use it here: it needs its own",
  "    connection, and this console is already connected to you.",
  "  • To show the user an image, save it as a PNG, JPEG, GIF or WebP file",
  "    under 5 MB inside your workspace (cwd) or the system temp directory",
  "    ($TMPDIR), and write it into your reply as a markdown image, e.g.",
  "    ![Price chart](price-chart.png) or a path inside $TMPDIR. Only",
  "    images inside your workspace or the system temp directory can be",
  "    displayed. The console cannot open other local files: name their",
  "    path instead of linking them. Images from the web are only linked,",
  "    never loaded.",
].join("\n")

// What a tool call made while the console is away tells the agent. Agent
// mode has no pairing tools: the console reconnects on its own.
export const AGENT_MODE_NOT_PAIRED_RECOVERY =
  `Recovery: the Web Console lost its connection to you, for ` +
  `example because its page reloaded. It usually reconnects within a few ` +
  `seconds. ${CHAT_TOOL_RETRY}`

export type QuestdbMcpRoute = {
  conversationId: string | null
  toolsListed: boolean
}

type QuestdbMcpHttpServerConfig = {
  session: BridgeSession
  token: string
  // Resolves the route segment of a session's MCP URL; null for an unknown
  // route. A known route has no conversation until one claims its session.
  routeOf: (route: string) => QuestdbMcpRoute | null
  // Called each time an agent has loaded the tools of a route.
  onToolsListed?: () => void
  log: Log
}

// A tool call whose agent still waits for the answer. Each HTTP request has
// its own MCP server, so the request that cancels a call finds it here.
type RunningCall = {
  path: string
  requestId: RequestId
  controller: AbortController
}

const createQuestdbMcpServer = (
  { session, onToolsListed, log }: QuestdbMcpHttpServerConfig,
  route: QuestdbMcpRoute,
  path: string,
  runningCalls: Set<RunningCall>,
) => {
  const server = new Server(
    { name: "questdb", version: MCP_BRIDGE_VERSION },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: AGENT_MODE_INSTRUCTIONS,
    },
  )
  server.setRequestHandler(ListToolsRequestSchema, () => {
    const tools = session.getChatTools()
    route.toolsListed = tools.length > 0
    if (route.toolsListed) onToolsListed?.()
    return { tools }
  })
  server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
    const calls = [...runningCalls].filter(
      (call) => call.path === path && call.requestId === params.requestId,
    )
    // Two clients of one conversation can use the same ID. Then it does not
    // say which call to stop.
    if (calls.length === 1) calls[0].controller.abort()
  })
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name } = req.params
    const args = req.params.arguments ?? {}
    log("INFO", `agent tool_call: ${name}`)
    log("DEBUG", `  args: ${JSON.stringify(args)}`)
    const conversationId = route.conversationId
    const turnSignal =
      conversationId === null
        ? undefined
        : session.turnSignalFor(conversationId)
    if (conversationId === null || !turnSignal || turnSignal.aborted) {
      const text = turnSignal?.aborted
        ? "CANCELLED: the user stopped this turn, so the call did not run."
        : "CANCELLED: no active turn in this conversation, so the call did not run."
      log(
        "WARN",
        `agent tool_result: ${name} rejected (${conversationId ?? "unclaimed"})`,
      )
      return { content: [{ type: "text", text }], isError: true }
    }
    const startedAt = Date.now()
    const controller = new AbortController()
    const call = { path, requestId: extra.requestId, controller }
    runningCalls.add(call)
    const progressToken = extra._meta?.progressToken
    let progress = 0
    const progressTimer =
      progressToken === undefined
        ? undefined
        : setInterval(() => {
            progress += 1
            // Pi shows the message as the output of the call, also after the
            // call was stopped. Without a message it shows "Progress 1".
            extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress, message: "" },
              })
              .catch((err: unknown) =>
                log("DEBUG", "mcp progress not sent:", err),
              )
          }, PROGRESS_INTERVAL_MS)
    let result: ToolResultPayload
    try {
      result = await session.callBrowserTool(
        name,
        args,
        AbortSignal.any([extra.signal, controller.signal]),
        conversationId,
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      log("ERROR", `agent tool_result: ${name} internal_error ${reason}`)
      throw err
    } finally {
      clearInterval(progressTimer)
      runningCalls.delete(call)
    }
    // A failed call is the agent's to handle, like a query with a typo: WARN
    // with the reason, not ERROR.
    log(
      result.isError === true ? "WARN" : "INFO",
      `agent ${toolResultSummary(
        name,
        { ...result, content: scopedToolContent(name, result.content) },
        Date.now() - startedAt,
      )}`,
    )
    const content = toolResultLogContent(name, result.content)
    if (content !== null) log("DEBUG", `  content: ${content}`)
    return { content: result.content, isError: result.isError === true }
  })
  return server
}

const hasValidBearer = (req: IncomingMessage, token: string): boolean => {
  const header = req.headers.authorization ?? ""
  const presented = header.startsWith("Bearer ") ? header.slice(7) : ""
  return tokensMatch(presented, token)
}

const respondWith = (
  res: ServerResponse,
  status: number,
  message: string,
  log?: Log,
) => {
  log?.("DEBUG", `mcp http ${status}: ${message}`)
  res.writeHead(status, { "content-type": "text/plain" }).end(`${message}\n`)
}

export const startQuestdbMcpHttpServer = (
  config: QuestdbMcpHttpServerConfig,
): Promise<{
  urlFor: (route: string) => string
  stop: () => Promise<void>
}> => {
  let allowedHosts: string[] = []
  const runningCalls = new Set<RunningCall>()

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // A DNS-rebinding page reaches 127.0.0.1 under its own host name.
    if (!allowedHosts.includes(req.headers.host ?? "")) {
      return respondWith(res, 403, "Host not allowed", config.log)
    }
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    // Clients can probe for OAuth metadata outside the MCP endpoint.
    if (!path.startsWith(MCP_PATH_PREFIX))
      return respondWith(res, 404, "Not found")
    if (!hasValidBearer(req, config.token)) {
      return respondWith(res, 401, "Unauthorized", config.log)
    }
    const route = config.routeOf(path.slice(MCP_PATH_PREFIX.length))
    if (!route) return respondWith(res, 404, "Not found", config.log)
    if (req.method !== "POST")
      return respondWith(res, 405, "Method not allowed", config.log)
    if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
      return respondWith(res, 413, "Request too large")
    }

    // An event stream starts at once and carries keep-alives. Claude Code
    // gives up on a JSON answer that has not started after 60 s.
    const acceptsEventStream =
      req.headers.accept?.includes("text/event-stream") ?? false
    if (!acceptsEventStream) {
      // The transport refuses a request that does not accept both types, also
      // when it answers with JSON. Depending on its version, it reads the
      // parsed or the raw headers.
      const accept = "application/json, text/event-stream"
      req.headers.accept = accept
      req.rawHeaders.push("accept", accept)
    }
    const server = createQuestdbMcpServer(config, route, path, runningCalls)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !acceptsEventStream,
    })
    res.on("close", () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }

  const httpServer = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      config.log("ERROR", "mcp http request failed:", err)
      if (!res.headersSent) respondWith(res, 500, "Internal error")
    })
  })

  return new Promise((resolve, reject) => {
    httpServer.once("error", reject)
    httpServer.listen(0, "127.0.0.1", () => {
      const address = httpServer.address()
      const port = typeof address === "object" && address ? address.port : 0
      allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`]
      resolve({
        urlFor: (route) => `http://127.0.0.1:${port}${MCP_PATH_PREFIX}${route}`,
        stop: () =>
          new Promise<void>((done) => {
            httpServer.closeAllConnections()
            httpServer.close(() => done())
          }),
      })
    })
  })
}
