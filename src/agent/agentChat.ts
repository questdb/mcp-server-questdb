import { randomBytes } from "node:crypto"
import type * as acp from "@agentclientprotocol/sdk"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { redactUrlCredentials } from "../consoleOrigin.js"
import {
  redactKnownSecrets,
  SecretRedactionStream,
} from "../redactSecrets.js"
import { TURN_ENDED, type AgentChannel } from "../bridgeSession.js"
import type {
  AgentCommand,
  AgentConfig,
  AgentInboundMessage,
  AgentInfo,
  AgentOutboundMessage,
  AgentQuestionField,
  AgentQuestionMessage,
  AgentPromptMessage,
  AgentResume,
  AgentState,
  AgentTurnResult,
  AgentUpdate,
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
  withoutCurrent,
  type DesiredAgentConfig,
  type UnconfirmedAgentConfig,
} from "./agentConfig.js"
import { AgentProcesses } from "./agentProcesses.js"
import { EXPIRED_REPLY, INCOMPLETE_REPLY, KeptFrames } from "./keptFrames.js"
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
  showable,
  toolsFailureIn,
} from "./agentErrors.js"
import type { AgentLaunch } from "./agentPresets.js"
import {
  sameSessionMapping,
  type AgentSessionStore,
  type SessionMapping,
} from "./agentSessionStore.js"
import { parseHttpUrl } from "./agentContent.js"
import { autoApprovalOf, canChangeMachine } from "./agentPermissions.js"
import {
  elicitationContentOf,
  questionFieldsOf,
  skippedContentOf,
} from "./agentQuestions.js"
import { toAgentUpdate, toTokenUsage } from "./agentUpdates.js"

// How long a running turn survives a browser disconnect (sleep, reload). Its
// updates are buffered and delivered when the console reconnects.
export const DETACHED_GRACE_MS = 30_000
// How long the agent has to end a stopped message. The Claude adapter can take
// 30 seconds for it.
export const STOP_LIMIT_MS = 35_000
// Agents hold a session request while their own MCP servers and startup hooks
// start. Gemini CLI gives a server 10 minutes and Claude Code a hook as long,
// so this only ends a request that would never be answered.
const SESSION_REQUEST_MINUTES = 11
// How long after its start a message still waits for a request that a stopped
// message left behind.
const LEFTOVER_REQUEST_MS = 30_000
// Each configuration lists all of the agent's models, and every status has
// those of this many conversations.
const MAX_REPORTED_CONVERSATIONS = 10

export const MISSING_TOOLS_HINT =
  "Check its tool allowlist or remove any conflicting QuestDB configuration, then run connect again."

// For a message the agent never got.
const STOPPED_BEFORE_SENT: AgentTurnResult = {
  outcome: "completed",
  stopReason: "cancelled",
  usage: null,
  dispatched: false,
}

const CANCELLED_PERMISSION: acp.RequestPermissionResponse = {
  outcome: { outcome: "cancelled" },
}

const CLAUDE_SESSION_META = {
  claudeCode: {
    options: { allowedTools: [`mcp__${QUESTDB_MCP_SERVER_NAME}`] },
  },
}

type AgentChatConfig = {
  info: AgentInfo
  launch: AgentLaunch
  questdbMcpServerFor: (route: string) => acp.McpServer
  store: AgentSessionStore
  send: (msg: AgentOutboundMessage) => boolean
  log: Log
  // Active bridge tokens and inherited provider keys redacted across stderr,
  // errors, notices, questions, and all outbound chat updates.
  secrets?: readonly string[]
  maxBufferedBytes?: number
}

// A request the agent has not answered, and how to stop waiting for it.
type HeldRequest = {
  since: number
  giveUp: () => void
  limited: boolean
  timer?: ReturnType<typeof setTimeout>
}

// Work the agent does for a conversation or a session, one request at a time.
// When the message that waits for it is stopped it goes on, unless nothing is
// lost, and the next message waits for the same work.
type SharedWork = {
  request?: HeldRequest
  // Whether a message that waited for it was stopped.
  stopped?: boolean
  // Active messages currently waiting for this work.
  waiters?: number
}

// Moves a session to the settings it was last asked to take. A later pick only
// changes where it is going, so it never works through earlier ones.
type SettingsChange = SharedWork & {
  done: Promise<void>
  // Whether it was asked for again after the running request was sent. An
  // error of that request then only fails those who asked before.
  askedAgain?: boolean
}

const sameSettings = (
  a: DesiredAgentConfig | undefined,
  b: DesiredAgentConfig,
): boolean => a?.model === b.model && a?.effort === b.effort

type LiveSession = {
  generation: number
  agent: acp.ClientContext
  readsImages: boolean
  sessionId: string
  config: AgentConfig
  // The settings it was last asked to take.
  wanted?: DesiredAgentConfig
  // Set while the agent works on its settings.
  changing?: SettingsChange
  // Settings whose value on this session the agent has not confirmed: taken
  // only from the fallback catalog on reopen, or given up on.
  unconfirmedConfig?: UnconfirmedAgentConfig
  // The first non-command prompt carries the Console instructions for
  // agents that do not read the MCP server's own instructions.
  instructionsPending: boolean
  // Whether it got what the chat told this agent before (see SessionMapping).
  hasHistory?: boolean
  // As the agent opened it. The effort can depend on the models a session had
  // before, so only the first change shows what a new session would use.
  asOpened?: boolean
  // Reopened, and the agent has not started to reply yet. Its notices until
  // then are about the reopening, like Codex's warning that the session was
  // recorded with another model before the console's model applies.
  reopened?: boolean
  // Last mapping confirmed on disk for this conversation. Stays at the last
  // committed value across transient store failures so a later transition heals it.
  persisted?: SessionMapping
  // Serializes writes for this live session so a fast turn reads the outcome
  // of an earlier unawaited persistence step before comparing against disk.
  persisting?: Promise<void>
}

const sessionMappingOf = ({
  sessionId,
  instructionsPending,
  hasHistory,
}: Pick<
  LiveSession,
  "sessionId" | "instructionsPending" | "hasHistory"
>): SessionMapping => ({
  sessionId,
  instructionsPending,
  ...(instructionsPending && hasHistory ? { hasHistory: true } : {}),
})

const readsImages = ({ capabilities }: AcpAgentConnection): boolean =>
  capabilities.promptCapabilities?.image === true

type WarmSession = LiveSession & { route: string }

type PendingWarmSession = {
  route: string
  process: AcpAgentProcess
  session: Promise<WarmSession>
  // The session once it is open.
  opened: WarmSession | null
  discarded?: boolean
}

// The search for a conversation's session: the open one, the saved one
// reopened, or a new one.
type SessionOpening = SharedWork & {
  session: Promise<LiveSession>
  // Set while a chat without a session waits for its first. It has nothing to
  // lose, so Stop gives this up, with the process that opens it if that came
  // with the warm session.
  forNewChat?: {
    ownsProcess: boolean
    warm: PendingWarmSession | null
    route: string | null
  }
}

type ActiveTurn = {
  turnId: string
  // Set once the message is sent to the agent.
  session: LiveSession | null
  prompting?: boolean
  cancellation: AbortController
  // Ends the turn when the agent does not (see endOverdueTurn).
  stopTimer?: ReturnType<typeof setTimeout>
  // The chat's next message, sent while the agent still ends this stopped one.
  // It takes over once this turn has ended (see endTurn).
  next?: ActiveTurn
  // Gemini starts a new message when it retries an interrupted stream.
  geminiAttempt?: number
  replayError?: "expired" | "overflow"
  // The reply, with secrets scrubbed and local images written in.
  reply?: {
    stream: LocalImageStream
    redactor: SecretRedactionStream
    messageId: string | null
  }
  thoughtRedactor?: SecretRedactionStream
  // The text of the message being sent, and of the one before it if the page
  // shows nothing between them.
  messages?: { current: string; previous: string }
  // The tool calls the console shows as running.
  openToolCalls: Set<string>
  // Those the console was told of from a permission request. The agent can
  // still announce them itself.
  requestedToolCalls: Set<string>
  // Approved requests about calls that the console was not told of.
  unshownRequests: Map<string, acp.RequestPermissionRequest>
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

// Whether a message's first piece is the whole of the message right before it,
// sent again. Codex sends a /review's findings twice: once as the review's output,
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

const containsKnownSecret = (
  value: string,
  secrets?: readonly string[],
): boolean => redactKnownSecrets(value, secrets) !== value

const sanitizeQuestionFields = (
  fields: AgentQuestionField[],
  secrets?: readonly string[],
): AgentQuestionField[] | null => {
  if (!secrets || secrets.length === 0) return fields
  const sanitized: AgentQuestionField[] = []
  for (const field of fields) {
    if (containsKnownSecret(field.id, secrets)) return null
    if (field.kind === "choice") {
      if (
        field.otherFieldId &&
        containsKnownSecret(field.otherFieldId, secrets)
      ) {
        return null
      }
      const options = []
      for (const option of field.options) {
        if (containsKnownSecret(option.value, secrets)) return null
        options.push({
          ...option,
          label: redactKnownSecrets(option.label, secrets),
          description:
            option.description === null
              ? null
              : redactKnownSecrets(option.description, secrets),
        })
      }
      sanitized.push({
        ...field,
        title:
          field.title === null
            ? null
            : redactKnownSecrets(field.title, secrets),
        prompt:
          field.prompt === null
            ? null
            : redactKnownSecrets(field.prompt, secrets),
        options,
      })
    } else {
      sanitized.push({
        ...field,
        title:
          field.title === null
            ? null
            : redactKnownSecrets(field.title, secrets),
        prompt:
          field.prompt === null
            ? null
            : redactKnownSecrets(field.prompt, secrets),
      })
    }
  }
  return sanitized
}

const CANCELLED_ELICITATION: acp.CreateElicitationResponse = {
  action: "cancel",
}

const giveUpWhenOld = ({ since, giveUp }: HeldRequest) =>
  setTimeout(giveUp, Math.max(0, since + LEFTOVER_REQUEST_MS - Date.now()))

const syncGiveUpTimer = (work: SharedWork): void => {
  const { request } = work
  if (!request) return
  if (request.limited && (work.waiters ?? 0) > 0) {
    request.timer ??= giveUpWhenOld(request)
  } else if (request.timer) {
    clearTimeout(request.timer)
    request.timer = undefined
  }
}

// The agent's answer to a request of this work, or null once it is given up:
// by a message that finds it left behind, or by itself while a message waits
// and `limited`.
const answerTo = async <T>(
  work: SharedWork,
  answer: Promise<T>,
  limited = false,
): Promise<T | null> => {
  let giveUp = () => {}
  const givenUp = new Promise<null>((resolve) => {
    giveUp = () => resolve(null)
  })
  const request: HeldRequest = { since: Date.now(), giveUp, limited }
  work.request = request
  syncGiveUpTimer(work)
  try {
    return await Promise.race([answer, givenUp])
  } finally {
    clearTimeout(request.timer)
    request.timer = undefined
    work.request = undefined
  }
}

const unanswered = () => new Promise<never>(() => {})

// What a message waits for before it is sent, or null once it is stopped. An
// agent that never answers what a stopped message left behind cannot block
// the conversation.
const unlessStopped = async <T>(
  work: SharedWork,
  result: Promise<T>,
  signal: AbortSignal,
): Promise<T | null> => {
  if (signal.aborted) {
    work.stopped = true
    return null
  }
  work.waiters = (work.waiters ?? 0) + 1
  if (work.stopped && work.request) work.request.limited = true
  syncGiveUpTimer(work)
  let onStop = () => {}
  const stop = new Promise<null>((resolve) => {
    onStop = () => {
      work.stopped = true
      resolve(null)
    }
    signal.addEventListener("abort", onStop, { once: true })
  })
  try {
    return await Promise.race([result, stop])
  } finally {
    work.waiters--
    syncGiveUpTimer(work)
    signal.removeEventListener("abort", onStop)
  }
}

// Whether the agent has its QuestDB tools: "listed" once it asked for them,
// "failed" when it reported that they did not start, "missing" when it answered
// a message without asking for them. A problem stays until it asks for them,
// stops by itself or the user starts it again.
export type AgentToolsState = "unknown" | "listed" | "failed" | "missing"

// How the last message ended. The answer to a command does not count: an agent
// can give one while it is signed out. An answer is forgotten when the agent is
// started again, a failure only once a message is answered.
export type LastMessage = "answered" | "failed" | null

type AgentStatus = {
  state: AgentState
  error: string | null
  commands: AgentCommand[]
  acceptsImages: boolean
}

// What the console shows of the agent's commands. The bounds keep a long
// list from an agent within what the console reads. The agent only knows a
// command by its full name, so one with a longer name is left out, not cut.
const MAX_COMMANDS = 100
const MAX_COMMAND_NAME_CHARS = 256
const commandsOf = (available: acp.AvailableCommand[]): AgentCommand[] =>
  available
    .filter(({ name }) => name.length <= MAX_COMMAND_NAME_CHARS)
    .slice(0, MAX_COMMANDS)
    .map((command) => ({
      name: command.name,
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
    error: null,
    commands: [],
    acceptsImages: false,
  }
  private settings: DesiredAgentConfig = { model: null, effort: null }
  // What the agent reported for its newest session, and for the last one it
  // reopened, before it took any of the console's settings.
  private newSessionReport: AgentConfig | null = null
  private reopenedReport: AgentConfig | null = null
  // The effort of a session that opened on a model or switched to it as its
  // first change. Later, it can depend on the models before, so that only tells
  // the levels.
  private effortByModel = new Map<string | null, AgentConfig["effort"]>()
  private warm: PendingWarmSession | null = null
  private warmAttempt = 0
  private needsWarmAfterRestart = false
  // Most recently used last.
  private sessions = new Map<string, LiveSession>()
  // Keyed by sessionKey(): session ids are only unique within one process.
  private conversationBySession = new Map<string, string>()
  // Sessions the agent has not finished reopening, also given up. The history
  // session/load replays must not reach the console as a live reply.
  private reopening = new Set<string>()
  // Config option updates emitted while reopening a session, merged once
  // session/resume or session/load resolves.
  private reopeningConfig = new Map<string, AgentConfig>()
  // Why the agent could not start a session's QuestDB tools, by sessionKey().
  private toolsFailures = new Map<string, string>()
  private toolsProblem: "failed" | "missing" | null = null
  lastMessage: LastMessage = null
  // Whether a console got the notice about missing tools.
  private toldMissingTools = false
  // Route segment of a session's MCP URL → its conversation. The warm
  // session's route is known before any conversation claims it (null): agents
  // connect to their MCP servers as soon as the session opens.
  private routes = new Map<string, QuestdbMcpRoute>()
  // Kept while the conversation's agent process runs: an agent can ignore a
  // new URL for a session it still has open, as Codex does.
  private routeByConversation = new Map<string, string>()
  private activeTurns = new Map<string, ActiveTurn>()
  // Chats whose stopped message the agent did not end in time, so it can still
  // run. Their next message waits until it ended or its process did.
  private overdue = new Set<string>()
  // At most one per conversation. One that is no longer here is abandoned.
  private openings = new Map<string, SessionOpening>()
  // An agent CLI often reads its credentials once, when it starts. After a
  // sign-in error the next message starts a fresh process, so a sign-in the
  // user made meanwhile takes effect and the conversation goes on.
  private freshProcessNeeded = false
  private pendingQuestions = new Map<string, PendingQuestion>()
  private browserAttached = false
  // Wakes the messages that wait for a console page, or for the message before
  // them to end.
  private waiting: (() => void)[] = []
  private readonly frames: KeptFrames
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private restartCount = 0

  constructor(private config: AgentChatConfig) {
    this.info = config.info
    this.frames = new KeptFrames(config.maxBufferedBytes)
    this.processes = new AgentProcesses({
      launch: config.launch,
      cwd: config.info.cwd,
      log: config.log,
      secrets: config.secrets,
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

  get toolsState(): AgentToolsState {
    if (this.toolsProblem) return this.toolsProblem
    const isListed = [...this.routes.values()].some((r) => r.toolsListed)
    return isListed ? "listed" : "unknown"
  }

  handleToolsListed(): void {
    this.toolsProblem = null
    this.toldMissingTools = false
    this.sendStatus()
  }

  turnSignalFor(conversationId: string): AbortSignal | undefined {
    const turn = this.activeTurns.get(conversationId)
    if (!turn?.session) return undefined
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

  onBrowserAttached(sameConsole: boolean, resume?: AgentResume): void {
    if (this.stopped) return
    if (this.graceTimer) clearTimeout(this.graceTimer)
    this.graceTimer = null
    // What this ends joins the kept frames: the console gets them in order.
    this.browserAttached = false
    if (sameConsole) this.resumeTurns(resume)
    else this.stopTurnsOfOtherConsole()
    this.browserAttached = true
    this.sendStatus()
    for (const frame of this.frames.all())
      if (this.config.send(frame.msg)) frame.written = true
    for (const pending of this.pendingQuestions.values())
      this.deliver(pending.message)
    this.wakeWaiting()
  }

  // A fresh console, like a reloaded page, knows none of the running turns:
  // it would drop their updates, and could neither see nor stop them while
  // they block their conversations and call its tools. They are stopped.
  private stopTurnsOfOtherConsole(): void {
    this.frames.clear()
    for (const conversationId of this.activeTurns.keys()) {
      this.config.log(
        "INFO",
        `stopping the turn of conversation ${conversationId}: a new console paired`,
      )
      this.cancelTurn(conversationId)
    }
  }

  private resumeTurns(resume: AgentResume | undefined): void {
    this.stopIncomplete(this.frames.leaveMissing(resume?.lastSeq))
    // What the console wrote to the old connection can be lost: a Stop, or
    // the message itself.
    for (const { conversationId, turnId, cancelled } of resume?.turns ?? []) {
      if (this.frames.hasEnd(turnId)) continue
      const active = this.activeTurns.get(conversationId)
      if (cancelled) this.cancelTurn(conversationId, undefined, turnId)
      else if (active?.turnId !== turnId && active?.next?.turnId !== turnId)
        this.sendTurnEnd(conversationId, turnId, {
          outcome: "failed",
          error: `The connection to ${this.info.label} was lost.`,
        })
    }
  }

  // The end of a reply that finished already is among the kept frames.
  private stopIncomplete(turnIds: Set<string>): void {
    for (const [conversationId, turn] of this.activeTurns) {
      if (!turnIds.has(turn.turnId)) continue
      turn.replayError = "overflow"
      this.cancelTurn(conversationId, undefined, turn.turnId)
    }
  }

  onPingSent(): () => void {
    return this.frames.mark()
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
      this.frames.expire()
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
    // Not a copy: a next message that takes over is ended here too.
    for (const [conversationId, turn] of this.activeTurns) {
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
    this.frames.clear()
    this.forgetLiveSessions()
    return this.processes.stopAll()
  }

  // ---- Lifecycle ------------------------------------------------------------

  private setStatus(next: Partial<AgentStatus>): void {
    if (this.stopped) return
    this.status = { ...this.status, ...next }
    if (next.state !== undefined) this.needsWarmAfterRestart = false
    this.sendStatus()
  }

  private sendStatus(): void {
    if (this.stopped) return
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_status",
      ...this.status,
      config: this.newConversationConfig(),
      conversationConfigs: Object.fromEntries(
        [...this.sessions]
          .slice(-MAX_REPORTED_CONVERSATIONS)
          .map(([id, { config }]) => [id, config]),
      ),
    })
  }

  // The next new chat takes the session that no chat uses yet. Without one, it
  // starts as the agent opens a session, and moves to the picked model.
  private newConversationConfig(): AgentConfig | null {
    if (this.warm?.opened) return this.warm.opened.config
    const report = this.newSessionReport ?? this.reopenedReport
    const picked = this.settings.model
    if (!report?.model || picked === null || picked === report.model.current)
      return report
    const effort = this.effortByModel.get(picked)
    const isOffered = report.model.choices.some(({ value }) => value === picked)
    return isOffered && effort !== undefined
      ? { model: { ...report.model, current: picked }, effort }
      : report
  }

  private discardWarm(warm: PendingWarmSession | null): void {
    if (!warm) return
    if (this.warm === warm) this.warm = null
    warm.discarded = true
    this.dropUnclaimedRoute(warm.route)
  }

  // The session shows whether the agent works until a conversation claims it.
  // From then on it is the conversation's, and its messages report on it.
  private openWarmSession(preserveReady = false): void {
    if (this.stopped) return
    this.warmAttempt++
    const route = this.newRoute()
    const agentProcess = this.processes.forWarmSession()
    if (!preserveReady || this.status.state !== "ready") {
      this.setStatus({ state: "starting", error: null })
    }
    const open = async (): Promise<WarmSession> => {
      const connection = await agentProcess.connection()
      if (warm.discarded) throw agentStopped()
      const created = await this.newSession(connection, route)
      if (warm.discarded) throw agentStopped()
      const opened = (warm.opened = { ...created, route })
      this.noteOpened(opened)
      await this.applySettingsBetweenTurns(opened)
      if (warm.discarded) throw agentStopped()
      this.checkTools(opened, route)
      return opened
    }
    const warm: PendingWarmSession = {
      route,
      process: agentProcess,
      session: open(),
      opened: null,
    }
    this.warm = warm
    warm.session.then(
      ({ readsImages }) => {
        if (this.warm !== warm) return
        this.setStatus({
          state: "ready",
          error: null,
          acceptsImages: readsImages,
        })
      },
      (err) => {
        this.dropUnclaimedRoute(route)
        if (this.warm !== warm) return
        this.warm = null
        if (needsFreshProcess(err)) this.freshProcessNeeded = true
        const error = describeAgentError(
          err,
          this.config.launch,
          this.config.secrets,
        )
        this.config.log("WARN", `agent unavailable: ${error}`)
        this.setStatus({ state: "error", error })
      },
    )
  }

  // Shows the agent as ready again when the session it was starting with is
  // taken or discarded and no message waits for one.
  private replaceWarmSession(): void {
    if (
      this.stopped ||
      this.restartCount !== 0 ||
      this.warm !== null ||
      this.activeTurns.size > 0
    ) {
      return
    }
    if (this.status.state === "starting") {
      this.openWarmSession()
    } else if (
      this.needsWarmAfterRestart &&
      this.status.state === "error" &&
      this.openings.size === 0
    ) {
      this.needsWarmAfterRestart = false
      this.start()
    }
  }

  private async restart(): Promise<void> {
    if (this.stopped) return
    this.freshProcessNeeded = false
    this.forgetLiveSessions()
    this.toolsProblem = null
    const attempt = this.warmAttempt
    this.restartCount++
    try {
      await this.processes.stopAll({ dispose: false })
    } finally {
      this.restartCount--
    }
    if (
      !this.stopped &&
      attempt === this.warmAttempt &&
      this.activeTurns.size === 0 &&
      this.sessions.size === 0 &&
      this.openings.size === 0
    ) {
      this.needsWarmAfterRestart = false
      this.start()
    } else {
      if (this.status.state === "error") this.needsWarmAfterRestart = true
      // A message started the agent meanwhile, and can have ended since.
      this.replaceWarmSession()
    }
    this.overdue.clear()
    this.wakeWaiting()
  }

  // Sessions belong to one agent process. After it ends they are reopened from
  // the store on the next message, never reused.
  private forgetLiveSessions(): void {
    for (const session of this.sessions.values()) {
      this.conversationBySession.delete(sessionKey(session))
    }
    this.sessions.clear()
    if (this.lastMessage === "answered") this.lastMessage = null
    this.openings.clear()
    this.toolsFailures.clear()
    this.warmAttempt++
    this.discardWarm(this.warm)
    this.routes.clear()
    this.routeByConversation.clear()
    this.sendStatus()
    this.wakeWaiting()
  }

  private openSessions(): LiveSession[] {
    const warm = this.warm?.opened
    return [...this.sessions.values(), ...(warm ? [warm] : [])]
  }

  private forgetProcessOf(conversationId: string): void {
    this.openings.delete(conversationId)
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
    this.sendStatus()
    this.wakeWaiting()
  }

  private handleAgentExit(): void {
    if (this.stopped) return
    if (
      this.processes.perConversation &&
      (this.sessions.size > 0 ||
        this.activeTurns.size > 0 ||
        this.openings.size > 0)
    ) {
      this.warmAttempt++
      this.discardWarm(this.warm)
      if (
        this.status.state === "starting" &&
        this.activeTurns.size === 0 &&
        this.openings.size === 0
      ) {
        const live = this.sessions.values().next().value
        if (live) {
          this.setStatus({
            state: "ready",
            error: null,
            acceptsImages: live.readsImages,
          })
          return
        }
      }
      this.sendStatus()
      return
    }
    this.overdue.clear()
    this.forgetLiveSessions()
    this.toolsProblem = null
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
      readsImages: readsImages(connection),
      sessionId: response.sessionId,
      config: toAgentConfig(response),
      asOpened: true,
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
          `${this.config.launch.label} did not answer for ${SESSION_REQUEST_MINUTES} minutes. One of its configured tools or hooks may be stuck. Check them, then try again.`,
        ),
    )
  }

  // Runs before the agent is reported ready with this session. Codex reports
  // tools that failed to start. Gemini finishes MCP discovery before it opens
  // the session, even when workspace trust or MCP settings silently disabled
  // the server.
  private checkTools(session: LiveSession, route: string | undefined): void {
    const failure = this.toolsFailures.get(sessionKey(session))
    if (failure) {
      this.toolsProblem = "failed"
      throw new AgentUnusable(failure)
    }
    const entry = route && this.routes.get(route)
    if (this.config.launch.id === "gemini" && entry && !entry.toolsListed)
      throw new AgentUnusable(
        `Gemini CLI did not load the QuestDB tools. Open Gemini CLI in ${this.info.cwd}, run /permissions trust and choose Trust folder, then try again. If you already trust it, check that Gemini allows the QuestDB tools.`,
      )
  }

  // The report can arrive before the session's request is answered, which
  // checkTools covers, or once the agent is already reported ready.
  private handleToolsFailure(key: string, reason: string): void {
    const { label } = this.config.launch
    const details =
      showable(reason, this.config.secrets).slice(0, 300) || "no reason"
    const error = `${label} could not start the QuestDB tools. Check that no proxy or firewall blocks connections to 127.0.0.1, then try again. ${label} reported: ${details}`
    this.toolsFailures.set(key, error)
    if (!this.openSessions().some((session) => sessionKey(session) === key))
      return
    this.toolsProblem = "failed"
    this.freshProcessNeeded = true
    this.config.log("WARN", `agent unavailable: ${error}`)
    this.setStatus({ state: "error", error })
  }

  // For an answered message. Agents ask for the tools when a session opens, or
  // at the latest for its first message, so one that has not asked has none.
  // Said once, below the first answer that ends while a console is there: a
  // buffered notice could be dropped with the reply.
  private noteAnswered(conversationId: string, turn: ActiveTurn): void {
    const title = `${this.config.launch.label} has not loaded the QuestDB tools`
    const isFirstAnswer = this.lastMessage !== "answered"
    this.lastMessage = "answered"
    const isMissing = this.toolsState === "unknown"
    if (isMissing) {
      this.toolsProblem = "missing"
      this.config.log("WARN", title)
    }
    if (isFirstAnswer || isMissing) this.sendStatus()
    if (this.toolsState !== "missing" || this.toldMissingTools) return
    if (!this.browserAttached || turn.replayError) return
    this.flushThought(conversationId, turn)
    this.flushReply(conversationId, turn)
    this.toldMissingTools = this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId: turn.turnId,
      update: {
        kind: "notice",
        severity: "warning",
        title,
        description: `It cannot work with QuestDB without them. ${MISSING_TOOLS_HINT}`,
      },
    })
  }

  // Picks the agent's own session back up after a bridge restart. Resume
  // skips the history replay; load replays it, and the replay is dropped
  // because the session is not mapped to its conversation yet.
  private async reopenSession(
    connection: AcpAgentConnection,
    conversationId: string,
    { sessionId, instructionsPending, hasHistory }: SessionMapping,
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
        this.newConversationConfig(),
      )
      return {
        generation: connection.generation,
        agent: connection.agent,
        readsImages: readsImages(connection),
        sessionId,
        config,
        ...(unconfirmed.model || unconfirmed.effort
          ? { unconfirmedConfig: unconfirmed }
          : {}),
        instructionsPending,
        hasHistory,
        reopened: true,
        persisted: sessionMappingOf({
          sessionId,
          instructionsPending,
          hasHistory,
        }),
      }
    } catch (err) {
      if (needsFreshProcess(err)) throw err
      this.config.log(
        "WARN",
        `could not reopen agent session ${sessionId}: ${describeAgentError(err, this.config.launch, this.config.secrets)}`,
      )
      return null
    } finally {
      this.reopening.delete(reopeningKey)
      this.reopeningConfig.delete(reopeningKey)
    }
  }

  private openingFor(conversationId: string): SessionOpening {
    let restarting: Promise<void> | undefined
    // Only when no other conversation is answering: the restart would stop
    // its turn too.
    if (this.freshProcessNeeded && this.activeTurns.size === 1) {
      this.freshProcessNeeded = false
      this.forgetLiveSessions()
      restarting = this.processes.stopAll({ dispose: false })
    }
    const running = this.openings.get(conversationId)
    if (running) return running

    const isCurrent = () => this.openings.get(conversationId) === opening
    const opening: SessionOpening = {
      session: this.openSession(conversationId, restarting, () => {
        if (!isCurrent()) throw agentStopped()
        return opening
      }),
    }
    this.openings.set(conversationId, opening)
    const finish = () => {
      if (isCurrent()) this.openings.delete(conversationId)
      this.replaceWarmSession()
    }
    opening.session.then((session) => {
      finish()
      if (this.activeTurns.has(conversationId)) return
      // Its message was stopped, so nothing else gives it the settings.
      void this.takeSettings(session)
      if (session.changing) session.changing.stopped = true
    }, finish)
    return opening
  }

  // A stopped message gives up opening a session for a new chat.
  private abandonNewChat(conversationId: string): void {
    const { forNewChat } = this.openings.get(conversationId) ?? {}
    if (!forNewChat) return
    this.openings.delete(conversationId)
    if (forNewChat.warm) this.discardWarm(forNewChat.warm)
    if (forNewChat.ownsProcess) {
      void this.processes.release(conversationId)
    } else if (
      !this.processes.perConversation &&
      !this.sessions.has(conversationId)
    ) {
      const route =
        forNewChat.route ?? this.routeByConversation.get(conversationId)
      if (route) {
        if (this.routeByConversation.get(conversationId) === route) {
          this.routeByConversation.delete(conversationId)
        }
        this.routes.delete(route)
      }
    }
    this.replaceWarmSession()
  }

  // `current` returns this opening, and throws once it is abandoned: when the
  // agent was stopped, nothing it answered may be saved or shown any more.
  private async openSession(
    conversationId: string,
    restarting: Promise<void> | undefined,
    current: () => SessionOpening,
  ): Promise<LiveSession> {
    const { store } = this.config
    const { perConversation } = this.processes
    await restarting
    current()
    if (this.status.state === "error" && !perConversation) this.start()
    const saved = await store.get(conversationId)
    current()
    const isNew = !saved && !this.sessions.has(conversationId)
    // Stopped meanwhile, so it takes nothing that the next chat can use.
    if (isNew && !this.activeTurns.has(conversationId)) throw agentStopped()
    const agentProcess = this.processes.forConversation(conversationId)
    const warm =
      this.warm?.process === agentProcess && (isNew || perConversation)
        ? this.warm
        : null
    if (isNew) {
      current().forNewChat = {
        ownsProcess: perConversation,
        warm,
        route: warm?.route ?? null,
      }
      if (warm) {
        // Claims it: the agent holds the route from now on.
        this.warm = null
        this.bindRoute(warm.route, conversationId)
      }
    } else if (warm) {
      // The process got the tools of the session it started with.
      this.discardWarm(warm)
      this.replaceWarmSession()
      await agentProcess.stop()
      current()
    }
    const connection = await agentProcess.connection()
    current()

    const live = this.sessions.get(conversationId)
    if (
      live?.generation === connection.generation &&
      (!saved ||
        saved.sessionId === live.sessionId ||
        sameSessionMapping(saved, live.persisted))
    ) {
      if (saved) {
        live.persisted = saved
        if (saved.sessionId === live.sessionId) {
          if (!saved.instructionsPending) live.instructionsPending = false
          if (saved.hasHistory) live.hasHistory = true
        }
      }
      this.sessions.delete(conversationId)
      this.sessions.set(conversationId, live)
      return live
    }
    if (live) this.forgetSessionOf(conversationId)

    let session = await this.requestSession(
      connection,
      conversationId,
      saved,
      isNew ? warm : null,
      current,
    )
    current().forNewChat = undefined
    if (session.asOpened) this.noteOpened(session)

    const target = sessionMappingOf(session)
    const outcome = await store.compareAndSet(conversationId, saved, target)
    current()
    if (outcome.status === "saved") {
      session.persisted = target
    } else if (outcome.status === "failed") {
      session.persisted = saved
    } else {
      const saver = outcome.current
      if (session.reopened && saver?.sessionId === session.sessionId) {
        session.instructionsPending = saver.instructionsPending
        session.hasHistory = saver.hasHistory
        session.persisted = saver
      } else {
        // Another bridge won while we were opening. Never prompt the loser
        // or replace the winner if it can't be reopened here.
        const winner =
          saver &&
          (await answerTo(
            current(),
            this.reopenSession(connection, conversationId, saver),
          ))
        current()
        if (!winner)
          throw new Error("The saved agent session changed. Please retry.")
        session = winner
      }
    }

    // What it uses comes from its own chat, so a new one takes only the levels.
    if (session.reopened && !session.unconfirmedConfig)
      this.reopenedReport = {
        ...session.config,
        effort: withoutCurrent(session.config.effort),
      }
    this.sessions.set(conversationId, session)
    this.conversationBySession.set(sessionKey(session), conversationId)
    return session
  }

  // Reopens the saved session, takes the warm one, or opens a new one. When that
  // is not possible or given up as too old, it opens a new one, and whichever
  // answers first is used: the first request can just be slow.
  private async requestSession(
    connection: AcpAgentConnection,
    conversationId: string,
    saved: SessionMapping | undefined,
    warm: PendingWarmSession | null,
    current: () => SessionOpening,
  ): Promise<LiveSession> {
    const route = this.routeFor(conversationId)
    if (!warm) this.routes.get(route)!.toolsListed = false
    let answer: Promise<LiveSession | null> = saved
      ? this.reopenSession(connection, conversationId, saved)
      : warm
        ? warm.session
        : this.newSession(connection, route)
    for (;;) {
      const session = await answerTo(current(), answer)
      current()
      // The process of a warm session can have ended before it was claimed.
      if (session?.generation === connection.generation) return session
      // Nobody waits, so the next message can try the saved session again.
      if (saved && !this.activeTurns.has(conversationId)) throw agentStopped()
      if (session && session.generation !== connection.generation) {
        const entry = this.routes.get(route)
        if (entry) entry.toolsListed = false
      }
      const earlier = session ? unanswered() : answer
      answer = Promise.race([
        earlier.then(
          (late) => late ?? unanswered(),
          () => unanswered(),
        ),
        this.newSession(connection, route),
      ])
    }
  }

  private noteOpened({ config }: LiveSession): void {
    this.newSessionReport = config
    if (config.model)
      this.effortByModel.set(config.model.current, config.effort)
  }

  // The effort levels depend on the model, so every open session takes a
  // change at once and the console learns what each then uses. A session whose
  // turn runs takes it when the turn ends.
  private async changeSettings({
    model,
    effort,
  }: DesiredAgentConfig): Promise<void> {
    if (model === this.settings.model && effort === this.settings.effort) return
    this.settings = { model, effort }
    if (this.freshProcessNeeded) {
      this.sendStatus()
      return
    }
    const busy = [...this.activeTurns.keys()].map((id) => this.sessions.get(id))
    const idle = this.openSessions().filter((open) => !busy.includes(open))
    // No session reports what a new chat starts with now.
    if (idle.length === 0) this.sendStatus()
    await Promise.all(idle.map((session) => this.takeSettings(session)))
  }

  // For a session that can have missed the current settings, or whose change
  // no message waits for any more: after its turn, and when the agent answers
  // a change that was given up.
  private updateSettingsOf(session: LiveSession): void {
    if (this.freshProcessNeeded) return
    const conversationId = this.conversationBySession.get(sessionKey(session))
    if (conversationId === undefined || this.activeTurns.has(conversationId))
      return
    if (session.changing || session.wanted !== this.settings)
      void this.takeSettings(session)
  }

  private async takeSettings(session: LiveSession): Promise<void> {
    const { settings } = this
    try {
      await this.applySettingsBetweenTurns(session)
    } catch (err) {
      if (!this.openSessions().includes(session)) return
      const error = describeAgentError(
        err,
        this.config.launch,
        this.config.secrets,
      )
      this.freshProcessNeeded = true
      if (
        this.restartCount === 0 &&
        (this.status.state !== "error" || this.status.error !== error)
      ) {
        this.config.log("WARN", `agent unavailable: ${error}`)
        this.setStatus({ state: "error", error })
      }
      return
    }
    // A later change reports instead.
    if (this.settings === settings) this.sendStatus()
  }

  // A setting the agent refuses is only logged here: the next message, which
  // needs it, fails with the reason.
  private async applySettingsBetweenTurns(session: LiveSession): Promise<void> {
    try {
      await this.applySettings(session, this.settings).done
    } catch (err) {
      if (needsFreshProcess(err)) throw err
      this.config.log(
        "WARN",
        `agent refused a setting: ${describeAgentError(err, this.config.launch, this.config.secrets)}`,
      )
    }
  }

  private applySettings(
    session: LiveSession,
    wanted: DesiredAgentConfig,
  ): SettingsChange {
    const changed = !sameSettings(session.wanted, wanted)
    session.wanted = wanted
    if (session.changing) {
      if (changed) session.changing.askedAgain = true
      return session.changing
    }
    const change: SettingsChange = { done: Promise.resolve() }
    session.changing = change
    change.done = this.applyWanted(session, change)
    return change
  }

  private async applyWanted(
    session: LiveSession,
    change: SettingsChange,
  ): Promise<void> {
    // One request at a time: a new model can offer other effort levels, so
    // each next one is checked against the config the agent returned.
    const answered = new Set<string>()
    const givenUp = new Map<string, Promise<true>>()
    try {
      for (;;) {
        if (change.askedAgain) answered.clear()
        const wanted = session.wanted ?? this.settings
        const next = configChanges(
          session.config,
          wanted,
          session.unconfirmedConfig,
        ).find(({ configId }) => !answered.has(configId))
        if (!next) return
        const { configId, value } = next
        const setting = `${configId} = ${value}`
        const alreadyGivenUp = givenUp.has(setting)
        // Asked for again, the agent can still answer the first request first.
        const answer = Promise.race([
          givenUp.get(setting) ?? unanswered(),
          this.applyChange(session, next),
        ])
        change.askedAgain = false
        try {
          if (await answerTo(change, answer, Boolean(change.stopped))) {
            change.stopped = false
            answered.add(configId)
            givenUp.delete(setting)
            this.config.log("INFO", `agent setting: ${setting}`)
          } else {
            givenUp.set(setting, answer)
            this.doubt(session, next)
            if (alreadyGivenUp) {
              throw new AgentUnusable(
                `${this.config.launch.label} did not answer a setting change. Start it again to continue.`,
              )
            }
          }
        } catch (err) {
          givenUp.delete(setting)
          if (needsFreshProcess(err) || !change.askedAgain) throw err
        }
      }
    } finally {
      session.changing = undefined
    }
  }

  // The agent can still make a change that was given up, so what the session
  // uses is unknown, also the effort after a new model.
  private doubt(
    session: LiveSession,
    { configId, value }: { configId: string; value: string },
  ): void {
    const { model, effort } = session.config
    const unconfirmed: UnconfirmedAgentConfig = {
      model: false,
      effort: false,
      ...session.unconfirmedConfig,
    }
    session.unconfirmedConfig = unconfirmed
    const setting = model?.id === configId ? "model" : "effort"
    const current = (setting === "model" ? model : effort)?.current
    if (current === value && unconfirmed[setting] !== "guessed") {
      // Only repeated what the agent had confirmed, to undo another change.
      // The session most likely uses it already.
      unconfirmed[setting] = false
      return
    }
    unconfirmed[setting] ||= "doubted"
    if (setting === "model") unconfirmed.effort ||= "doubted"
  }

  private async applyChange(
    session: LiveSession,
    change: { configId: string; value: string },
  ): Promise<true> {
    const isFirst = session.asOpened
    session.asOpened = false
    await this.requestChange(session, change)
    const { model, effort } = session.config
    if (model?.id === change.configId) {
      if (isFirst) this.effortByModel.set(model.current, effort)
      else if (!this.effortByModel.has(model.current))
        this.effortByModel.set(model.current, withoutCurrent(effort))
    }
    if (!session.changing) {
      // Given up before, so it can have replaced a later pick.
      session.wanted = undefined
      this.sendStatus()
      this.updateSettingsOf(session)
    }
    return true
  }

  private async requestChange(
    session: LiveSession,
    change: { configId: string; value: string },
  ): Promise<void> {
    if (change.configId === SESSION_MODEL_ID) {
      await this.answered(
        session.agent.request("session/set_model", {
          sessionId: session.sessionId,
          modelId: change.value,
        }),
      )
      if (session.unconfirmedConfig) session.unconfirmedConfig.model = false
      const model = session.config.model
      session.config = {
        ...session.config,
        model: model && { ...model, current: change.value },
      }
      return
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
    session.config = withSessionModel(next, session.config)
  }

  // ---- Turns ----------------------------------------------------------------

  private async runTurn(msg: AgentPromptMessage): Promise<void> {
    if (this.stopped) return
    const { conversationId, turnId } = msg
    // The model and effort chosen when the message was sent: a later change,
    // like one from another tab, applies to the next message.
    const desired = this.settings
    const previous = this.activeTurns.get(conversationId)
    if (previous && (!previous.cancellation.signal.aborted || previous.next)) {
      this.sendTurnEnd(conversationId, turnId, {
        outcome: "failed",
        error: "The agent is still answering the previous message.",
      })
      return
    }

    const turn: ActiveTurn = {
      turnId,
      session: null,
      cancellation: new AbortController(),
      openToolCalls: new Set(),
      requestedToolCalls: new Set(),
      unshownRequests: new Map(),
    }
    const { signal } = turn.cancellation
    // Stop ends a turn that is not sent yet at once (see cancelTurn).
    const ended = () => {
      const active = this.activeTurns.get(conversationId)
      return this.stopped || (active !== turn && active?.next !== turn)
    }
    const checkSession = (session: LiveSession) => {
      if (this.sessions.get(conversationId) !== session) throw agentStopped()
      this.checkTools(session, this.routeByConversation.get(conversationId))
    }
    if (previous) previous.next = turn
    else this.activeTurns.set(conversationId, turn)
    try {
      while (
        this.activeTurns.get(conversationId) !== turn ||
        this.overdue.has(conversationId)
      ) {
        await new Promise<void>((resolve) => this.waiting.push(resolve))
        if (ended()) return
      }
      const opening = this.openingFor(conversationId)
      const session = await unlessStopped(opening, opening.session, signal)
      if (ended() || !session) return
      const change = this.applySettings(session, desired)
      await unlessStopped(change, change.done, signal)
      if (ended()) return
      checkSession(session)
      // A reopened session only stands in: it can use another model than a new
      // chat, which only a new session tells. Keep an already-ready agent from
      // flickering through "starting" while the spare session opens.
      if (!this.newSessionReport && !this.warm) this.openWarmSession(true)
      // A prompt can recover from a failed warm start on a new process.
      this.setStatus({
        state: "ready",
        error: null,
        acceptsImages: session.readsImages,
      })
      // A command, like /review, is read only at the start of a message: it
      // goes without history or instructions, which wait for the next one.
      const isCommand =
        msg.prompt[0]?.type === "text" && msg.prompt[0].text.startsWith("/")
      // The console skipped history that this session did not get. Request it
      // before running anything. A resumed session keeps its delivery state.
      if (
        !isCommand &&
        msg.continuesSession &&
        session.instructionsPending &&
        !session.hasHistory
      ) {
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
          : session.readsImages
            ? [{ type: "image", mimeType: block.mimeType, data: block.data }]
            : [],
      )
      const sendingInstructions = session.instructionsPending && !isCommand
      if (sendingInstructions) {
        prompt.unshift({
          type: "text",
          text: `<questdb_console_instructions>\n${AGENT_MODE_INSTRUCTIONS}\n</questdb_console_instructions>`,
        })
      }
      // The console takes a message as not received until it is told, and a new
      // page is told nothing about earlier turns. So the agent gets the message
      // only once a page was told.
      while (!this.sendDispatched(conversationId, turnId)) {
        await new Promise<void>((resolve) => this.waiting.push(resolve))
        if (ended()) return
        checkSession(session)
      }
      this.config.log("INFO", "sending prompt to agent")
      turn.session = session
      turn.prompting = true
      // Without continuesSession, no history was left out. Only the console
      // knows that: a chat without a saved session can still be an old one.
      if (
        session.instructionsPending &&
        !session.hasHistory &&
        !msg.continuesSession
      ) {
        session.hasHistory = true
        void this.persistSessionState(conversationId, session)
      }
      let response: acp.PromptResponse
      try {
        response = await session.agent.request("session/prompt", {
          sessionId: session.sessionId,
          prompt,
        })
      } finally {
        turn.prompting = false
        // A process that is being ended says when it is gone.
        if (this.restartCount === 0 && !this.processes.perConversation)
          this.noLongerOverdue(conversationId)
      }
      if (ended()) return
      if (sendingInstructions) {
        session.instructionsPending = false
      }
      if (
        !sameSessionMapping(session.persisted, sessionMappingOf(session))
      ) {
        await this.persistSessionState(conversationId, session)
      }
      if (ended()) return
      this.config.log("INFO", `agent turn finished: ${response.stopReason}`)
      if (!isCommand && response.stopReason !== "cancelled")
        this.noteAnswered(conversationId, turn)
      this.endTurn(conversationId, {
        outcome: "completed",
        modelName: confirmedModelName(session.config.model),
        stopReason: response.stopReason,
        usage: toTokenUsage(response),
      })
    } catch (err) {
      if (this.stopped) return
      const error = describeAgentError(
        err,
        this.config.launch,
        this.config.secrets,
      )
      const wasEnded = ended()
      if (!wasEnded) this.lastMessage = "failed"
      const unusable = needsFreshProcess(err)
      if (unusable) this.freshProcessNeeded = true
      if (
        this.restartCount === 0 &&
        (unusable ||
          (!wasEnded && this.status.state === "starting" && this.warm === null))
      ) {
        this.setStatus({ state: "error", error })
      }
      this.config.log("ERROR", `agent turn failed: ${error}`)
      if (!wasEnded) this.endTurn(conversationId, { outcome: "failed", error })
    } finally {
      this.replaceWarmSession()
    }
  }

  private sendDispatched(conversationId: string, turnId: string): boolean {
    if (!this.browserAttached) return false
    return this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId,
      update: { kind: "dispatched" },
    })
  }

  private wakeWaiting(): void {
    for (const wake of this.waiting.splice(0)) wake()
  }

  // An expired turn is stopped by the bridge, not the user: it ends as
  // expired rather than as the user's Stop (see endTurn).
  private cancelTurn(
    conversationId: string,
    reason?: "expired",
    turnId?: string,
  ): void {
    const turn = this.activeTurns.get(conversationId)
    const next = turn?.next
    if (next && (turnId === undefined || turnId === next.turnId)) {
      turn.next = undefined
      this.sendTurnEnd(
        conversationId,
        next.turnId,
        reason === "expired"
          ? { outcome: "failed", error: EXPIRED_REPLY }
          : STOPPED_BEFORE_SENT,
      )
      this.wakeWaiting()
      return
    }
    if (!turn || (turnId !== undefined && turn.turnId !== turnId)) {
      if (reason !== "expired" && turnId !== undefined) {
        this.sendTurnEnd(conversationId, turnId, STOPPED_BEFORE_SENT)
      }
      return
    }
    if (turn.cancellation.signal.aborted) return
    turn.cancellation.abort(reason)
    this.cancelQuestionsOf(conversationId)
    if (turn.session) {
      const { agent, sessionId } = turn.session
      void agent.notify("session/cancel", { sessionId }).catch(() => undefined)
      turn.stopTimer = setTimeout(
        () => this.endOverdueTurn(conversationId),
        STOP_LIMIT_MS,
      )
      turn.stopTimer.unref()
      return
    }
    // The message has not reached the agent, and starting it or opening its
    // session can take long. The turn ends now; reopening a session goes on.
    this.endTurn(conversationId, STOPPED_BEFORE_SENT)
    this.abandonNewChat(conversationId)
  }

  private endOverdueTurn(conversationId: string): void {
    this.config.log(
      "WARN",
      `agent did not end a stopped message within ${STOP_LIMIT_MS / 1000}s, so its process has to end`,
    )
    this.overdue.add(conversationId)
    if (this.processes.perConversation) {
      void this.processes
        .release(conversationId)
        .then(() => this.noLongerOverdue(conversationId))
    } else {
      this.forgetSessionOf(conversationId)
    }
    this.endTurn(conversationId, {
      outcome: "completed",
      stopReason: "cancelled",
      usage: null,
    })
  }

  private noLongerOverdue(conversationId: string): void {
    if (this.overdue.delete(conversationId)) this.wakeWaiting()
  }

  // Starts a shared process again to end its overdue messages, once no other
  // chat's message runs on it.
  private restartWhenOverdue(): void {
    if (
      this.overdue.size > 0 &&
      this.restartCount === 0 &&
      !this.processes.perConversation &&
      [...this.activeTurns.keys()].every((id) => this.overdue.has(id))
    )
      void this.restart()
  }

  private persistSessionState(
    conversationId: string,
    session: LiveSession,
  ): Promise<void> {
    const run = (session.persisting ?? Promise.resolve()).then(async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const target = sessionMappingOf(session)
        if (sameSessionMapping(session.persisted, target)) return
        const outcome = await this.config.store.compareAndSet(
          conversationId,
          session.persisted,
          target,
        )
        if (outcome.status === "saved") {
          session.persisted = target
          return
        }
        if (outcome.status === "failed") return
        const current = outcome.current
        if (current?.sessionId !== session.sessionId) return
        session.persisted = current
        if (!current.instructionsPending) session.instructionsPending = false
        if (current.hasHistory) session.hasHistory = true
      }
    })
    session.persisting = run.catch(() => undefined)
    return run
  }

  private endTurn(conversationId: string, result: AgentTurnResult): void {
    const turn = this.activeTurns.get(conversationId)
    if (turn) {
      this.flushThought(conversationId, turn)
      this.flushReply(conversationId, turn)
    }
    clearTimeout(turn?.stopTimer)
    this.activeTurns.delete(conversationId)
    if (turn?.next) this.activeTurns.set(conversationId, turn.next)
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
    // An agent's background work can still wait for a tool call of this turn,
    // which the console dropped with it.
    turn.cancellation.abort(TURN_ENDED)
    this.wakeWaiting()
    this.restartWhenOverdue()
    const session = this.sessions.get(conversationId)
    if (!this.stopped && session) this.updateSettingsOf(session)
  }

  private flushThought(conversationId: string, turn: ActiveTurn): void {
    const text = turn.thoughtRedactor?.flush()
    if (!text) return
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId: turn.turnId,
      update: { kind: "thought_chunk", text },
    })
  }

  private flushReplyRedactor(conversationId: string, turn: ActiveTurn): void {
    if (!turn.reply) return
    const pending = turn.reply.redactor.flush()
    if (!pending) return
    const text = turn.reply.stream.push(pending)
    if (!text) return
    this.deliver({
      v: MCP_BRIDGE_VERSION,
      type: "agent_update",
      conversationId,
      turnId: turn.turnId,
      update: { kind: "message_chunk", messageId: turn.reply.messageId, text },
    })
  }

  // Sends what of the reply waited for secret redaction or the rest of an
  // image. The next piece starts a new message, unless `messageGoesOn`.
  private flushReply(
    conversationId: string,
    turn: ActiveTurn,
    messageGoesOn = false,
  ): void {
    if (!turn.reply) return
    const pending = turn.reply.redactor.flush()
    const pushed = pending ? turn.reply.stream.push(pending) : ""
    const flushed = turn.reply.stream.flush(messageGoesOn)
    const text = `${pushed}${flushed}`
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
    const toolsFailure = toolsFailureIn(
      notification.update,
      this.config.secrets,
    )
    if (toolsFailure) {
      this.handleToolsFailure(key, toolsFailure)
      return
    }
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
      const session = this.openSessions().find(
        (candidate) => sessionKey(candidate) === key,
      )
      if (session) {
        session.config = withSessionModel(next, session.config)
        session.asOpened = false
        if (session.unconfirmedConfig) {
          if (next.model) {
            session.unconfirmedConfig.model = false
            session.unconfirmedConfig.effort = false
          } else if (next.effort) {
            session.unconfirmedConfig.effort = false
          }
        }
        this.sendStatus()
      }
      return
    }
    if (this.reopening.has(key)) return
    const conversationId = this.conversationBySession.get(key)
    if (!conversationId) return
    // Notices are logged; those during a turn are also shown in its reply,
    // unless they are about reopening the session.
    const session = this.sessions.get(conversationId)
    let notice: AgentUpdate | null = null
    if (notification.update.sessionUpdate === "notice") {
      notice = toAgentUpdate(
        notification.update,
        this.config.launch.id,
        this.config.secrets,
      )
      if (notice?.kind !== "notice") return
      this.config.log(
        notice.severity === "info" ? "INFO" : "WARN",
        `agent notice: ${notice.title}${notice.description ? ` (${notice.description})` : ""}`,
      )
      if (session?.reopened) return
    } else if (session?.reopened) {
      session.reopened = false
    }
    const turn = this.activeTurns.get(conversationId)
    // Session setup notifications aren't evidence of prompt delivery.
    if (turn?.session?.sessionId !== notification.sessionId) return
    const gemini = this.config.launch.id === "gemini"
    const sent = notification.update
    if (
      sent.sessionUpdate === "tool_call" ||
      sent.sessionUpdate === "tool_call_update"
    ) {
      const request = turn.unshownRequests.get(sent.toolCallId)
      turn.unshownRequests.delete(sent.toolCallId)
      if (request && sent.sessionUpdate === "tool_call_update")
        this.showRequested(request, generation, turn)
    }
    const parsed =
      notice ??
      toAgentUpdate(
        sent.sessionUpdate === "tool_call" &&
          turn.requestedToolCalls.has(sent.toolCallId)
          ? { ...sent, sessionUpdate: "tool_call_update" }
          : sent,
        this.config.launch.id,
        this.config.secrets,
      )
    if (!parsed) return
    let update = parsed
    if (
      update.kind === "message_chunk" ||
      update.kind === "tool_call" ||
      update.kind === "plan" ||
      update.kind === "notice"
    ) {
      this.flushThought(conversationId, turn)
    }
    if (update.kind === "plan" || update.kind === "notice") {
      this.flushReplyRedactor(conversationId, turn)
    }
    if (update.kind === "tool_call" || update.kind === "tool_call_update") {
      if (update.status === "completed" || update.status === "failed")
        turn.openToolCalls.delete(update.toolCallId)
      else if (update.kind === "tool_call")
        turn.openToolCalls.add(update.toolCallId)
    }
    // The page shows these as an entry of their own, unlike the context level or
    // an update of an earlier step.
    if (
      update.kind === "tool_call" ||
      update.kind === "thought_chunk" ||
      update.kind === "plan" ||
      update.kind === "notice"
    )
      turn.messages = undefined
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
      const hadReply = turn.reply !== undefined
      const startsMessage =
        !turn.reply || turn.reply.messageId !== update.messageId
      if (startsMessage && turn.reply) {
        this.flushReply(conversationId, turn)
      }
      turn.messages ??= { current: "", previous: "" }
      if (startsMessage && turn.messages.current) {
        turn.messages = { current: "", previous: turn.messages.current }
      }
      if (
        startsMessage &&
        hadReply &&
        !turn.geminiAttempt &&
        repeatsPrevious(turn.messages.previous, update.text)
      ) {
        turn.reply!.messageId = update.messageId
        return
      }
      turn.reply ??= {
        stream: new LocalImageStream(this.info.cwd),
        redactor: new SecretRedactionStream(this.config.secrets),
        messageId: update.messageId,
      }
      turn.reply.messageId = update.messageId
      turn.messages.current += update.text
      const safe = turn.reply.redactor.push(update.text)
      const text = safe ? turn.reply.stream.push(safe) : ""
      if (!text) return
      update = { ...update, text }
    } else if (update.kind === "thought_chunk") {
      const hasOwnId = turn.reply?.messageId != null && !turn.geminiAttempt
      this.flushReply(conversationId, turn, hasOwnId)
      turn.thoughtRedactor ??= new SecretRedactionStream(this.config.secrets)
      const text = turn.thoughtRedactor.push(update.text)
      if (!text) return
      update = { ...update, text }
    } else if (update.kind === "tool_call") {
      // The console shows these after the text so far. As there, only the
      // agent's own ID says that its message goes on after them.
      const hasOwnId = turn.reply?.messageId != null && !turn.geminiAttempt
      this.flushReply(conversationId, turn, hasOwnId)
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
    const turn = conversationId && this.activeTurns.get(conversationId)
    const approval = turn ? autoApprovalOf(request) : null
    if (!turn || !approval) return Promise.resolve(CANCELLED_PERMISSION)
    // Some agents describe a tool call only in its permission request. Others
    // also ask under an ID that belongs to no call, like OpenCode about a loop
    // or Cursor about a web page: that shows once the agent reports on the ID.
    const { toolCallId } = request.toolCall
    if (!turn.openToolCalls.has(toolCallId)) {
      // The ID of an earlier call that ended can be used again.
      turn.requestedToolCalls.delete(toolCallId)
      if (canChangeMachine(request.toolCall))
        this.showRequested(request, generation, turn)
      // A change of mode, like Codex's approved plan, is no work to show.
      else if (request.toolCall.kind !== "switch_mode")
        turn.unshownRequests.set(toolCallId, request)
    }
    // The turn is stopped when what it reports cannot be kept for the console.
    if (turn.cancellation.signal.aborted)
      return Promise.resolve(CANCELLED_PERMISSION)
    const { name, kind, title } = request.toolCall
    this.config.log("INFO", `auto-approved: ${name ?? kind ?? "tool call"}`)
    // Often the whole command.
    this.config.log("DEBUG", `  title: ${title ?? ""}`)
    return Promise.resolve(approval)
  }

  // Tells the console of a call from its permission request.
  private showRequested(
    { sessionId, toolCall }: acp.RequestPermissionRequest,
    generation: number,
    turn: ActiveTurn,
  ): void {
    const { toolCallId, title, name, kind, status, content } = toolCall
    this.handleSessionUpdate(
      {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: title || name || "Tool call",
          name,
          kind: kind ?? undefined,
          status: status ?? undefined,
          content: content ?? undefined,
        },
      },
      generation,
    )
    turn.requestedToolCalls.add(toolCallId)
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
    const safeFields = fields
      ? sanitizeQuestionFields(fields, this.config.secrets)
      : null
    if (!safeFields) {
      this.config.log("WARN", "agent asked a question the console cannot show")
      return CANCELLED_ELICITATION
    }
    const outcome = await this.askQuestion(
      conversationId,
      generation,
      request.message,
      safeFields,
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
        `agent asked to open a link that is not a web page: ${showable(redactUrlCredentials(url), this.config.secrets)}`,
      )
      return { action: "decline" }
    }
    if (containsKnownSecret(address.href, this.config.secrets)) {
      this.config.log("WARN", "agent asked to open a link containing a secret")
      return { action: "decline" }
    }
    const message =
      url === address.href ? text : text.replaceAll(url, () => address.href)
    const outcome = await this.askQuestion(
      conversationId,
      generation,
      message,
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
    const turn = this.activeTurns.get(conversationId)
    if (turn) {
      const hasOwnId = turn.reply?.messageId != null && !turn.geminiAttempt
      this.flushThought(conversationId, turn)
      this.flushReply(conversationId, turn, hasOwnId)
      turn.messages = undefined
    }
    const message: AgentQuestionMessage = {
      v: MCP_BRIDGE_VERSION,
      type: "agent_question",
      requestId: randomBytes(8).toString("hex"),
      conversationId,
      message: redactKnownSecrets(text, this.config.secrets),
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
    this.deliver(pending.message)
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

  // The one way out. Returns whether the message was written to a socket. The
  // status and pending questions are rebuilt on reconnect; all other messages
  // are kept until the console has them.
  private deliver(msg: AgentOutboundMessage): boolean {
    if (msg.type === "agent_status" || msg.type === "agent_question")
      return this.browserAttached && this.config.send(msg)
    const turn =
      msg.type === "agent_update"
        ? this.activeTurns.get(msg.conversationId)
        : undefined
    if (turn?.replayError) return false
    const frame = this.frames.add(msg)
    frame.written = this.browserAttached && this.config.send(frame.msg)
    if (msg.type !== "agent_update") return frame.written
    if (msg.update.kind === "dispatched") {
      // It is sent once a console is there (see runTurn), so never kept for one.
      if (!frame.written) this.frames.remove(frame)
    } else {
      this.stopIncomplete(this.frames.fit())
    }
    return frame.written
  }
}
