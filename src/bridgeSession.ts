// Glossary. Code names follow the protocols; the user only ever sees "your
// coding agent" or the agent's name (Claude Code, Codex, ...).
//
// - bridge: this process. It speaks MCP to a coding agent and WebSocket to one
//   Web Console tab. Users know the package as the "MCP server"; the console
//   never names it.
// - pair / pairing: the WebSocket handshake with a console tab (deep link or
//   address + key, then consent). The user sees it as "connect".
// - MCP mode (`index.ts`, started by the agent's MCP config): the user talks to
//   the agent in their terminal or IDE; the agent calls console tools. The
//   agent's MCP clientInfo name reaches the console as `mcpClient`.
// - Chat mode (`connect`, `src/agent/`): this process runs an ACP agent and the
//   user chats with it in the console's AI Assistant. The console learns it
//   through `agent` (deep link `mcp-agent`, hello_ack `agent`). `agent` and
//   `mcpClient` are never sent together: the console reads the mode from them.
// - "agent" in `src/setup/` means a coding agent whose MCP config we write; in
//   `src/agent/` it means the agent process chat mode runs. Same programs,
//   different roles.
import { parseConsoleUrl, deriveAllowedOrigins, InvalidConsoleOriginError } from "./consoleOrigin.js"
import { randomBytes } from "node:crypto"
import { MCP_BRIDGE_VERSION, parseMajor } from "./protocolVersion.js"
import type {
  AgentInboundMessage,
  AgentInfo,
  AgentOutboundMessage,
  AgentResume,
} from "./agentProtocol.js"
import {
  parseAgentResume,
  parseInboundAgentMessage,
  rejectionOf,
  type InboundRejection,
} from "./agent/inboundMessages.js"
import type {
  AnnotatedToolSchema,
  AnyMessage,
  CancelMessage,
  HelloAckMessage,
  HelloMessage,
  Log,
  MCPPermissions,
  PingMessage,
  PongMessage,
  ToolCallMessage,
  ToolContent,
  ToolResultMessage,
  ToolResultPayload,
  ToolSchema,
} from "./types.js"
import { WS_CLOSE_CODES } from "./types.js"
import type { PairingSnapshot, VersionMismatch } from "./pairingTools.js"
import {
  BUNDLED_CHAT_TOOLS,
  BUNDLED_FUNCTIONAL_TOOLS,
  consoleChatTool,
} from "./bundledTools.js"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import { argsForConsole } from "./toolCompatibility.js"

const HEARTBEAT_INTERVAL_MS = 5_000
const PONG_TIMEOUT_MS = 10_000
const HELLO_TIMEOUT_MS = 10_000
// If a peer ignores our graceful close() (a stuck or misbehaving console), force
// the socket down shortly after. Otherwise `this.browser` stays set — and on the
// protocol-violation paths `connClosing` stays true — until ws's own
// close-handshake timeout (~30s), wedging a fresh pairing for that whole window.
const FORCE_CLOSE_MS = 1_000
const MAX_PAIR_WAITERS = 32
// How long an in-flight call survives a browser disconnect. The console keeps
// executing through transient drops (sleep/wake, heartbeat misses), queues the
// tool_result, and flushes it right after the reconnect hello_ack — failing
// the call immediately would hand the agent a false error for work that
// commits anyway, inviting a duplicate-DML retry.
const RECONNECT_GRACE_MS = 30_000

const DISCONNECT_UNVERIFIED_TEXT =
  "browser_disconnected: the paired browser dropped during the call and did " +
  "not reconnect in time. IMPORTANT: the call may have completed in the " +
  "console before the drop — only its result was lost. Verify current state " +
  "first (e.g. get_notebook_state or a read query); do NOT retry a " +
  "data-modifying call unless verification shows it did not apply."

const INTERRUPTED_TURN_TEXT =
  "CANCELLED: the turn was interrupted while the tool call was in progress. " +
  "The call may have completed in the console. Verify current state first; " +
  "do NOT retry a data-modifying call unless verification shows it did not apply."

// Why a turn's signal aborts when the turn ended without being stopped.
export const TURN_ENDED = "ended"

const ENDED_TURN_TEXT =
  "turn_ended: your reply in the Web Console chat ended before this tool call " +
  "finished. The call may have completed in the console. Verify current state " +
  "first; do NOT retry a data-modifying call unless verification shows it did " +
  "not apply."

// A deadline timeout means the result was lost, not that the work was rolled
// back — the console may have committed it (e.g. a long INSERT that finished
// just as the deadline fired). Carry the same do-not-blindly-retry guidance as
// the disconnect path so the agent doesn't duplicate a data-modifying call.
const buildTimeoutText = (deadlineMs: number): string =>
  `timeout: the tool call exceeded ${deadlineMs}ms before the paired console ` +
  `returned a result. IMPORTANT: the call may have completed in the console — ` +
  `only its result was not received in time. Verify current state first (e.g. ` +
  `get_notebook_state or a read query); do NOT retry a data-modifying call ` +
  `unless verification shows it did not apply.`

type SessionState = "S0" | "S1"

// Validates a tool call's arguments against the input schema the browser
// advertised for that tool. Args arrive verbatim from an untrusted MCP client,
// and the Web Console renders/persists them without an error boundary, so a
// wrong-typed field (e.g. a non-string cell value) could crash the editor. We
// reject off-schema args here, at the trust boundary, against the LIVE schema
// (no drift vs. the connected console). A FRESH validator is built per pairing
// (see rebuildToolValidators) so a prior console's schema cache can never leak
// into a later one, and advertised schemas are sanitized first (see
// sanitizeAdvertisedSchema).
type ArgValidator = (input: unknown) => {
  valid: boolean
  errorMessage?: string
}

// Schema keywords stripped from every advertised schema before compilation:
//  - `$id`: the SDK validator caches compiled schemas by `$id` for the life of
//    the Ajv instance, so two tools (or two pairings) advertising a colliding
//    `$id` would silently reuse the first one's validator — downgrading the
//    trust boundary for the second tool.
//  - `pattern` / `patternProperties` / `format`: console-supplied regexes run
//    synchronously on the single event loop during validation, so a
//    catastrophic-backtracking pattern (e.g. `^(a+)+$`) plus a crafted arg
//    would freeze the whole bridge (ReDoS). The bundled QuestDB schemas use
//    none of these, so stripping them costs no real validation fidelity.
const SCHEMA_KEYS_TO_STRIP = new Set([
  "$id",
  "pattern",
  "patternProperties",
  "format",
])

const sanitizeAdvertisedSchema = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sanitizeAdvertisedSchema)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (SCHEMA_KEYS_TO_STRIP.has(key)) continue
      out[key] = sanitizeAdvertisedSchema(v)
    }
    return out
  }
  return value
}

const MAX_TOOL_ARG_BYTES = 4 * 1024 * 1024

const DENIED_PERMISSIONS: MCPPermissions = {
  grantSchemaAccess: false,
  read: false,
  write: false,
}

export type BrowserConn = {
  // Whether the frame was written to the socket; false when the socket is no
  // longer open or its outbound buffer overflowed.
  send: (msg: AnyMessage) => boolean
  close: (code: number, reason: string) => void
  terminate: () => void
}

export type AgentChannel = {
  info: AgentInfo
  // Aborts when the turn is stopped, or with TURN_ENDED when it ends otherwise.
  turnSignalFor: (conversationId: string) => AbortSignal | undefined
  handleBrowserMessage: (msg: AgentInboundMessage) => void
  // A frame that failed validation, which the console waits on an answer to.
  handleRejectedMessage: (rejection: InboundRejection) => void
  // `sameConsole`: the console that left is back, with the turns it started.
  // False for a fresh console, like a reloaded page, which knows none of them.
  // `resume`: what that console has, if it says.
  onBrowserAttached: (sameConsole: boolean, resume?: AgentResume) => void
  // Returns what to call once the console answered the ping: it has handled
  // everything sent before by then.
  onPingSent: () => () => void
  onBrowserDetached: () => void
}

const DEFAULT_NOT_PAIRED_RECOVERY =
  `Recovery: call \`get_pairing_credentials\` to get a pairing URL ` +
  `(present its \`userMessage\` to the user: it has BOTH the link AND ` +
  `the manual address + key), then call \`wait_for_pairing\` until ` +
  `{paired:true}, then retry this tool.`

export type BridgeSessionConfig = {
  token: string
  getPort: () => number
  consoleOrigin?: string
  getDeadlineMs: (toolName: string) => number | null
  log?: Log
  // What a tool call made while no console is paired tells the caller to do.
  // Defaults to the pairing flow of the MCP server's pairing tools.
  notPairedRecovery?: string
}

type InflightCall = {
  requestId: string
  toolName: string
  resolve: (result: ToolResultPayload) => void
  reject: (err: Error) => void
  deadlineTimer: ReturnType<typeof setTimeout> | null
  graceTimer: ReturnType<typeof setTimeout> | null
  abortCleanup: (() => void) | null
}

type PairWaiter = {
  resolve: (snap: PairingSnapshot) => void
  timer: ReturnType<typeof setTimeout>
}

const monotonicNs = (): bigint => process.hrtime.bigint()

const generateRequestId = (): string => {
  const t = Date.now().toString(36)
  const r = randomBytes(8).toString("hex")
  return `${t}-${r}`
}

const generateNonce = (): string => randomBytes(8).toString("hex")

const generateSessionId = (): string => {
  const t = Date.now().toString(36)
  const r = randomBytes(8).toString("hex")
  return `s-${t}-${r}`
}

// The name an MCP client sends in `initialize` (clientInfo.name), cleaned for
// a URL and the console: control characters dropped, at most 64 characters.
const MAX_MCP_CLIENT_NAME = 64
export const mcpClientNameOf = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim()
  return name ? name.slice(0, MAX_MCP_CLIENT_NAME) : null
}

export class BridgeSession {
  private state: SessionState = "S0"
  private browser: BrowserConn | null = null
  private sessionId: string | null = null
  private browserConsoleOrigin = ""
  private browserTools: ToolSchema[] = []
  private toolValidators = new Map<string, ArgValidator>()
  private versionMismatch: VersionMismatch | null = null
  // Set when a console's hello is refused for a major-version mismatch. The
  // socket is closed, but we keep the rejected version so the pairing tools can
  // hand the agent an actionable upgrade message instead of a silent timeout.
  private incompatibleConsole: VersionMismatch | null = null
  private browserPermissions: MCPPermissions = DENIED_PERMISSIONS
  private inflight = new Map<string, InflightCall>()
  private pairWaiters: PairWaiter[] = []
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private outstandingPing: {
    nonce: string
    sentAtNs: bigint
    onAnswered?: () => void
  } | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private helloTimer: ReturnType<typeof setTimeout> | null = null
  private closeFallbackTimer: ReturnType<typeof setTimeout> | null = null
  private connClosing = false
  private detachedSessionId: string | null = null
  private connectingLastSessionId: string | undefined = undefined
  private agentChannel: AgentChannel | null = null
  // MCP mode only: the coding agent that started this server, so the console
  // can name it. Chat mode names its agent through `agentChannel` instead.
  private mcpClientName: string | null = null

  private consoleUrl?: URL

  constructor(private config: BridgeSessionConfig) {
    if (config.consoleOrigin !== undefined) {
      this.consoleUrl = parseConsoleUrl(config.consoleOrigin)
    }
  }

  getAllowedOrigins(): string[] {
    return this.consoleUrl ? deriveAllowedOrigins(this.consoleUrl) : []
  }

  attachAgentChannel(channel: AgentChannel): void {
    this.agentChannel = channel
  }

  turnSignalFor(conversationId: string): AbortSignal | undefined {
    return this.agentChannel?.turnSignalFor(conversationId)
  }

  setMcpClient(rawName: unknown): void {
    this.mcpClientName = mcpClientNameOf(rawName)
  }

  // The MCP client's name, only when no chat agent is attached: the console
  // reads `agent` as chat mode and `mcpClient` as MCP mode, never both.
  private mcpClientForConsole(): string | null {
    return this.agentChannel ? null : this.mcpClientName
  }

  sendToBrowser(msg: AgentOutboundMessage): boolean {
    if (this.state !== "S1" || !this.browser) return false
    return this.browser.send(msg)
  }

  getChatTools(): AnnotatedToolSchema[] {
    return this.browserTools.length > 0
      ? this.browserTools.map(consoleChatTool)
      : BUNDLED_CHAT_TOOLS
  }

  getState(): SessionState {
    return this.state
  }

  private wsUrl(): string {
    const port = this.config.getPort()
    if (!port) {
      throw new Error(
        "cannot build pairing URL: WebSocket server is not listening yet",
      )
    }
    return `ws://127.0.0.1:${port}`
  }

  buildDeepLink(): string {
    const params = new URLSearchParams({
      "mcp-pair": "1",
      "mcp-ws": this.wsUrl(),
      "mcp-token": this.config.token,
    })
    // The console names the agent and its workspace in the consent dialog,
    // before any connection exists.
    if (this.agentChannel) {
      params.set("mcp-agent", this.agentChannel.info.label)
      params.set("mcp-agent-cwd", this.agentChannel.info.cwd)
    }
    const mcpClient = this.mcpClientForConsole()
    if (mcpClient) params.set("mcp-client", mcpClient)
    if (!this.consoleUrl) throw new Error("Web Console origin is required")
    const link = new URL(this.consoleUrl)
    link.search = params.toString()
    return link.href
  }

  getCredentials(): { wsUrl: string; token: string } {
    return {
      wsUrl: this.wsUrl(),
      token: this.config.token,
    }
  }

  // An explicit credentials request starts a new pairing attempt. Keep a
  // rejected console's mismatch long enough for wait_for_pairing to report it,
  // but do not let that historical result block a later user-driven repair.
  beginPairingAttempt(requestedOrigin?: unknown) {
    if (requestedOrigin !== undefined) {
      let url: URL
      try {
        url = parseConsoleUrl(requestedOrigin)
      } catch (err) {
        if (!(err instanceof InvalidConsoleOriginError)) throw err
        return { reason: "invalid_console_origin", userMessage: err.message }
      }
      if (this.consoleUrl && !this.getAllowedOrigins().includes(url.origin)) {
        return {
          reason: "console_origin_conflict",
          userMessage: this.config.consoleOrigin !== undefined
            ? `CONSOLE_ORIGIN is set to ${this.consoleUrl.origin}. Update it and restart the MCP server to use another origin.`
            : `This MCP server is set to connect to ${this.consoleUrl.origin}. Restart it to connect to another origin.`,
        }
      }
      // One token belongs to one console origin for the lifetime of this bridge.
      this.consoleUrl ??= url
    }
    if (!this.consoleUrl) {
      return {
        reason: "console_origin_required",
        userMessage: "What is the URL of your QuestDB Web Console? Copy it from your browser’s address bar.",
      }
    }
    if (this.state === "S0" && !this.browser) {
      this.incompatibleConsole = null
    }
  }

  getPairingSnapshot(): PairingSnapshot {
    if (this.state !== "S1" || !this.sessionId) {
      return this.incompatibleConsole
        ? { paired: false, incompatible: this.incompatibleConsole }
        : { paired: false }
    }
    return {
      paired: true,
      sessionId: this.sessionId,
      consoleOrigin: this.browserConsoleOrigin,
      permissions: this.browserPermissions,
      versionMismatch: this.versionMismatch,
    }
  }

  waitForPair(
    timeoutMs: number,
  ): Promise<PairingSnapshot | { paired: false; rateLimited: true }> {
    if (this.state === "S1") {
      return Promise.resolve(this.getPairingSnapshot())
    }

    if (this.incompatibleConsole) {
      return Promise.resolve({
        paired: false,
        incompatible: this.incompatibleConsole,
      })
    }

    if (this.pairWaiters.length >= MAX_PAIR_WAITERS) {
      return Promise.resolve({ paired: false, rateLimited: true })
    }
    return new Promise<PairingSnapshot>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.pairWaiters.findIndex((w) => w.timer === timer)
        if (idx !== -1) this.pairWaiters.splice(idx, 1)
        resolve({ paired: false })
      }, timeoutMs)
      this.pairWaiters.push({ resolve, timer })
    })
  }

  attachBrowser(
    conn: BrowserConn,
    lastSessionId?: string,
  ): "accepted" | "superseded" {
    if (this.browser) {
      if (this.isOwnerOfSocket(lastSessionId)) {
        this.connectingLastSessionId = lastSessionId
        this.resumeSessionOn(conn)
        return "accepted"
      }
      return "superseded"
    }
    // No socket is currently attached, so this is a genuinely fresh browser,
    // not a takeover of the live session above. Its hello must determine the
    // current compatibility state instead of inheriting a rejected predecessor.
    this.incompatibleConsole = null
    this.browser = conn
    this.connectingLastSessionId = lastSessionId
    this.armHelloTimer()
    return "accepted"
  }

  // A reconnecting console echoes the sessionId we last issued to it; a
  // different console cannot, never having received it. This is what tells a
  // recoverable reconnect — the stale socket is dead but its close still lags
  // the heartbeat pong-timeout — apart from a genuine second tab. The stale
  // socket can also be an earlier try of that reconnect, before its hello.
  private isOwnerOfSocket(lastSessionId?: string): boolean {
    const owner =
      this.state === "S1" ? this.sessionId : this.connectingLastSessionId
    return lastSessionId !== undefined && lastSessionId === owner
  }

  private armHelloTimer(): void {
    this.helloTimer = setTimeout(() => {
      this.closeBrowser(WS_CLOSE_CODES.protocol_violation, "hello_timeout")
    }, HELLO_TIMEOUT_MS)
  }

  // Re-open the handshake on the reconnected socket while keeping the in-flight
  // calls and sessionId intact, so the console's queued tool_result still
  // resolves the original call after the next hello_ack. Failing the calls here
  // would invite a duplicate data-modifying retry.
  private resumeSessionOn(conn: BrowserConn): void {
    const stale = this.browser
    this.stopHeartbeat()
    if (this.closeFallbackTimer) {
      clearTimeout(this.closeFallbackTimer)
      this.closeFallbackTimer = null
    }
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    // Adopt the new socket before terminating the stale one, so the stale
    // close event is ignored by the `this.browser !== conn` guard.
    this.browser = conn
    this.connClosing = false
    this.state = "S0"
    stale?.terminate()
    this.armHelloTimer()
    this.config.log?.(
      "INFO",
      `reconnect takeover: stale socket replaced (session ${this.connectingLastSessionId}), in-flight calls preserved`,
    )
  }

  private closeBrowser(code: number, reason: string): void {
    const conn = this.browser
    if (!conn) return
    // Gate handleMessage against frames buffered behind the close (ws.close()
    // still delivers already-queued frames). Set on every close path —
    // including the hello-timeout close armed in armHelloTimer — so a late
    // buffered hello can't pair a connection we've already decided to drop.
    this.connClosing = true
    conn.close(code, reason)
    if (this.closeFallbackTimer) clearTimeout(this.closeFallbackTimer)
    const timer = setTimeout(() => {
      this.closeFallbackTimer = null
      conn.terminate()
    }, FORCE_CLOSE_MS)
    timer.unref()
    this.closeFallbackTimer = timer
  }

  handleMessage(msg: AnyMessage): void {
    if (this.connClosing) return
    switch (msg.type) {
      case "hello":
        this.handleHello(msg)
        return
      case "tool_result":
        this.handleToolResult(msg)
        return
      case "ping":
        this.browser?.send({
          v: MCP_BRIDGE_VERSION,
          type: "pong",
          nonce: msg.nonce,
        } satisfies PongMessage)
        return
      case "pong":
        this.handlePong(msg)
        return
      case "agent_prompt":
      case "agent_cancel":
      case "agent_question_answer":
      case "agent_settings":
      case "agent_restart":
        this.routeAgentMessage(msg)
        return
      default:
        return
    }
  }

  private routeAgentMessage(msg: unknown): void {
    if (this.state !== "S1" || !this.agentChannel) return
    const parsed = parseInboundAgentMessage(msg)
    if (!parsed) {
      this.config.log?.("WARN", "agent frame rejected: malformed")
      const rejection = rejectionOf(msg)
      if (rejection) this.agentChannel.handleRejectedMessage(rejection)
      return
    }
    this.agentChannel.handleBrowserMessage(parsed)
  }

  handleSocketClose(conn: BrowserConn): void {
    if (this.browser !== conn) return
    this.detachBrowser()
  }

  callBrowserTool(
    toolName: string,
    args: Record<string, unknown>,
    callerSignal?: AbortSignal,
    conversationId?: string,
  ): Promise<ToolResultPayload> {
    // In chat mode, a tool call runs only for a bound conversation with a live
    // non-aborted turn. Capture this turn's signal so a later turn in the same
    // conversation is never affected.
    const turnSignal =
      conversationId === undefined
        ? undefined
        : this.agentChannel?.turnSignalFor(conversationId)
    if (this.agentChannel && (!turnSignal || turnSignal.aborted)) {
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: turnSignal?.aborted
              ? "CANCELLED: the user stopped this turn, so the call did not run."
              : "CANCELLED: no active turn in this conversation, so the call did not run.",
          },
        ],
        isError: true,
      })
    }
    if (this.state !== "S1" || !this.browser) {
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              `BRIDGE_NOT_PAIRED: This tool requires a paired QuestDB Web ` +
              `Console.\n` +
              (this.config.notPairedRecovery ?? DEFAULT_NOT_PAIRED_RECOVERY),
          },
        ],
        isError: true,
      })
    }
    const signal =
      turnSignal && callerSignal
        ? AbortSignal.any([turnSignal, callerSignal])
        : (turnSignal ?? callerSignal)
    if (signal?.aborted) {
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: "cancelled: tool call cancelled before dispatch",
          },
        ],
        isError: true,
      })
    }
    let argsByteLength: number
    try {
      argsByteLength = Buffer.byteLength(JSON.stringify(args), "utf8")
    } catch {
      argsByteLength = Number.POSITIVE_INFINITY
    }
    if (argsByteLength > MAX_TOOL_ARG_BYTES) {
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              `VALIDATION_ERROR: arguments for \`${toolName}\` exceed the ` +
              `${MAX_TOOL_ARG_BYTES}-byte limit.`,
          },
        ],
        isError: true,
      })
    }
    const validate = this.toolValidators.get(toolName)
    const schemaIn = (tools: ToolSchema[]) =>
      tools.find(({ name }) => name === toolName)?.inputSchema
    let adapted: ReturnType<typeof argsForConsole>
    try {
      adapted = argsForConsole(
        args,
        schemaIn(this.browserTools),
        schemaIn(BUNDLED_FUNCTIONAL_TOOLS),
      )
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "argument adaptation threw"
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              `VALIDATION_ERROR: arguments for \`${toolName}\` could not be ` +
              `adapted to the paired console schema: ${message}`,
          },
        ],
        isError: true,
      })
    }
    if (adapted.unsupported.length > 0)
      return Promise.resolve({
        content: [
          {
            type: "text",
            text:
              `VALIDATION_ERROR: The paired QuestDB Web Console does not ` +
              `support these arguments: ${adapted.unsupported.join(", ")}. ` +
              `Omit them or pair with a newer Console.`,
          },
        ],
        isError: true,
      })
    args = adapted.args
    if (validate) {
      let valid: boolean
      let errorMessage: string | undefined
      try {
        // A compiled validator can still throw at call time (e.g. recursive $ref).
        ;({ valid, errorMessage } = validate(args))
      } catch (err) {
        valid = false
        errorMessage = err instanceof Error ? err.message : "validator threw"
      }
      if (!valid) {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text:
                `VALIDATION_ERROR: arguments for \`${toolName}\` do not match ` +
                `its input schema: ${errorMessage ?? "invalid arguments"}`,
            },
          ],
          isError: true,
        })
      }
    }
    const requestId = generateRequestId()
    const deadlineMs = this.config.getDeadlineMs(toolName)
    return new Promise<ToolResultPayload>((resolve, reject) => {
      const inflight: InflightCall = {
        requestId,
        toolName,
        resolve,
        reject,
        deadlineTimer: null,
        graceTimer: null,
        abortCleanup: null,
      }
      if (typeof deadlineMs === "number") {
        inflight.deadlineTimer = setTimeout(() => {
          if (!this.inflight.has(requestId)) return
          this.inflight.delete(requestId)
          clearInflight(inflight)
          this.browser?.send({
            v: MCP_BRIDGE_VERSION,
            type: "cancel",
            requestId,
          } satisfies CancelMessage)
          resolve({
            content: [{ type: "text", text: buildTimeoutText(deadlineMs) }],
            isError: true,
          })
        }, deadlineMs)
      }
      if (signal) {
        const onAbort = () => {
          if (!this.inflight.has(requestId)) return
          this.inflight.delete(requestId)
          clearInflight(inflight)
          this.browser?.send({
            v: MCP_BRIDGE_VERSION,
            type: "cancel",
            requestId,
          } satisfies CancelMessage)
          resolve({
            content: [
              {
                type: "text",
                text: !turnSignal?.aborted
                  ? "cancelled: caller cancelled tool call"
                  : turnSignal.reason === TURN_ENDED
                    ? ENDED_TURN_TEXT
                    : INTERRUPTED_TURN_TEXT,
              },
            ],
            isError: true,
          })
        }
        signal.addEventListener("abort", onAbort, { once: true })
        inflight.abortCleanup = () =>
          signal.removeEventListener("abort", onAbort)
      }
      this.inflight.set(requestId, inflight)
      const call: ToolCallMessage = {
        v: MCP_BRIDGE_VERSION,
        type: "tool_call",
        requestId,
        name: toolName,
        arguments: args,
        deadlineMs: deadlineMs,
        ...(conversationId !== undefined ? { conversationId } : {}),
      }
      try {
        this.browser?.send(call)
      } catch (err) {
        clearInflight(inflight)
        this.inflight.delete(requestId)
        reject(err instanceof Error ? err : new Error("send failed"))
      }
    })
  }

  private handleHello(msg: HelloMessage): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }

    if (this.state === "S1") {
      this.closeBrowser(WS_CLOSE_CODES.protocol_violation, "duplicate_hello")
      return
    }
    if (msg.token !== this.config.token) {
      this.closeBrowser(WS_CLOSE_CODES.token_invalid, "token_mismatch")
      return
    }

    if (!isValidToolList(msg.tools)) {
      this.closeBrowser(
        WS_CLOSE_CODES.protocol_violation,
        "malformed_hello_tools",
      )
      return
    }

    const expectedMajor = parseMajor(msg.expectedBridgeVersion)
    if (expectedMajor === null) {
      this.closeBrowser(
        WS_CLOSE_CODES.protocol_violation,
        "malformed_expected_bridge_version",
      )
      return
    }
    const actualMajor = parseMajor(MCP_BRIDGE_VERSION)
    if (actualMajor === null || expectedMajor !== actualMajor) {
      this.incompatibleConsole = {
        bridgeVersion: MCP_BRIDGE_VERSION,
        expectedBridgeVersion: msg.expectedBridgeVersion,
      }
      // Resolve any parked waiters now instead of letting them run out the full
      // poll timeout — the agent should get the actionable upgrade message on
      // the current wait_for_pairing call, not a wasted timeout-then-retry.
      const waiters = this.pairWaiters
      this.pairWaiters = []
      for (const w of waiters) {
        clearTimeout(w.timer)
        w.resolve({ paired: false, incompatible: this.incompatibleConsole })
      }
      this.closeBrowser(
        WS_CLOSE_CODES.major_version_mismatch,
        "major_version_mismatch",
      )
      return
    }
    this.incompatibleConsole = null
    this.versionMismatch =
      msg.expectedBridgeVersion === MCP_BRIDGE_VERSION
        ? null
        : {
            bridgeVersion: MCP_BRIDGE_VERSION,
            expectedBridgeVersion: msg.expectedBridgeVersion,
          }

    // The console that left is back when it echoes the session it was issued:
    // the one it detached from, or the live one it takes over. A reloaded page
    // echoes none.
    const lastSessionId = this.connectingLastSessionId
    const isSameConsole =
      lastSessionId !== undefined &&
      (lastSessionId === this.detachedSessionId ||
        lastSessionId === this.sessionId)
    // The same console keeps its ID: this answer can get lost, and it then
    // comes back with the ID it has.
    this.sessionId = isSameConsole ? lastSessionId : generateSessionId()
    this.browserConsoleOrigin = msg.consoleOrigin
    this.browserTools = msg.tools
    this.rebuildToolValidators()
    this.browserPermissions = isValidPermissions(msg.permissions)
      ? msg.permissions
      : DENIED_PERMISSIONS
    this.config.log?.(
      "INFO",
      `browser paired: console=${msg.consoleOrigin} expectedBridge=${msg.expectedBridgeVersion} actualBridge=${MCP_BRIDGE_VERSION} ua=${msg.userAgent}`,
    )

    this.state = "S1"
    const isSameConsoleReconnect =
      this.connectingLastSessionId !== undefined &&
      this.connectingLastSessionId === this.detachedSessionId
    if (isSameConsoleReconnect) {
      for (const call of this.inflight.values()) {
        this.cancelDisconnectGrace(call)
      }
    }
    const mcpClient = this.mcpClientForConsole()
    const ack: HelloAckMessage = {
      v: MCP_BRIDGE_VERSION,
      type: "hello_ack",
      sessionId: this.sessionId,
      heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
      seenToolCount: this.browserTools.length,
      ...(this.agentChannel
        ? { agent: this.agentChannel.info, resumed: isSameConsole }
        : {}),
      ...(mcpClient ? { mcpClient: { name: mcpClient } } : {}),
    }
    this.browser?.send(ack)

    const snap = this.getPairingSnapshot()
    const waiters = this.pairWaiters
    this.pairWaiters = []
    for (const w of waiters) {
      clearTimeout(w.timer)
      w.resolve(snap)
    }

    this.startHeartbeat()
    if (!this.agentChannel) return
    const resume = parseAgentResume(msg.agentResume)
    if (msg.agentResume !== undefined && !resume)
      this.config.log?.("WARN", "hello: agentResume ignored: malformed")
    this.agentChannel.onBrowserAttached(isSameConsole, resume)
  }

  private handleToolResult(msg: ToolResultMessage): void {
    const call = this.inflight.get(msg.requestId)
    if (!call) {
      return
    }
    clearInflight(call)
    this.inflight.delete(msg.requestId)

    if (!isValidToolContent(msg.content)) {
      call.resolve({
        content: [
          {
            type: "text",
            text:
              "BROWSER_PROTOCOL_ERROR: paired browser returned a malformed " +
              "tool_result.content (expected an array of {type:'text', text:string} " +
              "or {type:'image', data:base64, mimeType:'image/png'}). " +
              "Retry the tool call; if the failure persists, the browser may need " +
              "a refresh.",
          },
        ],
        isError: true,
      })
      return
    }
    call.resolve({
      content: msg.content,
      isError: msg.isError === true,
    })
  }

  private handlePong(msg: PongMessage): void {
    if (!this.outstandingPing || this.outstandingPing.nonce !== msg.nonce) {
      return
    }
    const elapsedMs = Number(
      (monotonicNs() - this.outstandingPing.sentAtNs) / 1_000_000n,
    )
    this.config.log?.("DEBUG", `heartbeat: pong in ${elapsedMs}ms`)
    this.outstandingPing.onAnswered?.()
    this.outstandingPing = null
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(
      () => this.sendPing(),
      HEARTBEAT_INTERVAL_MS,
    )
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
    this.outstandingPing = null
  }

  private sendPing(): void {
    if (!this.browser || this.state !== "S1") return
    if (this.outstandingPing) return
    const nonce = generateNonce()
    const sentAtNs = monotonicNs()
    this.outstandingPing = {
      nonce,
      sentAtNs,
      onAnswered: this.agentChannel?.onPingSent(),
    }
    this.browser.send({
      v: MCP_BRIDGE_VERSION,
      type: "ping",
      nonce,
    } satisfies PingMessage)
    this.pongTimer = setTimeout(() => {
      this.browser?.terminate()
    }, PONG_TIMEOUT_MS)
  }

  private detachBrowser(): void {
    if (this.helloTimer) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    if (this.closeFallbackTimer) {
      clearTimeout(this.closeFallbackTimer)
      this.closeFallbackTimer = null
    }
    this.stopHeartbeat()
    this.browser = null
    this.connClosing = false
    // A retry that closed before hello never paired. Keep the last paired
    // session ID and the original disconnect grace for the next attempt.
    if (this.sessionId === null) return
    this.transitionToS0()
    this.agentChannel?.onBrowserDetached()
  }

  private rebuildToolValidators(): void {
    this.toolValidators.clear()
    const validator = new AjvJsonSchemaValidator()
    for (const tool of this.browserTools) {
      try {
        this.toolValidators.set(
          tool.name,
          validator.getValidator(
            sanitizeAdvertisedSchema(tool.inputSchema) as Record<
              string,
              unknown
            >,
          ),
        )
      } catch {
        // unvalidatable schema → skip (fail-open for that tool only)
      }
    }
  }

  private transitionToS0(): void {
    this.detachedSessionId = this.sessionId
    this.state = "S0"
    this.browserTools = []
    this.toolValidators.clear()
    this.sessionId = null
    // incompatibleConsole is intentionally NOT cleared here: a major-version
    // mismatch sets it and then closes the socket, which lands right back in
    // this method. Clearing it would erase the refusal before the pairing tools
    // could surface the upgrade message, leaving the agent with a bare timeout.
    // It is cleared only on a successful hello (see handleHello).
    // In-flight calls survive the disconnect: the console flushes their
    // results after a reconnect hello_ack, and handleToolResult still finds
    // them by requestId. They are failed early only if the per-tool deadline
    // (untouched here) fires before grace expiry; both carry the same
    // do-not-blindly-retry guidance.
    for (const call of this.inflight.values()) {
      this.scheduleDisconnectGrace(call)
    }
  }

  private scheduleDisconnectGrace(call: InflightCall): void {
    if (call.graceTimer) return
    call.graceTimer = setTimeout(() => {
      if (!this.inflight.has(call.requestId)) return
      this.inflight.delete(call.requestId)
      clearInflight(call)
      call.resolve({
        content: [{ type: "text", text: DISCONNECT_UNVERIFIED_TEXT }],
        isError: true,
      })
    }, RECONNECT_GRACE_MS)
  }

  private cancelDisconnectGrace(call: InflightCall): void {
    if (!call.graceTimer) return
    clearTimeout(call.graceTimer)
    call.graceTimer = null
  }
}

const clearInflight = (call: InflightCall): void => {
  if (call.deadlineTimer) {
    clearTimeout(call.deadlineTimer)
    call.deadlineTimer = null
  }
  if (call.graceTimer) {
    clearTimeout(call.graceTimer)
    call.graceTimer = null
  }
  if (call.abortCleanup) {
    call.abortCleanup()
    call.abortCleanup = null
  }
}

const isValidToolList = (
  tools: unknown,
): tools is {
  name: string
  description?: unknown
  inputSchema?: unknown
}[] => {
  if (!Array.isArray(tools)) return false
  for (const t of tools) {
    if (
      typeof t !== "object" ||
      t === null ||
      typeof (t as { name?: unknown }).name !== "string"
    ) {
      return false
    }
  }
  return true
}

const isValidPermissions = (value: unknown): value is MCPPermissions =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { grantSchemaAccess?: unknown }).grantSchemaAccess ===
    "boolean" &&
  typeof (value as { read?: unknown }).read === "boolean" &&
  typeof (value as { write?: unknown }).write === "boolean"

// Base64 PNG data, as the browser sends a picture of a chart.
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

const isValidContentItem = (item: unknown): boolean => {
  if (typeof item !== "object" || item === null) return false
  const { type, text, data, mimeType } = item as Record<string, unknown>
  if (type === "text") return typeof text === "string"
  if (type === "image")
    return (
      mimeType === "image/png" &&
      typeof data === "string" &&
      data.length > 0 &&
      BASE64.test(data)
    )
  return false
}

const isValidToolContent = (content: unknown): content is ToolContent[] =>
  Array.isArray(content) && content.every(isValidContentItem)
