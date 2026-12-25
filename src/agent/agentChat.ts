import { randomBytes } from "node:crypto"
import type * as acp from "@agentclientprotocol/sdk"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { redactUrlCredentials } from "../consoleOrigin.js"
import type { AgentChannel } from "../bridgeSession.js"
import type {
  AgentCommand,
  AgentConfig,
  AgentInboundMessage,
  AgentInfo,
  AgentOutboundMessage,
  AgentQuestionField,
  AgentQuestionMessage,
  AgentPromptMessage,
  AgentState,
  AgentTurnResult,
} from "../agentProtocol.js"
import { questionAnswerError } from "../agentProtocol.js"
import type { Log } from "../types.js"
import {
  agentStopped,
  withTimeout,
  type AcpAgentConnection,
  type AcpAgentProcess,
} from "./acpAgentProcess.js"
import type { InboundRejection } from "./inboundMessages.js"
import {
  configChanges,
  confirmedModelName,
  mergeConfigUpdate,
  resolveReopenedConfig,
  SESSION_MODEL_ID,
  toAgentConfig,
  type DesiredAgentConfig,
  type UnconfirmedAgentConfig,
} from "./agentConfig.js"
import { AgentProcesses } from "./agentProcesses.js"
import { LocalImageStream } from "./localImages.js"
import {
  AGENT_MODE_INSTRUCTIONS,
  QUESTDB_MCP_SERVER_NAME,
  type QuestdbMcpRoute,
} from "./questdbMcpHttpServer.js"
import {
  AgentUnusable,
  describeAgentError,
  needsFreshProcess,
  toolsFailureIn,
} from "./agentErrors.js"
import type { AgentLaunch } from "./agentPresets.js"
import type { AgentSessionStore, SessionMapping } from "./agentSessionStore.js"
import { parseHttpUrl } from "./agentContent.js"
import { autoApprovalOf } from "./agentPermissions.js"
import {
  elicitationContentOf,
  questionFieldsOf,
  skippedContentOf,
} from "./agentQuestions.js"
import { toAgentUpdate, toTokenUsage } from "./agentUpdates.js"

// How long a running turn survives a browser disconnect (sleep, reload). Its
// updates are buffered and delivered when the console reconnects.
export const DETACHED_GRACE_MS = 30_000
// Agents hold a session request while their own MCP servers and startup hooks
// start. Gemini CLI gives a server 10 minutes and Claude Code a hook as long,
// so this only ends a request that would never be answered.
const SESSION_REQUEST_MINUTES = 11
const MAX_BUFFERED_MESSAGES = 5_000
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024
const EXPIRED_REPLY =
  "The reply expired while the Console was disconnected. Please retry."
const INCOMPLETE_REPLY =
  "The reply was too large to restore after reconnecting. Please retry."

const CANCELLED_PERMISSION: acp.RequestPermissionResponse = {
  outcome: { outcome: "cancelled" },
}

const CLAUDE_SESSION_META = {
  claudeCode: {
    options: { allowedTools: [`mcp__${QUESTDB_MCP_SERVER_NAME}`] },
  },
}

type BufferedMessage = {
  msg: AgentOutboundMessage
  bytes: number
}

const messageBytes = (msg: AgentOutboundMessage): number =>
  Buffer.byteLength(JSON.stringify(msg))

// Only terminal control frames survive detached grace expiry: question
// closures dismiss cards that closed offline, and turn ends settle completed
// turns (rewritten to expired unless already failed or cancelled).
const expireBufferedMessage = (entry: BufferedMessage): BufferedMessage[] => {
  const { msg } = entry
  switch (msg.type) {
    case "agent_question_closed":
      return [entry]
    case "agent_turn_end": {
      if (
        msg.result.outcome === "failed" ||
        msg.result.stopReason === "cancelled"
      ) {
        return [entry]
      }
      const next: AgentOutboundMessage = {
        ...msg,
        result: {
          outcome: "failed",
          error: EXPIRED_REPLY,
        },
      }
      return [{ msg: next, bytes: messageBytes(next) }]
    }
    case "agent_update":
    case "agent_status":
    case "agent_question":
      return []
  }
}

type AgentChatConfig = {
  info: AgentInfo
  launch: AgentLaunch
  questdbMcpServerFor: (route: string) => acp.McpServer
  store: AgentSessionStore
  send: (msg: AgentOutboundMessage) => boolean
  log: Log
  maxBufferedBytes?: number
}

type LiveSession = {
  generation: number
  agent: acp.ClientContext
  sessionId: string
  config: AgentConfig
  // Settles once the setting changes asked for so far are done.
  settled?: Promise<void>
  // Settings taken only from the fallback catalog on reopen, whose value on
  // this session has not been confirmed by the agent yet.
  unconfirmedConfig?: UnconfirmedAgentConfig
  // The first non-command prompt carries the Console instructions for
  // agents that do not read the MCP server's own instructions.
  instructionsPending: boolean
  // Reopened, and the agent has not started to reply yet. Its notices until
  // then are about the reopening, like Codex's warning that the session was
  // recorded with another model before the console's model applies.
  reopened?: boolean
}

type WarmSession = LiveSession & { route: string }

type PendingWarmSession = {
  attempt: number
  route: string
  process: AcpAgentProcess
  session: Promise<WarmSession | null>
  // The session once it is open.
  opened: WarmSession | null
}

type ActiveTurn = {
  turnId: string
  connection: AcpAgentConnection | null
  sessionId: string | null
  prompting?: boolean
  cancellation: AbortController
  // Settles when runTurn returns. The conversation's next turn waits for it,
  // so only one of them sets up at a time.
  settled: Promise<void>
  // Gemini starts a new message when it retries an interrupted stream.
  geminiAttempt?: number
  replayError?: "expired" | "overflow"
  // The reply, with the images it shows from disk written in.
  reply?: { stream: LocalImageStream; messageId: string | null }
  // The text of the message being sent, and of the one before it.
  messages?: { current: string; previous: string }
}

// Codex asks some questions without stopping: it keeps working and takes an
// answer whenever one comes, so a declined question leaves it waiting for an
// answer that never arrives. Its adapter marks these questions.
const keepsWorkingWhileAsking = (request: acp.CreateElicitationRequest) => {
  const codex = request._meta?.codex as
    | Record<string, unknown>
    | null
    | undefined
  return codex?.delivery === "async"
}

// A repeat shorter than this is as likely a new message that starts the same.
const MIN_REPEAT_CHARS = 20

// Whether a message's first piece is the whole of the message before it, sent
// again. Codex sends a /review's findings twice: once as the review's output,
// once as its own message.
const repeatsPrevious = (previous: string, text: string): boolean =>
  text === previous && previous.trim().length >= MIN_REPEAT_CHARS

// How a question ended: answered, skipped by the user, or closed without an
// answer because the turn ended first.
type QuestionOutcome =
  | { kind: "answered"; answers: Record<string, string | string[]> }
  | { kind: "skipped" }
  | { kind: "closed" }

type PendingQuestion = {
  conversationId: string
  generation: number
  message: AgentQuestionMessage
  resolve: (outcome: QuestionOutcome) => void
  // For a link: the agent's id for it, to close it when the agent no longer
  // needs it opened.
  elicitationId?: string
}

const CANCELLED_ELICITATION: acp.CreateElicitationResponse = {
  action: "cancel",
}

// A setup step a turn waits for, or null once the turn is stopped. Every step
// the agent can hold up goes through here, so Stop never waits for the agent.
const unlessStopped = async <T>(
  step: Promise<T>,
  signal: AbortSignal,
): Promise<T | null> => {
  let onStop = () => {}
  const stopped = new Promise<null>((resolve) => {
    onStop = () => resolve(null)
    if (signal.aborted) onStop()
    signal.addEventListener("abort", onStop, { once: true })
  })
  try {
    return await Promise.race([step, stopped])
  } finally {
    signal.removeEventListener("abort", onStop)
  }
}

type AgentStatus = {
  state: AgentState
  config: AgentConfig | null
  error: string | null
  commands: AgentCommand[]
  acceptsImages: boolean
}

// What the console shows of the agent's commands. The bounds keep a long
// list from an agent within what the console reads.
const MAX_COMMANDS = 100
const commandsOf = (available: acp.AvailableCommand[]): AgentCommand[] =>
  available.slice(0, MAX_COMMANDS).map((command) => ({
    name: command.name.slice(0, 64),
    description: (command.description ?? "").slice(0, 300),
    hint:
      command.input && "hint" in command.input && command.input.hint
        ? String(command.input.hint).slice(0, 80)
        : null,
  }))

const sessionKey = ({
  generation,
  sessionId,
}: {
  generation: number
  sessionId: string
}): string => `${generation}:${sessionId}`

// Config option updates leave out a model that comes from the session's
// `models` field; it stays as it was.
const withSessionModel = (
  next: AgentConfig,
  previous: AgentConfig,
): AgentConfig =>
  next.model || previous.model?.id !== SESSION_MODEL_ID
    ? next
    : { ...next, model: previous.model }

export class AgentChat implements AgentChannel {
  readonly info: AgentInfo
  private readonly processes: AgentProcesses
  private status: AgentStatus = {
    state: "starting",
    config: null,
    error: null,
    commands: [],
    acceptsImages: false,
  }
  private settings: DesiredAgentConfig = { model: null, effort: null }
  // The console has one picker. It follows the latest prompt even if an
  // earlier conversation is still opening or answering.
  private configConversationId: string | null = null
  private warm: PendingWarmSession | null = null
  private warmAttempt = 0
  private sessions = new Map<string, LiveSession>()
  // Keyed by sessionKey(): session ids are only unique within one process.
  private conversationBySession = new Map<string, string>()
  // Sessions the agent has not finished reopening, also after Stop. The history
  // session/load replays must not reach the console as a live reply.
  private reopening = new Set<string>()
  // Config option updates emitted while reopening a session, merged once
  // session/resume or session/load resolves.
  private reopeningConfig = new Map<string, AgentConfig>()
  // Why the agent could not start a session's QuestDB tools, by sessionKey().
  private toolsFailures = new Map<string, string>()
  // Route segment of a session's MCP URL → its conversation. The warm
  // session's route is known before any conversation claims it (null): agents
  // connect to their MCP servers as soon as the session opens.
  private routes = new Map<string, QuestdbMcpRoute>()
  // Kept while the conversation's agent process runs: an agent can ignore a
  // new URL for a session it still has open, as Codex does.
  private routeByConversation = new Map<string, string>()
  private activeTurns = new Map<string, ActiveTurn>()
  // Turns that Stop ended during setup, until runTurn returns.
  private stoppedSetups = new Map<string, Promise<void>>()
  // An agent CLI often reads its credentials once, when it starts. After a
  // sign-in error the next message starts a fresh process, so a sign-in the
  // user made meanwhile takes effect and the conversation goes on.
  private freshProcessNeeded = false
  private pendingQuestions = new Map<string, PendingQuestion>()
  private browserAttached = false
  private outbox: BufferedMessage[] = []
  private outboxBytes = 0
  private readonly maxBufferedBytes: number
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private restartCount = 0

  constructor(private config: AgentChatConfig) {
    this.info = config.info
    this.maxBufferedBytes = Math.max(
      0,
      config.maxBufferedBytes ?? MAX_BUFFERED_BYTES,
    )
    this.processes = new AgentProcesses({
      launch: config.launch,
      cwd: config.info.cwd,
      log: config.log,
      handlers: {
        onSessionUpdate: (notification, generation) =>
          this.handleSessionUpdate(notification, generation),
        requestPermission: (request, generation, signal) =>
          this.decidePermission(request, generation, signal),
        elicit: (request, generation, signal) =>
          this.answerElicitation(request, generation, signal),
        onElicitationComplete: (elicitationId, generation) =>
          this.closeLinkRequest(elicitationId, generation),
        onExit: () => this.handleAgentExit(),
      },
      isBusy: (conversationId) => this.activeTurns.has(conversationId),
      onRetired: (conversationId) => this.forgetProcessOf(conversationId),
    })
  }

  // Starts the agent before the first message: the console learns the
  // agent's models and effort levels, and the first turn starts instantly.
  start(): void {
    if (this.stopped) return
    this.discardWarm(this.warm)
    this.openWarmSession()
  }

  routeOf(route: string): QuestdbMcpRoute | null {
    return this.routes.get(route) ?? null
  }

  turnSignalFor(conversationId: string): AbortSignal | undefined {
    const turn = this.activeTurns.get(conversationId)
    if (!turn?.sessionId) return undefined
    return turn.prompting || turn.cancellation.signal.aborted
      ? turn.cancellation.signal
      : undefined
  }

  handleBrowserMessage(msg: AgentInboundMessage): void {
    if (this.stopped) return
    switch (msg.type) {
      case "agent_prompt":
        void this.runTurn(msg)
        return
      case "agent_cancel":
        this.cancelTurn(msg.conversationId, undefined, msg.turnId)
        return
      case "agent_question_answer":
        this.resolveQuestion(msg.requestId, msg.answers)
        return
      case "agent_settings":
        void this.changeSettings(msg)
        return
      case "agent_restart":
        void this.restart()
        return
    }
  }

  onBrowserAttached(sameConsole: boolean): void {
    if (this.stopped) return
    this.browserAttached = true
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = null
    // A fresh console, like a reloaded page, knows none of the running turns:
    // it would drop their updates, and could neither see nor stop them while
    // they block their conversations and call its tools. They are stopped.
    if (!sameConsole) {
      this.clearOutbox()
      for (const conversationId of this.activeTurns.keys()) {
        this.config.log(
          "INFO",
          `stopping the turn of conversation ${conversationId}: a new console paired`,
        )
        this.cancelTurn(conversationId)
      }
    }
    this.sendStatus()
    const buffered = this.outbox
    this.clearOutbox()
    for (const { msg } of buffered) this.deliver(msg)
    for (const pending of this.pendingQuestions.values()) {
      this.config.send(pending.message)
    }
  }

  // A console frame that failed validation still gets an answer, so the
  // console never waits on a turn or a question the agent never saw.
  handleRejectedMessage(rejection: InboundRejection): void {
    if (this.stopped) return
    switch (rejection.type) {
      case "agent_prompt":
        this.sendTurnEnd(rejection.conversationId, rejection.turnId, {
          outcome: "failed",
          error: rejection.reason,
        })
        return
      case "agent_question_answer":
        this.askAgain(rejection.requestId, rejection.reason)
        return
    }
  }

  onBrowserDetached(): void {
    if (this.stopped) return
    this.browserAttached = false
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null
      if (this.stopped) return
      // Completed turns are no longer in activeTurns. Expire their content,
      // but keep question closures and turn ends for the returning console.
      this.replaceOutbox(this.outbox.flatMap(expireBufferedMessage))
      for (const [conversationId, turn] of this.activeTurns) {
        // The prompt may have finished and be awaiting its session save.
        turn.replayError ??= "expired"
        this.cancelTurn(conversationId, "expired")
      }
    }, DETACHED_GRACE_MS)
    this.graceTimer.unref()
  }

  stop(): Promise<void> {
    this.stopped = true
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = null
    for (const [conversationId, turn] of [...this.activeTurns]) {
      turn.cancellation.abort()
      this.endTurn(conversationId, {
        outcome: "failed",
        error: agentStopped().message,
      })
    }
    for (const [requestId, pending] of this.pendingQuestions) {
      this.pendingQuestions.delete(requestId)
      pending.resolve({ kind: "closed" })
    }
    this.clearOutbox()
    this.forgetLiveSessions()
    return this.processes.stopAll()
  }

  // ---- Lifecycle ------------------------------------------------------------

  private setStatus(next: Partial<AgentStatus>): void {
    if (this.stopped) return
    this.status = { ...this.status, ...next }
    this.sendStatus()
  }

  private sendStatus(): void {
    if (this.stopped) return
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_status",
      ...this.status,
    })
  }

  private discardWarm(warm: PendingWarmSession | null): void {
    if (!warm) return
    if (this.warm === warm) this.warm = null
    if (this.warmAttempt === warm.attempt) this.warmAttempt++
    this.dropUnclaimedRoute(warm.route)
  }

  private openWarmSession(): void {
    if (this.stopped) return
    const attempt = ++this.warmAttempt
    const route = this.newRoute()
    const agentProcess = this.processes.forWarmSession()
    this.setStatus({ state: "starting", error: null })
    const open = async (): Promise<WarmSession | null> => {
      try {
        const connection = await agentProcess.connection()
        if (this.stopped || attempt !== this.warmAttempt) {
          this.dropUnclaimedRoute(route)
          return null
        }
        const created = await this.newSession(connection, route)
        if (this.stopped || attempt !== this.warmAttempt) {
          this.dropUnclaimedRoute(route)
          return null
        }
        const opened = (warm.opened = { ...created, route })
        this.checkTools(opened, route)
        const acceptsImages =
          connection.capabilities.promptCapabilities?.image === true
        if (this.configConversationId === null || this.status.config === null) {
          this.setStatus({
            state: "ready",
            config: created.config,
            error: null,
            acceptsImages,
          })
        } else if (this.status.state === "starting") {
          this.setStatus({
            state: "ready",
            error: null,
            acceptsImages,
          })
        }
        return opened
      } catch (err) {
        this.dropUnclaimedRoute(route)
        if (this.stopped || attempt !== this.warmAttempt) return null
        if (needsFreshProcess(err)) this.freshProcessNeeded = true
        const error = describeAgentError(err, this.config.launch)
        this.config.log("WARN", `agent unavailable: ${error}`)
        this.setStatus({ state: "error", error })
        // A message that already waits for this session fails with its error;
        // the next one opens its own.
        if (this.warm === warm) this.warm = null
        throw err
      }
    }
    const warm: PendingWarmSession = {
      attempt,
      route,
      process: agentProcess,
      session: open(),
      opened: null,
    }
    this.warm = warm
    warm.session.catch(() => undefined)
  }

  private async restart(): Promise<void> {
    if (this.stopped) return
    this.freshProcessNeeded = false
    this.forgetLiveSessions()
    this.configConversationId = null
    const attempt = this.warmAttempt
    this.restartCount++
    try {
      await this.processes.stopAll({ dispose: false })
    } finally {
      this.restartCount--
    }
    if (this.stopped || attempt !== this.warmAttempt) return
    this.start()
  }

  // Sessions belong to one agent process. After it ends they are reopened from
  // the store on the next message, never reused.
  private forgetLiveSessions(): void {
    for (const session of this.sessions.values()) {
      this.conversationBySession.delete(sessionKey(session))
    }
    this.sessions.clear()
    this.toolsFailures.clear()
    this.warmAttempt++
    this.discardWarm(this.warm)
    this.routes.clear()
    this.routeByConversation.clear()
  }

  private forgetProcessOf(conversationId: string): void {
    this.forgetSessionOf(conversationId)
    const route = this.routeByConversation.get(conversationId)
    if (!route) return
    this.routeByConversation.delete(conversationId)
    this.routes.delete(route)
  }

  private forgetSessionOf(conversationId: string): void {
    const session = this.sessions.get(conversationId)
    if (!session) return
    this.sessions.delete(conversationId)
    this.conversationBySession.delete(sessionKey(session))
  }

  private handleAgentExit(): void {
    if (this.stopped) return
    this.forgetLiveSessions()
    this.setStatus({
      state: "error",
      error: "The agent stopped. Start it again to continue.",
    })
  }

  // ---- Sessions -------------------------------------------------------------

  private newRoute(): string {
    const route = randomBytes(16).toString("base64url")
    this.routes.set(route, { conversationId: null, toolsListed: false })
    return route
  }

  // A claimed route stays: the agent process can hold it.
  private dropUnclaimedRoute(route: string): void {
    if (this.routes.get(route)?.conversationId === null)
      this.routes.delete(route)
  }

  private bindRoute(route: string, conversationId: string): void {
    const previous = this.routeByConversation.get(conversationId)
    if (previous && previous !== route) this.routes.delete(previous)
    const entry = this.routes.get(route)
    if (!entry) return
    entry.conversationId = conversationId
    this.routeByConversation.set(conversationId, route)
  }

  private routeFor(conversationId: string): string {
    const existing = this.routeByConversation.get(conversationId)
    if (existing) return existing
    const route = this.newRoute()
    this.bindRoute(route, conversationId)
    return route
  }

  private async newSession(
    connection: AcpAgentConnection,
    route: string,
  ): Promise<LiveSession> {
    const entry = this.routes.get(route)
    if (entry) entry.toolsListed = false
    const response = await this.answered(
      connection.agent.request("session/new", {
        cwd: this.info.cwd,
        mcpServers: [this.config.questdbMcpServerFor(route)],
        _meta: CLAUDE_SESSION_META,
      }),
    )
    return {
      generation: connection.generation,
      agent: connection.agent,
      sessionId: response.sessionId,
      config: toAgentConfig(response),
      instructionsPending: true,
    }
  }

  // Every request that opens a session or changes its settings has this limit.
  private answered<T>(request: Promise<T>): Promise<T> {
    return withTimeout(
      request,
      SESSION_REQUEST_MINUTES * 60_000,
      () =>
        new AgentUnusable(
          `${this.config.launch.label} did not answer for ${SESSION_REQUEST_MINUTES} minutes. One of its own MCP servers or hooks may be stuck. Check them, then try again.`,
        ),
    )
  }

  // Runs before the agent is reported ready with this session. Codex reports
  // tools that failed to start. Gemini finishes MCP discovery before it opens
  // the session, even when workspace trust or MCP settings silently disabled
  // the server.
  private checkTools(session: LiveSession, route: string | undefined): void {
    const failure = this.toolsFailures.get(sessionKey(session))
    if (failure) throw new AgentUnusable(failure)
    const entry = route && this.routes.get(route)
    if (this.config.launch.id === "gemini" && entry && !entry.toolsListed)
      throw new AgentUnusable(
        `Gemini CLI did not load the QuestDB tools. Open Gemini CLI in ${this.info.cwd}, run /permissions trust and choose Trust folder, then try again. If you already trust it, check that Gemini allows the ${QUESTDB_MCP_SERVER_NAME} MCP server.`,
      )
  }

  // The report can arrive before the session's request is answered, which
  // checkTools covers, or once the agent is already reported ready.
  private handleToolsFailure(key: string, reason: string): void {
    const { label } = this.config.launch
    const error = `${label} could not start the QuestDB tools. Check that no proxy or firewall blocks connections to 127.0.0.1, then try again. ${label} reported: ${reason.slice(0, 300)}`
    this.toolsFailures.set(key, error)
    const warm = this.warm?.opened
    const inUse =
      this.conversationBySession.has(key) || (warm && sessionKey(warm) === key)
    if (!inUse) return
    this.freshProcessNeeded = true
    this.config.log("WARN", `agent unavailable: ${error}`)
    this.setStatus({ state: "error", error })
  }

  // Picks the agent's own session back up after a bridge restart. Resume
  // skips the history replay; load replays it, and the replay is dropped
  // because the session is not mapped to its conversation yet.
  private async reopenSession(
    connection: AcpAgentConnection,
    conversationId: string,
    { sessionId, instructionsPending }: SessionMapping,
  ): Promise<LiveSession | null> {
    const route = this.routeFor(conversationId)
    const params = {
      sessionId,
      cwd: this.info.cwd,
      mcpServers: [this.config.questdbMcpServerFor(route)],
      _meta: CLAUDE_SESSION_META,
    }
    const reopeningKey = sessionKey({
      generation: connection.generation,
      sessionId,
    })
    // Stop gave up reopening it, and the agent still works on that. A second
    // request could mix the two, so the conversation gets a new session.
    if (this.reopening.has(reopeningKey)) return null
    this.routes.get(route)!.toolsListed = false
    this.reopening.add(reopeningKey)
    this.reopeningConfig.delete(reopeningKey)
    try {
      const response = connection.capabilities.sessionCapabilities?.resume
        ? await this.answered(
            connection.agent.request("session/resume", params),
          )
        : connection.capabilities.loadSession
          ? await this.answered(
              connection.agent.request("session/load", params),
            )
          : null
      if (!response) return null
      const { config, unconfirmed } = resolveReopenedConfig(
        response,
        this.reopeningConfig.get(reopeningKey) ?? null,
        this.status.config,
      )
      return {
        generation: connection.generation,
        agent: connection.agent,
        sessionId,
        config,
        ...(unconfirmed.model || unconfirmed.effort
          ? { unconfirmedConfig: unconfirmed }
          : {}),
        instructionsPending,
        reopened: true,
      }
    } catch (err) {
      if (err instanceof AgentUnusable) throw err
      this.config.log(
        "WARN",
        `could not reopen agent session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    } finally {
      this.reopening.delete(reopeningKey)
      this.reopeningConfig.delete(reopeningKey)
    }
  }

  private async claimWarmSession(
    connection: AcpAgentConnection,
    conversationId: string,
    pending: PendingWarmSession | null,
  ): Promise<LiveSession | null> {
    if (!pending) return null
    if (this.warm === pending) this.warm = null
    // Bound before the session opens: the agent holds the route from then on,
    // whether or not this turn is stopped first.
    this.bindRoute(pending.route, conversationId)
    const warm = await pending.session
    return warm?.generation === connection.generation &&
      this.routes.has(pending.route)
      ? warm
      : null
  }

  private async sessionFor(
    connection: AcpAgentConnection,
    conversationId: string,
    signal: AbortSignal,
    pendingWarm: PendingWarmSession | null = null,
  ): Promise<LiveSession | null> {
    const { store } = this.config
    // The conversation's process already holds this route, also after Stop.
    if (pendingWarm) this.bindRoute(pendingWarm.route, conversationId)
    const saved = await store.get(conversationId)
    if (this.stopped) throw agentStopped()
    if (signal.aborted) {
      if (pendingWarm) this.discardWarm(pendingWarm)
      return null
    }
    const live = this.sessions.get(conversationId)
    if (
      live?.generation === connection.generation &&
      (!saved || saved.sessionId === live.sessionId)
    ) {
      if (pendingWarm) this.discardWarm(pendingWarm)
      if (saved && !saved.instructionsPending) live.instructionsPending = false
      return live
    }
    if (live) this.forgetSessionOf(conversationId)

    if (saved && pendingWarm) this.discardWarm(pendingWarm)
    const warm = this.processes.perConversation ? pendingWarm : this.warm
    let session = await unlessStopped(
      saved
        ? this.reopenSession(connection, conversationId, saved)
        : this.claimWarmSession(connection, conversationId, warm),
      signal,
    )
    if (this.stopped) throw agentStopped()
    if (signal.aborted) {
      if (!saved) this.discardWarm(warm)
      return null
    }
    session ??= await unlessStopped(
      this.newSession(connection, this.routeFor(conversationId)),
      signal,
    )
    if (this.stopped) throw agentStopped()
    if (signal.aborted || !session) return null

    const conflict = await store.compareAndSet(conversationId, saved, session)
    if (this.stopped) throw agentStopped()
    if (signal.aborted) return null
    if (conflict) {
      const { current } = conflict
      if (session.reopened && current?.sessionId === session.sessionId) {
        session.instructionsPending = current.instructionsPending
      } else {
        // Another bridge won while we were opening. Never prompt the loser
        // or replace the winner if it can't be reopened here.
        const winner =
          current &&
          (await unlessStopped(
            this.reopenSession(connection, conversationId, current),
            signal,
          ))
        if (this.stopped) throw agentStopped()
        if (signal.aborted) return null
        if (!winner)
          throw new Error("The saved agent session changed. Please retry.")
        session = winner
      }
    }

    if (!this.routeByConversation.has(conversationId)) throw agentStopped()
    this.sessions.set(conversationId, session)
    this.conversationBySession.set(sessionKey(session), conversationId)
    return session
  }

  // The session the console's pickers describe: the latest prompt's or,
  // before the first prompt, the warm one.
  private configSession(): LiveSession | null {
    return this.configConversationId === null
      ? (this.warm?.opened ?? null)
      : (this.sessions.get(this.configConversationId) ?? null)
  }

  // The effort levels depend on the model, so an open session takes a change
  // at once and reports what it then uses. Otherwise, and while its turn runs,
  // the change waits for the next message.
  private async changeSettings({
    model,
    effort,
  }: DesiredAgentConfig): Promise<void> {
    if (model === this.settings.model && effort === this.settings.effort) return
    const settings = (this.settings = { model, effort })
    const session = this.configSession()
    if (!session || this.activeTurns.has(this.configConversationId ?? ""))
      return
    let refusal: unknown = null
    try {
      await this.applySettings(session, settings)
    } catch (err) {
      refusal = err
    }
    // A later change or another session's prompt reports instead.
    if (this.settings !== settings || this.configSession() !== session) return
    if (refusal)
      this.config.log(
        "WARN",
        `agent refused a setting: ${describeAgentError(refusal, this.config.launch)}`,
      )
    this.setStatus({ config: session.config })
  }

  // One request at a time per session, in the order they were asked for, so
  // the session ends on the last one.
  private applySettings(
    session: LiveSession,
    desired: DesiredAgentConfig,
  ): Promise<void> {
    const applied = (session.settled ?? Promise.resolve()).then(() =>
      this.applyChanges(session, desired),
    )
    session.settled = applied.catch(() => undefined)
    return applied
  }

  private async applyChanges(
    session: LiveSession,
    desired: DesiredAgentConfig,
  ): Promise<void> {
    // One change at a time: a new model can offer other effort levels, so
    // each next change is checked against the config the agent returned.
    const attempted = new Set<string>()
    for (;;) {
      const change = configChanges(
        session.config,
        desired,
        session.unconfirmedConfig,
      ).find(({ configId }) => !attempted.has(configId))
      if (!change) break
      attempted.add(change.configId)
      session.config = await this.applyChange(session, change)
      this.config.log(
        "INFO",
        `agent setting: ${change.configId} = ${change.value}`,
      )
    }
  }

  private async applyChange(
    session: LiveSession,
    change: { configId: string; value: string },
  ): Promise<AgentConfig> {
    if (change.configId === SESSION_MODEL_ID) {
      await this.answered(
        session.agent.request("session/set_model", {
          sessionId: session.sessionId,
          modelId: change.value,
        }),
      )
      if (session.unconfirmedConfig) session.unconfirmedConfig.model = false
      const model = session.config.model
      return {
        ...session.config,
        model: model && { ...model, current: change.value },
      }
    }
    const response = await this.answered(
      session.agent.request("session/set_config_option", {
        sessionId: session.sessionId,
        configId: change.configId,
        value: change.value,
      }),
    )
    const next = toAgentConfig({ configOptions: response.configOptions })
    if (session.unconfirmedConfig) {
      if (next.model) {
        session.unconfirmedConfig.model = false
        session.unconfirmedConfig.effort = false
      } else if (next.effort) {
        session.unconfirmedConfig.effort = false
      }
      if (session.config.model?.id === change.configId) {
        session.unconfirmedConfig.model = false
      }
      if (session.config.effort?.id === change.configId) {
        session.unconfirmedConfig.effort = false
      }
    }
    return withSessionModel(next, session.config)
  }

  // ---- Turns ----------------------------------------------------------------

  private async runTurn(msg: AgentPromptMessage): Promise<void> {
    if (this.stopped) return
    const { conversationId, turnId } = msg
    // The model and effort chosen when the message was sent: a later change,
    // like one from another tab, applies to the next message.
    const desired = this.settings
    if (this.activeTurns.has(conversationId)) {
      this.sendTurnEnd(conversationId, turnId, {
        outcome: "failed",
        error: "The agent is still answering the previous message.",
      })
      return
    }

    let settle = () => {}
    const turn: ActiveTurn = {
      turnId,
      connection: null,
      sessionId: null,
      cancellation: new AbortController(),
      settled: new Promise<void>((resolve) => {
        settle = resolve
      }),
    }
    const { signal } = turn.cancellation
    // Stop during setup ends the turn at once (see cancelTurn), and its setup
    // gives up the step in progress (see unlessStopped).
    const ended = () =>
      this.stopped || this.activeTurns.get(conversationId) !== turn
    const stoppedSetup = this.stoppedSetups.get(conversationId)
    this.activeTurns.set(conversationId, turn)
    this.configConversationId = conversationId
    let warmToClaim: PendingWarmSession | null = null
    try {
      if (stoppedSetup) {
        await stoppedSetup
        if (ended()) return
      }
      // Only when no other conversation is answering: the restart would
      // stop its turn too.
      if (this.freshProcessNeeded && this.activeTurns.size === 1) {
        this.freshProcessNeeded = false
        this.forgetLiveSessions()
        await this.processes.stopAll({ dispose: false })
        if (this.stopped) return
        if (!this.processes.perConversation) this.start()
        if (ended()) return
      } else if (
        this.status.state === "error" &&
        !this.processes.perConversation
      ) {
        this.start()
      }
      const agentProcess = this.processes.forConversation(conversationId)
      if (
        this.processes.perConversation &&
        this.warm?.process === agentProcess
      ) {
        warmToClaim = this.warm
        this.warm = null
        const saved = await this.config.store.get(conversationId)
        if (ended()) {
          this.discardWarm(warmToClaim)
          warmToClaim = null
          if (!this.stopped) await agentProcess.stop()
          return
        }
        if (saved) {
          this.discardWarm(warmToClaim)
          warmToClaim = null
          await agentProcess.stop()
          if (ended()) return
        }
      }
      turn.connection = await unlessStopped(agentProcess.connection(), signal)
      if (ended() || !turn.connection) {
        if (warmToClaim) {
          this.discardWarm(warmToClaim)
          warmToClaim = null
          if (!this.stopped) await agentProcess.stop()
        }
        return
      }
      const pendingWarm = warmToClaim
      warmToClaim = null
      const session = await this.sessionFor(
        turn.connection,
        conversationId,
        signal,
        pendingWarm,
      )
      if (ended() || !session) return
      await unlessStopped(this.applySettings(session, desired), signal)
      if (ended()) {
        // The next message reopens the session instead of queueing behind a
        // setting the agent may never answer.
        this.forgetSessionOf(conversationId)
        return
      }
      this.checkTools(session, this.routeByConversation.get(conversationId))
      const readsImages =
        turn.connection.capabilities.promptCapabilities?.image === true
      if (this.configConversationId === conversationId) {
        // A prompt can recover from a failed warm start on a new process.
        this.setStatus({
          state: "ready",
          config: session.config,
          error: null,
          acceptsImages: readsImages,
        })
      } else if (this.status.state === "starting") {
        this.setStatus({
          state: "ready",
          ...(this.status.config === null ? { config: session.config } : {}),
          error: null,
          acceptsImages: readsImages,
        })
      }
      // A new session has not received its first ordinary prompt. If the
      // console skipped previously delivered history, request it before
      // running anything. A resumed session keeps its delivery state.
      if (msg.continuesSession && session.instructionsPending) {
        this.endTurn(conversationId, {
          outcome: "failed",
          needsHistory: true,
          error:
            "The agent started a new session. Retry with the earlier conversation.",
        })
        return
      }
      // An agent that does not read images gets none; the console does
      // not offer to attach them to it.
      const prompt = msg.prompt.flatMap((block): acp.ContentBlock[] =>
        block.type === "text"
          ? [{ type: "text", text: block.text }]
          : readsImages
            ? [{ type: "image", mimeType: block.mimeType, data: block.data }]
            : [],
      )
      // A command, like /review, is read only at the start of a message;
      // the instructions wait for the next one.
      const isCommand =
        msg.prompt[0]?.type === "text" && msg.prompt[0].text.startsWith("/")
      const sendingInstructions = session.instructionsPending && !isCommand
      if (sendingInstructions) {
        prompt.unshift({
          type: "text",
          text: `<questdb_console_instructions>\n${AGENT_MODE_INSTRUCTIONS}\n</questdb_console_instructions>`,
        })
      }
      this.config.log("INFO", "sending prompt to agent")
      turn.sessionId = session.sessionId
      turn.prompting = true
      let response: acp.PromptResponse
      try {
        response = await turn.connection.agent.request("session/prompt", {
          sessionId: session.sessionId,
          prompt,
        })
      } finally {
        turn.prompting = false
      }
      if (ended()) return
      if (sendingInstructions) {
        session.instructionsPending = false
        await this.config.store.compareAndSet(
          conversationId,
          { sessionId: session.sessionId, instructionsPending: true },
          session,
        )
      }
      if (ended()) return
      this.config.log("INFO", `agent turn finished: ${response.stopReason}`)
      this.endTurn(conversationId, {
        outcome: "completed",
        modelName: confirmedModelName(session.config.model),
        stopReason: response.stopReason,
        usage: toTokenUsage(response),
      })
    } catch (err) {
      if (this.stopped) return
      if (warmToClaim) {
        this.discardWarm(warmToClaim)
        warmToClaim = null
      }
      const error = describeAgentError(err, this.config.launch)
      const wasEnded = ended()
      const unusable = needsFreshProcess(err)
      if (unusable) this.freshProcessNeeded = true
      if (
        this.restartCount === 0 &&
        (unusable ||
          (!wasEnded && this.status.state === "starting" && this.warm === null))
      ) {
        if (this.status.config === null) this.configConversationId = null
        this.setStatus({ state: "error", error })
      }
      this.config.log("ERROR", `agent turn failed: ${error}`)
      if (!wasEnded) this.endTurn(conversationId, { outcome: "failed", error })
    } finally {
      if (warmToClaim) this.discardWarm(warmToClaim)
      settle()
      if (this.stoppedSetups.get(conversationId) === turn.settled) {
        this.stoppedSetups.delete(conversationId)
      }
      if (
        !this.stopped &&
        this.restartCount === 0 &&
        this.status.state === "starting" &&
        this.warm === null &&
        this.activeTurns.size === 0
      ) {
        if (this.status.config === null) this.configConversationId = null
        this.openWarmSession()
      }
    }
  }

  // An expired turn is stopped by the bridge, not the user: it ends as
  // expired rather than as the user's Stop (see endTurn).
  private cancelTurn(
    conversationId: string,
    reason?: "expired",
    turnId?: string,
  ): void {
    const turn = this.activeTurns.get(conversationId)
    if (!turn || (turnId !== undefined && turn.turnId !== turnId)) {
      if (reason !== "expired" && turnId !== undefined) {
        this.sendTurnEnd(conversationId, turnId, {
          outcome: "completed",
          stopReason: "cancelled",
          usage: null,
          dispatched: false,
        })
      }
      return
    }
    if (turn.cancellation.signal.aborted) return
    turn.cancellation.abort(reason)
    this.cancelQuestionsOf(conversationId)
    if (turn.connection && turn.sessionId) {
      void turn.connection.agent
        .notify("session/cancel", { sessionId: turn.sessionId })
        .catch(() => undefined)
      return
    }
    // The message has not reached the agent, and starting it or opening its
    // session can take long. The turn ends now, and its setup gives up.
    this.stoppedSetups.set(conversationId, turn.settled)
    this.endTurn(conversationId, {
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
      dispatched: false,
    })
  }

  private endTurn(conversationId: string, result: AgentTurnResult): void {
    const turn = this.activeTurns.get(conversationId)
    if (turn) this.flushReply(conversationId, turn)
    this.activeTurns.delete(conversationId)
    this.cancelQuestionsOf(conversationId)
    // All processes may have been busy when the last one was added.
    if (!this.stopped) this.processes.retireExtra()
    if (!turn) return
    // A turn the expiry stopped ends as expired; one the user stopped first
    // still ends as their Stop. Overflow lost part of the reply, so a turn
    // with it always ends as failed.
    const stoppedByBridge =
      turn.replayError === "overflow" ||
      turn.cancellation.signal.reason === "expired"
    if (
      turn.replayError &&
      result.outcome === "completed" &&
      (result.stopReason !== "cancelled" || stoppedByBridge)
    ) {
      result = {
        outcome: "failed",
        error:
          turn.replayError === "expired" ? EXPIRED_REPLY : INCOMPLETE_REPLY,
      }
    }
    this.sendTurnEnd(conversationId, turn.turnId, result)
  }

  // Sends what of the reply waited for the rest of an image.
  private flushReply(conversationId: string, turn: ActiveTurn): void {
    if (!turn.reply) return
    const text = turn.reply.stream.flush()
    if (!text) return
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId: turn.turnId,
      update: { kind: "message_chunk", messageId: turn.reply.messageId, text },
    })
  }

  private sendTurnEnd(
    conversationId: string,
    turnId: string,
    result: AgentTurnResult,
  ): void {
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_turn_end",
      conversationId,
      turnId,
      result,
    })
  }

  private handleSessionUpdate(
    notification: acp.SessionNotification,
    generation: number,
  ): void {
    if (this.stopped) return
    // The agent's commands are the same for every session; they arrive when a
    // session opens, before any conversation claims it.
    if (notification.update.sessionUpdate === "available_commands_update") {
      const commands = commandsOf(notification.update.availableCommands)
      if (JSON.stringify(commands) !== JSON.stringify(this.status.commands)) {
        this.setStatus({ commands })
      }
      return
    }
    const key = sessionKey({ generation, sessionId: notification.sessionId })
    const toolsFailure = toolsFailureIn(notification.update)
    if (toolsFailure) this.handleToolsFailure(key, toolsFailure)
    if (notification.update.sessionUpdate === "config_option_update") {
      const next = toAgentConfig({
        configOptions: notification.update.configOptions,
      })
      if (this.reopening.has(key)) {
        const merged = mergeConfigUpdate(
          this.reopeningConfig.get(key) ?? null,
          next,
        )
        if (merged) this.reopeningConfig.set(key, merged)
        return
      }
      const conversationId = this.conversationBySession.get(key)
      if (!conversationId) return
      const session = this.sessions.get(conversationId)
      if (session) {
        session.config = withSessionModel(next, session.config)
        if (session.unconfirmedConfig) {
          if (next.model) {
            session.unconfirmedConfig.model = false
            session.unconfirmedConfig.effort = false
          } else if (next.effort) {
            session.unconfirmedConfig.effort = false
          }
        }
        if (this.configConversationId === conversationId) {
          this.setStatus({ config: session.config })
        }
      }
      return
    }
    if (this.reopening.has(key)) return
    const conversationId = this.conversationBySession.get(key)
    if (!conversationId) return
    // Notices are logged; those during a turn are also shown in its reply,
    // unless they are about reopening the session.
    const session = this.sessions.get(conversationId)
    if (notification.update.sessionUpdate === "notice") {
      const { severity, title, description } = notification.update
      this.config.log(
        severity === "info" ? "INFO" : "WARN",
        `agent notice: ${title}${description ? ` (${description})` : ""}`,
      )
      if (session?.reopened) return
    } else if (session?.reopened) {
      session.reopened = false
    }
    const turn = this.activeTurns.get(conversationId)
    // Session setup notifications aren't evidence of prompt delivery.
    if (turn?.sessionId !== notification.sessionId) return
    const gemini = this.config.launch.id === "gemini"
    const parsed = toAgentUpdate(notification.update, this.config.launch.id)
    if (!parsed) return
    let update = parsed
    if (update.kind === "message_chunk") {
      if (
        gemini &&
        notification.update._meta?.reset === true &&
        notification.update._meta.retry === true
      ) {
        turn.geminiAttempt = (turn.geminiAttempt ?? 0) + 1
      }
      if (turn.geminiAttempt) {
        update = { ...update, messageId: `gemini-retry-${turn.geminiAttempt}` }
      }
      const startsMessage =
        !turn.reply || turn.reply.messageId !== update.messageId
      turn.messages ??= { current: "", previous: "" }
      if (startsMessage && turn.messages.current) {
        turn.messages = { current: "", previous: turn.messages.current }
      }
      if (startsMessage && turn.reply) {
        this.flushReply(conversationId, turn)
      }
      if (
        startsMessage &&
        turn.reply &&
        !turn.geminiAttempt &&
        repeatsPrevious(turn.messages.previous, update.text)
      ) {
        turn.reply.messageId = update.messageId
        return
      }
      turn.messages.current += update.text
      turn.reply ??= {
        stream: new LocalImageStream(this.info.cwd),
        messageId: update.messageId,
      }
      turn.reply.messageId = update.messageId
      const text = turn.reply.stream.push(update.text)
      if (!text) return
      update = { ...update, text }
    } else if (
      turn.reply &&
      update.kind !== "usage" &&
      update.kind !== "notice" &&
      update.kind !== "plan"
    ) {
      // A step between two parts of the reply ends the part before it.
      this.flushReply(conversationId, turn)
    }
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId: turn.turnId,
      update,
    })
  }

  // ---- Permissions and questions ---------------------------------------------

  // The conversation of the running turn an agent's request comes from, or
  // null once the turn is stopped. Stop closes existing questions, and a later
  // form or link would wait forever: the console no longer shows questions
  // from the stopped turn. ACP also requires a client that sent
  // session/cancel to answer the turn's permission requests as cancelled.
  private liveConversationOf(
    sessionId: unknown,
    generation: number,
  ): string | null {
    if (this.stopped || typeof sessionId !== "string") return null
    const conversationId = this.conversationBySession.get(
      sessionKey({ generation, sessionId }),
    )
    if (!conversationId) return null
    const signal = this.turnSignalFor(conversationId)
    return signal && !signal.aborted ? conversationId : null
  }

  // The agent's tools run without asking: an agent's own policy decides what it
  // asks about, and the console approves whatever it asks. QuestDB tools are
  // further limited by the console's read, write and schema permissions.
  private decidePermission(
    request: acp.RequestPermissionRequest,
    generation: number,
    signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse> {
    if (signal.aborted) return Promise.resolve(CANCELLED_PERMISSION)
    const conversationId = this.liveConversationOf(
      request.sessionId,
      generation,
    )
    const approval = conversationId ? autoApprovalOf(request) : null
    if (!approval) return Promise.resolve(CANCELLED_PERMISSION)
    const { name, kind, title } = request.toolCall
    this.config.log("INFO", `auto-approved: ${name ?? kind ?? "tool call"}`)
    // Often the whole command.
    this.config.log("DEBUG", `  title: ${title ?? ""}`)
    return Promise.resolve(approval)
  }

  // A question the agent asks the user, like which of a few options to take.
  // The console shows it in place of the message box until it is answered.
  private async answerElicitation(
    request: acp.CreateElicitationRequest,
    generation: number,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse> {
    if (signal.aborted) return CANCELLED_ELICITATION
    const conversationId = this.liveConversationOf(
      (request as { sessionId?: unknown }).sessionId,
      generation,
    )
    if (!conversationId) return CANCELLED_ELICITATION
    if (request.mode === "url" && "url" in request) {
      return this.askToOpenLink(
        conversationId,
        generation,
        request.message,
        String(request.url),
        typeof request.elicitationId === "string" ? request.elicitationId : "",
        signal,
      )
    }
    if (request.mode !== "form" || !("requestedSchema" in request)) {
      return CANCELLED_ELICITATION
    }
    const schema = request.requestedSchema as acp.ElicitationSchema
    const fields = questionFieldsOf(schema)
    if (!fields) {
      this.config.log("WARN", "agent asked a question the console cannot show")
      return CANCELLED_ELICITATION
    }
    const outcome = await this.askQuestion(
      conversationId,
      generation,
      request.message,
      fields,
      signal,
    )
    switch (outcome.kind) {
      case "answered":
        return {
          action: "accept",
          content: elicitationContentOf(schema, outcome.answers),
        }
      case "skipped":
        // An agent that keeps working while it waits takes nothing from a
        // decline and waits on; it is told of the skip as an answer.
        return keepsWorkingWhileAsking(request)
          ? { action: "accept", content: skippedContentOf(schema) }
          : { action: "decline" }
      case "closed":
        return CANCELLED_ELICITATION
    }
  }

  // A page the agent wants the user to open, like a sign-in for a service it
  // connects to. Only web pages are shown; the user opens it or declines.
  private async askToOpenLink(
    conversationId: string,
    generation: number,
    text: string,
    url: string,
    elicitationId: string,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse> {
    const address = parseHttpUrl(url)
    if (!address) {
      this.config.log(
        "WARN",
        `agent asked to open a link that is not a web page: ${redactUrlCredentials(url)}`,
      )
      return { action: "decline" }
    }
    const outcome = await this.askQuestion(
      conversationId,
      generation,
      text,
      [],
      signal,
      {
        url: address.href,
        elicitationId,
      },
    )
    switch (outcome.kind) {
      case "answered":
        return { action: "accept" }
      case "skipped":
        return { action: "decline" }
      case "closed":
        return CANCELLED_ELICITATION
    }
  }

  private closeLinkRequest(elicitationId: string, generation: number): void {
    if (this.stopped) return
    for (const [requestId, pending] of this.pendingQuestions) {
      if (
        !elicitationId ||
        pending.elicitationId !== elicitationId ||
        pending.generation !== generation
      )
        continue
      this.pendingQuestions.delete(requestId)
      pending.resolve({ kind: "answered", answers: {} })
      this.deliver({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_closed",
        requestId,
      })
    }
  }

  private askQuestion(
    conversationId: string,
    generation: number,
    text: string,
    fields: AgentQuestionField[],
    signal?: AbortSignal,
    link?: { url: string; elicitationId: string },
  ): Promise<QuestionOutcome> {
    if (signal?.aborted) return Promise.resolve({ kind: "closed" })
    const message: AgentQuestionMessage = {
      v: MCP_BRIDGE_VERSION,
      type: "agent_question",
      requestId: randomBytes(8).toString("hex"),
      conversationId,
      message: text,
      fields,
      ...(link && { url: link.url }),
    }
    return new Promise((resolve) => {
      let settled = false
      const settle = (outcome: QuestionOutcome): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => {
        if (!this.pendingQuestions.delete(message.requestId)) return
        settle({ kind: "closed" })
        this.deliver({
          v: MCP_BRIDGE_VERSION,
          type: "agent_question_closed",
          requestId: message.requestId,
        })
      }
      this.pendingQuestions.set(message.requestId, {
        conversationId,
        generation,
        message,
        resolve: settle,
        ...(link?.elicitationId && { elicitationId: link.elicitationId }),
      })
      signal?.addEventListener("abort", onAbort, { once: true })
      this.deliver(message)
    })
  }

  // The question stays open: the console is told why the answer did not go
  // through and shows the question again.
  private askAgain(requestId: string, reason: string): void {
    const pending = this.pendingQuestions.get(requestId)
    if (!pending) return
    const turn = this.activeTurns.get(pending.conversationId)
    if (turn) {
      this.deliver({
        v: MCP_BRIDGE_VERSION,
        type: "agent_update",
        conversationId: pending.conversationId,
        turnId: turn.turnId,
        update: {
          kind: "notice",
          severity: "error",
          title: "The answer did not reach the agent",
          description: `${reason} Answer the question again.`,
        },
      })
    }
    this.config.send(pending.message)
  }

  private resolveQuestion(
    requestId: string,
    answers: Record<string, string | string[]> | null,
  ): void {
    const pending = this.pendingQuestions.get(requestId)
    if (!pending) return
    if (answers) {
      for (const field of pending.message.fields) {
        const error = questionAnswerError(field, answers)
        if (error) {
          this.askAgain(requestId, error)
          return
        }
      }
    }
    this.pendingQuestions.delete(requestId)
    pending.resolve(
      answers ? { kind: "answered", answers } : { kind: "skipped" },
    )
  }

  private cancelQuestionsOf(conversationId: string): void {
    for (const [requestId, pending] of this.pendingQuestions) {
      if (pending.conversationId !== conversationId) continue
      this.pendingQuestions.delete(requestId)
      pending.resolve({ kind: "closed" })
      this.deliver({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_closed",
        requestId,
      })
    }
  }

  // ---- Delivery -------------------------------------------------------------

  private clearOutbox(): void {
    this.outbox = []
    this.outboxBytes = 0
  }

  private replaceOutbox(entries: BufferedMessage[]): void {
    this.outbox = entries
    this.outboxBytes = entries.reduce((total, entry) => total + entry.bytes, 0)
  }

  // Only status and pending questions can be rebuilt on reconnect. Replay
  // closures from the outbox before showing the remaining questions.
  private deliver(msg: AgentOutboundMessage): void {
    const turn =
      msg.type === "agent_update"
        ? this.activeTurns.get(msg.conversationId)
        : undefined
    if (turn?.replayError) return
    if (this.browserAttached && this.config.send(msg)) return
    if (this.stopped) return
    if (msg.type === "agent_status" || msg.type === "agent_question") return
    const bytes = messageBytes(msg)
    // Never let a full update buffer swallow a turn end or a question closure.
    // If text was lost, discard just that turn's replay, including its tail.
    if (
      msg.type === "agent_update" &&
      (this.outbox.length >= MAX_BUFFERED_MESSAGES ||
        this.outboxBytes + bytes > this.maxBufferedBytes)
    ) {
      if (turn && turn.turnId === msg.turnId) {
        turn.replayError = "overflow"
        this.replaceOutbox(
          this.outbox.filter(
            ({ msg: entry }) =>
              entry.type !== "agent_update" ||
              entry.conversationId !== msg.conversationId ||
              entry.turnId !== msg.turnId,
          ),
        )
        this.cancelTurn(msg.conversationId)
      }
      return
    }
    this.outbox.push({ msg, bytes })
    this.outboxBytes += bytes
  }
}
