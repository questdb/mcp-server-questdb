import { writeSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { BridgeSession, type AgentChannel } from "../bridgeSession.js"
import type { AgentStatusMessage } from "../agentProtocol.js"
import { bindWithRetry } from "../bindWithRetry.js"
import { BRIDGE_PACKAGE } from "../bridgePackage.js"
import type { Logger } from "../logger.js"
import { openInBrowser } from "../openBrowser.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { findFreePort, generateToken } from "../sessionStore.js"
import { createShutdownController } from "../shutdown.js"
import { toolDeadlineMs } from "../toolDeadlines.js"
import { startWsServer } from "../wsServer.js"
import { confirmGeminiWorkspaceTrust } from "./geminiWorkspaceTrust.js"
import {
  AgentChat,
  MISSING_TOOLS_HINT,
  type AgentToolsState,
  type LastMessage,
} from "./agentChat.js"
import { needsConnectRestart } from "./agentErrors.js"
import {
  AgentNotRunnable,
  resolveAgentLaunch,
  type AgentLaunch,
} from "./agentPresets.js"
import { AgentSessionStore } from "./agentSessionStore.js"
import { sessionStorePath } from "./bridgeHome.js"
import {
  AGENT_MODE_NOT_PAIRED_RECOVERY,
  QUESTDB_MCP_SERVER_NAME,
  startQuestdbMcpHttpServer,
} from "./questdbMcpHttpServer.js"
import {
  DEFAULT_AGENT_NAME,
  type ResolvedConnectOptions,
} from "./connectOptions.js"

export { AgentNotRunnable }

export const agentLabelOf = (label: string): string =>
  label.trim() || DEFAULT_AGENT_NAME

const PROVIDER_SECRET_ENV_KEYS = [
  "XAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CURSOR_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "COPILOT_GITHUB_TOKEN",
] as const

export const inheritedProviderSecrets = (
  env: NodeJS.ProcessEnv = process.env,
): string[] => {
  const secrets = new Set<string>()
  for (const key of PROVIDER_SECRET_ENV_KEYS) {
    const value = env[key]?.trim()
    if (value && value.length >= 8) secrets.add(value)
  }
  return [...secrets]
}

// The user cancelled connect at a question in the terminal.
export class ConnectionCancelled extends Error {
  constructor() {
    super("Connection cancelled.")
    this.name = "ConnectionCancelled"
  }
}

const printLines = (lines: string[]): void => {
  try {
    writeSync(process.stderr.fd, `${lines.join("\n")}\n`)
  } catch {
    // Closed or broken stderr must never crash connect or bypass shutdown.
  }
}

// External Claude executables receive MCP configuration on the command line.
// Claude expands the environment reference when it reads the HTTP header.
export const mcpAuthorizationFor = (
  launch: AgentLaunch,
  token: string,
): string => {
  if (launch.id !== "claude") return `Bearer ${token}`
  launch.env.QUESTDB_CONSOLE_AGENT_TOKEN = token
  return "Bearer ${QUESTDB_CONSOLE_AGENT_TOKEN}"
}

// How long a console that paired stays silent before connect says what to do.
// A console with agent chat sends its model and effort (agent_settings) once
// the user accepts the agent, which can be after it pairs; an older one ignores
// the agent in hello_ack and sends none.
export const CONSOLE_AGENT_CHAT_WAIT_MS = 5_000

// Passes `channel` on, and prints whether the agent works in the console that
// paired: what to do when the console does not answer, else what the agent's own
// status says. It works once it has answered a message with the QuestDB tools
// loaded: an agent can open a session and load them while it is signed out.
// Prints only what differs from the last time, and after a failure nothing new
// until a message is answered. A console that reconnects after it answered is
// not asked again.
export const watchConsoleAgentChat = (
  channel: AgentChannel,
  print: (lines: string[]) => void,
): AgentChannel & {
  onAgentStatus: (
    status: AgentStatusMessage,
    tools: AgentToolsState,
    lastMessage: LastMessage,
  ) => void
  stop: () => void
} => {
  const { label } = channel.info
  // Whether the paired console sent an agent chat frame; null while it may.
  let answered: boolean | null = null
  let status: AgentStatusMessage | null = null
  let tools: AgentToolsState = "unknown"
  let lastMessage: LastMessage = null
  const works = [`Connected: ${label} works in the Web Console's AI Assistant.`]
  const isReady = [
    `${label} is ready in the Web Console's AI Assistant.`,
    "This terminal tells you that it works once it has answered a message.",
  ]
  let printed = ""
  // Whether the last lines were about the agent, not about the console.
  let printedStatus = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const stopWaiting = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const linesNow = (): string[] | null => {
    if (answered === null) return null
    if (!answered)
      return [
        `${label} does not work in the AI Assistant yet.`,
        "If the Web Console shows a connection dialog, accept it.",
        "If it shows no dialog, it does not support agent chat. Update QuestDB, then open the link again.",
      ]
    if (status?.state === "error") {
      const headline = `${label} does not work in the AI Assistant.${status.error ? ` ${status.error}` : ""}`
      return needsConnectRestart(status.error)
        ? [headline]
        : [headline, "You can start it again from the AI Assistant."]
    }
    if (status?.state !== "ready") return null
    // The next message starts it again, which is no news until it is answered.
    if (lastMessage === "failed" || tools === "failed")
      return printedStatus ? null : isReady
    if (lastMessage === "answered" && tools === "listed") return works
    if (tools === "missing")
      return [
        `${label} answered without the QuestDB tools, so it cannot work with QuestDB.`,
        MISSING_TOOLS_HINT,
      ]
    // Started again after it worked, which is no news either.
    return printed === works.join() ? null : isReady
  }
  const update = () => {
    const lines = linesNow()
    if (stopped || !lines || lines.join() === printed) return
    printed = lines.join()
    printedStatus = answered === true
    print(lines)
  }
  const setAnswered = (value: boolean) => {
    stopWaiting()
    answered = value
    update()
  }
  return {
    info: channel.info,
    turnSignalFor: (conversationId) => channel.turnSignalFor(conversationId),
    handleBrowserMessage: (msg) => {
      if (stopped) return
      setAnswered(true)
      channel.handleBrowserMessage(msg)
    },
    handleRejectedMessage: (rejection) => {
      if (stopped) return
      setAnswered(true)
      channel.handleRejectedMessage(rejection)
    },
    onBrowserAttached: (sameConsole, resume) => {
      if (stopped) return
      stopWaiting()
      if (!(sameConsole && answered)) {
        answered = null
        timer = setTimeout(() => setAnswered(false), CONSOLE_AGENT_CHAT_WAIT_MS)
        timer.unref()
      }
      channel.onBrowserAttached(sameConsole, resume)
    },
    onPingSent: () => channel.onPingSent(),
    onBrowserDetached: () => {
      stopWaiting()
      if (stopped) return
      channel.onBrowserDetached()
    },
    onAgentStatus: (next, nextTools, nextLastMessage) => {
      status = next
      tools = nextTools
      lastMessage = nextLastMessage
      update()
    },
    stop: () => {
      stopped = true
      stopWaiting()
    },
  }
}

export const runConnect = async (
  options: ResolvedConnectOptions,
  logger: Logger,
  // Runs once the agent's program is found, before it starts.
  onAgentResolved: () => Promise<void> = async () => {},
): Promise<void> => {
  const { log } = logger

  const resolveLaunch = async () => {
    try {
      const launch = await resolveAgentLaunch(options.agent, {
        workspace: options.workspace,
        log,
        notify: (line) => printLines([line]),
      })
      if (options.agent.kind === "preset" && launch.id === "gemini") {
        // Gemini's /permissions trust command needs an existing directory.
        await mkdir(options.workspace, { recursive: true })
        if (!(await confirmGeminiWorkspaceTrust(options.workspace, launch.env)))
          throw new ConnectionCancelled()
      }
      return launch
    } catch (err) {
      if (err instanceof ConnectionCancelled || err instanceof AgentNotRunnable)
        throw err
      const reason = err instanceof Error ? err.message : String(err)
      const logFile = logger.getFilePath()
      throw new Error(logFile ? `${reason}\nDetails: ${logFile}` : reason, {
        cause: err,
      })
    }
  }
  const gemini =
    options.pinnedPort === null &&
    options.agent.kind === "preset" &&
    options.agent.id === "gemini"
      ? await resolveLaunch()
      : null

  const browserToken = generateToken()
  const providerSecrets = inheritedProviderSecrets()
  logger.addSecret(browserToken)
  for (const secret of providerSecrets) logger.addSecret(secret)
  let port = 0

  const session = new BridgeSession({
    token: browserToken,
    getPort: () => port,
    consoleOrigin: `${options.consoleUrl}/`,
    getDeadlineMs: toolDeadlineMs,
    log,
    notPairedRecovery: AGENT_MODE_NOT_PAIRED_RECOVERY,
  })

  let fatalShutdown: (kind: string, err: Error) => void = (kind, err) => {
    log("ERROR", `fatal (${kind}) before shutdown wired:`, err)
    process.exit(3)
  }

  // The port comes first, so a taken one fails before the agent is installed
  // or started. No console can pair yet: the token is printed only below,
  // once the agent is attached.
  const ws = await bindWithRetry({
    port: options.pinnedPort?.port ?? (await findFreePort()),
    isPinned: options.pinnedPort !== null,
    ...(options.pinnedPort && { pinnedBy: options.pinnedPort.by }),
    attemptListen: (p) =>
      startWsServer({
        port: p,
        token: browserToken,
        session,
        log,
        onFatalError: (kind, err) => fatalShutdown(kind, err),
      }),
    findFreePort,
    log,
  })
  port = ws.port
  let wsStopPromise: Promise<void> | null = null
  const stopWsOnce = (): Promise<void> => {
    if (!wsStopPromise) {
      try {
        wsStopPromise = Promise.resolve(ws.stop())
      } catch (err) {
        wsStopPromise = Promise.reject(
          err instanceof Error ? err : new Error(String(err)),
        )
      }
      // Rejection is surfaced when callers await stopWsOnce.
      wsStopPromise.catch(() => undefined)
    }
    return wsStopPromise
  }

  const logFile = logger.getFilePath()
  let mcpHttp: Awaited<ReturnType<typeof startQuestdbMcpHttpServer>> | null =
    null
  let watchedChannel: ReturnType<typeof watchConsoleAgentChat> | null = null
  let label: string
  let activeChat: AgentChat
  let shutdownController: ReturnType<typeof createShutdownController>
  try {
    const resolvedLaunch = gemini ?? (await resolveLaunch())
    label = agentLabelOf(resolvedLaunch.label)
    const launch =
      label === resolvedLaunch.label
        ? resolvedLaunch
        : { ...resolvedLaunch, label }
    await onAgentResolved()
    if (!gemini) await mkdir(options.workspace, { recursive: true })

    const store = new AgentSessionStore(
      sessionStorePath(),
      launch,
      options.workspace,
      log,
    )

    const mcpToken = generateToken()
    logger.addSecret(mcpToken)
    const authorization = mcpAuthorizationFor(launch, mcpToken)
    let chat: AgentChat | null = null
    const startedMcpHttp = await startQuestdbMcpHttpServer({
      session,
      token: mcpToken,
      routeOf: (route) => chat?.routeOf(route) ?? null,
      onToolsListed: () => chat?.handleToolsListed(),
      log,
    })
    mcpHttp = startedMcpHttp

    let shuttingDown = false
    const startedChat: AgentChat = new AgentChat({
      info: {
        id: launch.id,
        label,
        cwd: options.workspace,
        ...(options.isDefaultWorkspace ? { isDefaultWorkspace: true } : {}),
      },
      launch,
      questdbMcpServerFor: (route) => ({
        type: "http",
        name: QUESTDB_MCP_SERVER_NAME,
        url: startedMcpHttp.urlFor(route),
        headers: [{ name: "Authorization", value: authorization }],
      }),
      store,
      // Bridge tokens and inherited provider API keys are redacted at logs,
      // stderr, errors, notices, questions, and all outbound chat updates.
      secrets: [browserToken, mcpToken, ...providerSecrets],
      send: (msg) => {
        if (shuttingDown) return false
        if (msg.type === "agent_status")
          watchedChannel?.onAgentStatus(
            msg,
            startedChat.toolsState,
            startedChat.lastMessage,
          )
        return session.sendToBrowser(msg)
      },
      log,
    })
    chat = startedChat
    activeChat = startedChat
    const channel = watchConsoleAgentChat(startedChat, printLines)
    watchedChannel = channel
    session.attachAgentChannel(channel)

    // Register termination handlers before starting the agent so a signal
    // arriving during startup or browser launch stops its process group.
    shutdownController = createShutdownController({
      stopMcp: async () => {
        shuttingDown = true
        channel.stop()
        // Close the WebSocket before stopping the agent so teardown errors cannot
        // reach the console over an open socket and trigger queued follow-ups.
        void stopWsOnce()
        try {
          await startedChat.stop()
        } finally {
          await startedMcpHttp.stop()
        }
      },
      settleWs: () => Promise.resolve(),
      getStopWs: () => stopWsOnce,
      exit: (code) => process.exit(code),
      log,
      stepBudgetMs: 2_000,
      hardBudgetMs: 5_000,
    })
  } catch (err) {
    watchedChannel?.stop()
    try {
      await stopWsOnce()
    } catch (stopErr) {
      log(
        "WARN",
        "failed to close WebSocket server after startup error:",
        stopErr,
      )
    }
    if (mcpHttp) {
      try {
        await mcpHttp.stop()
      } catch (stopErr) {
        log(
          "WARN",
          "failed to close MCP HTTP server after startup error:",
          stopErr,
        )
      }
    }
    throw err
  }
  const { shutdown, requestFatal } = shutdownController
  fatalShutdown = (kind, err) => void requestFatal(kind, err)
  process.on("SIGINT", () => void shutdown("received SIGINT"))
  process.on("SIGTERM", () => void shutdown("received SIGTERM"))
  // Without this the terminal closing would kill the bridge without stopping
  // the agent, which runs in its own process group.
  process.on(
    "SIGHUP",
    () => void shutdown("received SIGHUP: the terminal was closed"),
  )

  activeChat.start()

  const deepLink = session.buildDeepLink()
  printLines([
    "",
    `Let ${label} work in the QuestDB Web Console's AI Assistant`,
    `  Workspace: ${options.workspace}`,
    `  Console:   ${options.consoleUrl}`,
    `  Version:   ${BRIDGE_PACKAGE} v${MCP_BRIDGE_VERSION}`,
    `  Log file:  ${logFile ?? "off"}`,
    "",
    ...(options.isDefaultConsoleUrl
      ? [
          "If you use the Web Console at another address, run `connect` with that address from your browser's address bar, because each address has its own tabs, notebooks and chats.",
          "",
        ]
      : []),
    options.openBrowser
      ? "A Web Console tab should open. If it does not, open this link:"
      : `Open this link to connect ${label} to the Web Console:`,
    `  ${deepLink}`,
    "",
    "Accept the connection there. This terminal tells you once it works in the AI Assistant.",
    "Keep this terminal open while it works. Press Ctrl+C to stop.",
    "",
  ])
  if (options.openBrowser) await openInBrowser(deepLink, log)
}
