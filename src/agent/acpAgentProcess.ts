import { spawn, type ChildProcess } from "node:child_process"
import { win32 } from "node:path"
import { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import * as acp from "@agentclientprotocol/sdk"
import { BRIDGE_PACKAGE } from "../bridgePackage.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { SecretRedactionStream } from "../redactSecrets.js"
import type { Log } from "../types.js"
import type { AgentLaunch } from "./agentPresets.js"

// Each call names the process generation it came from: session ids are only
// unique within one agent process.
export type AcpAgentHandlers = {
  onSessionUpdate: (
    notification: acp.SessionNotification,
    generation: number,
  ) => void
  requestPermission: (
    request: acp.RequestPermissionRequest,
    generation: number,
    signal: AbortSignal,
  ) => Promise<acp.RequestPermissionResponse>
  // A question the agent asks the user, as a form or a link to open.
  elicit: (
    request: acp.CreateElicitationRequest,
    generation: number,
    signal: AbortSignal,
  ) => Promise<acp.CreateElicitationResponse>
  // A link the agent asked the user to open no longer needs opening.
  onElicitationComplete: (elicitationId: string, generation: number) => void
  onExit: (generation: number) => void
}

export type AcpAgentConnection = {
  generation: number
  agent: acp.ClientContext
  capabilities: acp.AgentCapabilities
}

type AcpAgentProcessConfig = {
  launch: AgentLaunch
  cwd: string
  handlers: AcpAgentHandlers
  log: Log
  secrets?: readonly string[]
  stopGraceMs?: number
}

export const MAX_STDERR_LINE_CHARS = 8_192

const INITIALIZE_TIMEOUT_MS = 60_000
const AUTHENTICATE_TIMEOUT_MS = 60_000
// Time given to a stopped agent process group to exit cleanly on SIGTERM before
// escalating to SIGKILL. Fits comfortably inside connect.ts's 2_000ms step
// budget alongside HTTP server teardown.
export const STOP_GRACE_MS = 1_000
const STOP_KILL_WAIT_MS = 500
const GROUP_POLL_MS = 25

// Generations are unique across processes: a conversation's session records
// the generation of the process it lives in, and several processes can run.
let lastGeneration = 0

const AUTH_REQUIRED_CODE = -32000

// Rejects with `onTimeout`'s error when `promise` takes longer than `ms`.
export const withTimeout = async <T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(onTimeout()), ms)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

const isWindows = process.platform === "win32"

const WINDOWS_SYSTEM_ROOT_RE = /^[A-Za-z]:\\Windows$/i
const DEFAULT_WINDOWS_SYSTEM_ROOT = "C:\\Windows"

// Pin taskkill.exe under a validated %SystemRoot%\System32 path so Windows
// teardown never resolves an unqualified executable from process.cwd() or PATH.
export const windowsTaskkillPath = (
  env: NodeJS.ProcessEnv = process.env,
): string => {
  const raw = env.SystemRoot ?? env.SYSTEMROOT ?? DEFAULT_WINDOWS_SYSTEM_ROOT
  const root = WINDOWS_SYSTEM_ROOT_RE.test(raw)
    ? raw
    : DEFAULT_WINDOWS_SYSTEM_ROOT
  return win32.join(root, "System32", "taskkill.exe")
}

// Windows .cmd/.bat shims cannot be spawned directly without a shell; with a
// shell enabled, Node joins the command and args with spaces without quoting
// them, so quote anything cmd.exe would mangle. cmd.exe terminates commands on
// CR/LF even inside quotes, treats `"` (not `\"`) as toggling quote mode, and
// expands %VAR% (and !VAR! when DelayedExpansion is enabled in the registry)
// even inside quotes — none of those can be forwarded safely through cmd.exe
// /d /s /c into a batch shim, so they are rejected up front. Parentheses and
// batch parameter separators (,;=) are quoted too: legacy cmd shims expand
// their arguments inside an IF (...) ELSE (...) block, where a bare ")" in a
// standalone bundle path such as C:\QuestDB(test)\... would terminate the block.
export const winQuote = (a: string): string => {
  if (/[\r\n]/.test(a) || a.includes("\0")) {
    throw new Error(
      "Cannot pass newlines or NUL bytes to a Windows .cmd/.bat launcher",
    )
  }
  if (a.includes('"')) {
    throw new Error(
      'Cannot pass double quotes (") to a Windows .cmd/.bat launcher',
    )
  }
  if (/[%!]/.test(a)) {
    throw new Error(
      "Cannot pass percent (%) or exclamation (!) characters to a Windows .cmd/.bat launcher",
    )
  }
  return a === "" || /[\s&|<>^();=,]/.test(a)
    ? `"${a.replace(/(\\+)$/, "$1$1")}"`
    : a
}

// Windows batch launchers (.cmd/.bat, any case) require spawning through a
// shell. Keep platform injectable so the Windows branch stays covered on every
// CI host.
export const needsWindowsShell = (
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean => platform === "win32" && /\.(cmd|bat)$/i.test(command)

// The command to spawn. Through a shell, Node joins the command and its
// arguments with spaces and cmd.exe splits them again, so paths with spaces or
// metacharacters are quoted to stay whole and unsafe shell characters fail
// closed in winQuote.
export const spawnCommandOf = (
  launch: Pick<AgentLaunch, "command" | "shell">,
): string => {
  if (!launch.shell) return launch.command
  const command = /^"[^"]+"$/.test(launch.command)
    ? launch.command.slice(1, -1)
    : launch.command
  return winQuote(command)
}

export const spawnArgsOf = (
  launch: Pick<AgentLaunch, "args" | "shell">,
): string[] => (launch.shell ? launch.args.map(winQuote) : launch.args)

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost"]
const NO_PROXY_RE = /^no_proxy$/i
const PROXY_RE = /^(https?|all)_proxy$/i

const exemptLoopback = (value = ""): string => {
  const hosts = value.split(/[\s,]+/).filter(Boolean)
  return [...new Set([...hosts, ...LOOPBACK_HOSTS])].join(",")
}

const windowsNoProxy = (env: NodeJS.ProcessEnv): string | undefined => {
  const direct = env.NO_PROXY?.trim() || env.no_proxy?.trim()
  if (direct) return direct
  for (const [name, value] of Object.entries(env)) {
    if (NO_PROXY_RE.test(name) && value?.trim()) return value.trim()
  }
  return undefined
}

// The QuestDB tools are on this computer, where an HTTP proxy cannot reach
// them. Clients read either spelling, so a value set in one is kept in both on
// POSIX; Windows has one case-insensitive spelling, so only NO_PROXY is set.
// It is also set without a proxy variable: Codex reads the system settings then,
// and Claude Code can have a proxy in its own settings.
// The spellings differ for a lone `*`: Codex reads NO_PROXY first and applies
// `*` to host names only, not to 127.0.0.1. Pi, curl and git take `*` only on
// its own, and Windows has one spelling, so they get no proxy to use instead.
const withDirectLoopback = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const win32Env = platform === "win32"
  const upper = win32Env ? windowsNoProxy(env) : env.NO_PROXY || env.no_proxy
  const lower = win32Env ? upper : env.no_proxy || env.NO_PROXY
  const usesNoProxy = upper?.trim() === "*" && lower?.trim() === "*"
  const base = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !NO_PROXY_RE.test(name) && (!usesNoProxy || !PROXY_RE.test(name)),
    ),
  )
  return win32Env
    ? { ...base, NO_PROXY: exemptLoopback(upper) }
    : {
        ...base,
        NO_PROXY: exemptLoopback(upper),
        no_proxy: lower?.trim() === "*" ? "*" : exemptLoopback(lower),
      }
}

export const spawnEnvOf = (
  env: NodeJS.ProcessEnv,
  overrides: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv => {
  const direct = withDirectLoopback(env, platform)
  if (platform !== "win32") return { ...direct, ...overrides }
  const seen = new Map<string, string>()
  const merged: NodeJS.ProcessEnv = {}
  for (const source of [direct, overrides]) {
    for (const [name, value] of Object.entries(source)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      const previous = seen.get(lower)
      if (previous !== undefined && previous !== name) delete merged[previous]
      seen.set(lower, name)
      merged[name] = value
    }
  }
  return merged
}

export const agentStopped = (): Error => new Error("The coding agent stopped.")

// An agent that ends can break its pipes before Node reports the exit. Without
// this, the user would read "write EPIPE" or "ACP connection closed" then.
const agentStreamOf = (stdin: Writable, stdout: Readable): acp.Stream => {
  const writer = (
    Writable.toWeb(stdin) as WritableStream<Uint8Array>
  ).getWriter()
  return acp.ndJsonStream(
    new WritableStream<Uint8Array>({
      write: (chunk) =>
        writer.write(chunk).catch(() => {
          throw agentStopped()
        }),
    }),
    (Readable.toWeb(stdout) as ReadableStream<Uint8Array>).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        flush: (controller) => controller.error(agentStopped()),
      }),
    ),
  )
}

const hasExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null

const isProcessGroupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

const signalPosixTree = (
  pid: number,
  signal: NodeJS.Signals,
  child?: ChildProcess,
): boolean => {
  let signaled = false
  try {
    process.kill(-pid, signal)
    signaled = true
  } catch {
    // Process group may already be gone, or the child left its group.
  }
  if ((!signaled || signal === "SIGKILL") && child && !hasExited(child)) {
    try {
      signaled = child.kill(signal) || signaled
    } catch {
      // Child already exited.
    }
  }
  return signaled
}

const waitForPosixGroupExit = (
  pid: number,
  graceMs: number,
  child?: ChildProcess,
): Promise<void> => {
  const signaled = signalPosixTree(pid, "SIGTERM", child)
  let childDone = child === undefined || hasExited(child)
  if (childDone && (!signaled || !isProcessGroupAlive(pid))) {
    return Promise.resolve()
  }

  const boundedGraceMs = Math.max(0, graceMs)
  return new Promise<void>((resolve) => {
    let finished = false
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setInterval> | undefined

    const isDone = (): boolean => childDone && !isProcessGroupAlive(pid)

    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(graceTimer)
      clearTimeout(killWaitTimer)
      clearInterval(pollTimer)
      if (child) {
        child.off("exit", onChildDone)
        child.off("error", onChildDone)
      }
      resolve()
    }

    const startGroupPoll = (): void => {
      if (pollTimer !== undefined || finished) return
      pollTimer = setInterval(() => {
        if (isDone()) finish()
      }, GROUP_POLL_MS)
      pollTimer.unref()
    }

    const onChildDone = (): void => {
      childDone = true
      if (isDone()) {
        finish()
      } else {
        startGroupPoll()
      }
    }

    const graceTimer = setTimeout(() => {
      if (finished) return
      if (isDone()) {
        finish()
        return
      }
      signalPosixTree(pid, "SIGKILL", child)
      if (isDone()) {
        finish()
        return
      }
      if (childDone) startGroupPoll()
      killWaitTimer = setTimeout(finish, STOP_KILL_WAIT_MS)
      killWaitTimer.unref()
    }, boundedGraceMs)
    graceTimer.unref()

    if (child && !childDone) {
      child.once("exit", onChildDone)
      child.once("error", onChildDone)
    } else {
      startGroupPoll()
    }
  })
}

const waitForWindowsExit = (
  child: ChildProcess,
  graceMs: number,
): Promise<void> => {
  if (child.pid === undefined || hasExited(child)) return Promise.resolve()
  const fallbackKill = (): void => {
    if (!hasExited(child)) {
      try {
        child.kill()
      } catch {
        // Child already exited.
      }
    }
  }
  try {
    const taskkill = windowsTaskkillPath()
    const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
      cwd: win32.dirname(taskkill),
      stdio: "ignore",
      windowsHide: true,
    })
    killer.once("error", fallbackKill)
    killer.once("exit", (code) => {
      if (code !== 0) fallbackKill()
    })
    killer.unref()
  } catch {
    fallbackKill()
  }
  if (hasExited(child)) return Promise.resolve()

  const boundedGraceMs = Math.max(0, graceMs)
  return new Promise<void>((resolve) => {
    let finished = false
    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.off("exit", finish)
      child.off("error", finish)
      resolve()
    }
    const timer = setTimeout(finish, boundedGraceMs)
    timer.unref()
    child.once("exit", finish)
    child.once("error", finish)
  })
}

// The agent runs in its own process group, so stopping it also stops the
// tools and sub-agents it started.
const killProcessTree = (
  child: ChildProcess,
  graceMs: number,
): Promise<void> => {
  if (child.pid === undefined) return Promise.resolve()
  if (isWindows) return waitForWindowsExit(child, graceMs)
  return waitForPosixGroupExit(child.pid, graceMs, child)
}

// The tools and sub-agents a process group leader started keep running after
// it exits, and killProcessTree no longer reaches them.
const killOrphanedGroup = (
  pid: number | undefined,
  graceMs: number,
): Promise<void> => {
  if (isWindows || pid === undefined) return Promise.resolve()
  return waitForPosixGroupExit(pid, graceMs)
}

const GROK_API_KEY_AUTH_METHOD = "xai.api_key"

// An agent that offers the preset's auth method is asked to use it. It signs
// in with the credentials its own CLI stored; one that has none can hang
// waiting for an interactive sign-in, so that counts as not signed in.
const authenticateWith = async (
  agent: acp.ClientContext,
  initialized: acp.InitializeResponse,
  launch: AgentLaunch,
): Promise<void> => {
  if (launch.id === "grok") {
    const defaultMethod = (
      initialized._meta as { defaultAuthMethodId?: unknown } | null | undefined
    )?.defaultAuthMethodId
    // Respect Grok's active cached login first; only fall back to xai.api_key
    // when XAI_API_KEY is present, and never proactively invoke browser OAuth.
    if (typeof defaultMethod === "string" && defaultMethod.trim()) return
    if (!(launch.env.XAI_API_KEY ?? process.env.XAI_API_KEY)?.trim()) return
    await withTimeout(
      agent.request("authenticate", { methodId: GROK_API_KEY_AUTH_METHOD }),
      AUTHENTICATE_TIMEOUT_MS,
      () =>
        Object.assign(new Error("Authentication required"), {
          code: AUTH_REQUIRED_CODE,
        }),
    )
    return
  }
  const methodId = launch.authMethodId
  if (!methodId) return
  const method = initialized.authMethods?.find((item) => item.id === methodId)
  if (!method || (method as { type?: unknown }).type === "terminal") {
    return
  }
  await withTimeout(
    agent.request("authenticate", { methodId }),
    AUTHENTICATE_TIMEOUT_MS,
    () =>
      Object.assign(new Error("Authentication required"), {
        code: AUTH_REQUIRED_CODE,
      }),
  )
}

const pipeAgentStderr = (
  stderr: Readable,
  log: Log,
  secrets?: readonly string[],
): void => {
  const decoder = new StringDecoder("utf8")
  const redactor = new SecretRedactionStream(secrets)
  let pending = ""
  let flushed = false

  const emit = (text: string): void => {
    if (!text) return
    pending += text
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "")
        pending = pending.slice(newline + 1)
        log("DEBUG", `[agent] ${line}`)
        continue
      }
      if (pending.length < MAX_STDERR_LINE_CHARS) break
      log("DEBUG", `[agent] ${pending.slice(0, MAX_STDERR_LINE_CHARS)}`)
      pending = pending.slice(MAX_STDERR_LINE_CHARS)
    }
  }

  stderr.on("data", (chunk: Buffer) => {
    emit(redactor.push(decoder.write(chunk)))
  })

  const flush = (): void => {
    if (flushed) return
    flushed = true
    emit(redactor.push(decoder.end()) + redactor.flush())
    const tail = pending.replace(/\r$/, "")
    pending = ""
    if (tail) log("DEBUG", `[agent] ${tail}`)
  }

  stderr.once("end", flush)
  stderr.once("close", flush)
}

export class AcpAgentProcess {
  private live: Promise<AcpAgentConnection> | null = null
  private generation = ++lastGeneration
  private disposed = false
  // The running process, known from the moment it spawns, so stop() and a
  // failed start can always end it.
  private running: { child: ChildProcess; close: () => void } | null = null
  // In-flight process-group teardowns (from stop(), failed starts, or crashed
  // leaders' orphaned groups) so concurrent stop() calls wait for them too.
  private readonly pendingStops = new Set<Promise<void>>()

  constructor(private config: AcpAgentProcessConfig) {}

  private get stopGraceMs(): number {
    return this.config.stopGraceMs ?? STOP_GRACE_MS
  }

  private trackStop(stopping: Promise<void>): Promise<void> {
    const tracked = stopping.finally(() => {
      this.pendingStops.delete(tracked)
    })
    this.pendingStops.add(tracked)
    return tracked
  }

  connection(): Promise<AcpAgentConnection> {
    if (this.disposed) return Promise.reject(agentStopped())
    if (!this.live) {
      // A start that fails after stop() must not drop the process started
      // since: only the failed start clears its own promise.
      const live: Promise<AcpAgentConnection> = this.spawnAndInitialize().catch(
        (err: unknown) => {
          if (this.live === live) this.live = null
          throw err
        },
      )
      this.live = live
    }
    return this.live
  }

  // Retires the current generation first, so its exit is not reported as a
  // crash, then ends the process even if it is still starting.
  async stop(): Promise<void> {
    this.live = null
    this.generation = ++lastGeneration
    await Promise.all([this.endRunning(), ...this.pendingStops])
  }

  // Permanently stops this process slot so later connection() calls cannot
  // spawn a new child during or after shutdown or eviction.
  async dispose(): Promise<void> {
    this.disposed = true
    await this.stop()
  }

  async whenSettled(): Promise<void> {
    while (this.pendingStops.size > 0) {
      await Promise.all([...this.pendingStops])
    }
  }

  private authenticate(
    agent: acp.ClientContext,
    initialized: acp.InitializeResponse,
  ): Promise<void> {
    return authenticateWith(agent, initialized, this.config.launch)
  }

  private endRunning(): Promise<void> {
    const running = this.running
    this.running = null
    if (!running) return Promise.resolve()
    running.close()
    running.child.stdin?.destroy()
    return this.trackStop(killProcessTree(running.child, this.stopGraceMs))
  }

  private async spawnAndInitialize(): Promise<AcpAgentConnection> {
    if (this.disposed) throw agentStopped()
    // The process before it can still be exiting.
    void this.endRunning()
    const { launch, cwd, handlers, log, secrets } = this.config
    const generation = (this.generation = ++lastGeneration)
    log("INFO", `starting agent: ${launch.label}`)
    log("DEBUG", `agent command: ${launch.command} ${launch.args.join(" ")}`)

    const child = spawn(spawnCommandOf(launch), spawnArgsOf(launch), {
      cwd,
      env: spawnEnvOf(process.env, launch.env),
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
      shell: launch.shell ?? false,
    })
    pipeAgentStderr(child.stderr, log, secrets)

    const connection = acp
      .client({ name: BRIDGE_PACKAGE })
      .onNotification("session/update", ({ params }) =>
        handlers.onSessionUpdate(params, generation),
      )
      .onRequest("session/request_permission", ({ params, signal }) =>
        handlers.requestPermission(params, generation, signal),
      )
      .onRequest("elicitation/create", ({ params, signal }) =>
        handlers.elicit(params, generation, signal),
      )
      .onNotification("elicitation/complete", ({ params }) =>
        handlers.onElicitationComplete(params.elicitationId, generation),
      )
      .connect(agentStreamOf(child.stdin, child.stdout))

    this.running = { child, close: () => connection.close(agentStopped()) }
    let ready = false

    const reportExit = (): void => {
      if (this.generation !== generation) return
      this.generation = ++lastGeneration
      this.live = null
      if (ready) handlers.onExit(generation)
    }
    const forget = (reason: Error): void => {
      connection.close(reason)
      child.stdin?.destroy()
      reportExit()
    }
    child.once("error", (err) => {
      log("ERROR", `agent process error: ${err.message}`)
      if (this.running?.child === child) this.running = null
      forget(err)
    })
    child.once("exit", (code, signal) => {
      log("WARN", `agent process exited (code=${code}, signal=${signal})`)
      // An exit stop() caused already signalled the group.
      if (this.running?.child === child) {
        this.running = null
        void this.trackStop(killOrphanedGroup(child.pid, this.stopGraceMs))
      }
      forget(agentStopped())
    })

    let initialized: acp.InitializeResponse
    try {
      initialized = await withTimeout(
        connection.agent.request("initialize", {
          protocolVersion: acp.PROTOCOL_VERSION,
          // Forms carry the agents' questions to the user; without them,
          // agents answer their own questions or ask in plain text.
          // Notices keep the agent's own warnings out of its replies.
          clientCapabilities: {
            // Links let an agent, or a service it connects to, send the user
            // to a page, like a sign-in.
            elicitation: { form: {}, url: {} },
            session: { notices: {} },
          },
          clientInfo: { name: BRIDGE_PACKAGE, version: MCP_BRIDGE_VERSION },
        }),
        INITIALIZE_TIMEOUT_MS,
        () => new Error(`${launch.label} did not start within a minute.`),
      )
      await this.authenticate(connection.agent, initialized)
    } catch (err) {
      // Retired before it is ended, like stop(): the exit that follows is the
      // bridge's doing, not a crash that would replace this error with "The
      // agent stopped".
      if (this.generation === generation) {
        this.generation = ++lastGeneration
        await this.endRunning()
      }
      throw err
    }
    if (this.disposed || this.generation !== generation) {
      throw agentStopped()
    }
    ready = true
    // Without its connection the agent is gone, also while its process has not
    // exited. It can still say why it ends, so it gets a moment to exit.
    connection.signal.addEventListener("abort", () => {
      const graceEnd = new Promise<void>((resolve) => {
        const onDone = (): void => {
          clearTimeout(timer)
          child.off("exit", onDone)
          child.off("error", onDone)
          resolve()
        }
        const timer = setTimeout(() => {
          child.off("exit", onDone)
          child.off("error", onDone)
          if (this.running?.child === child) {
            void this.endRunning().finally(resolve)
          } else {
            resolve()
          }
        }, this.stopGraceMs)
        timer.unref()
        if (hasExited(child)) {
          onDone()
        } else {
          child.once("exit", onDone)
          child.once("error", onDone)
        }
      })
      void this.trackStop(graceEnd)
      reportExit()
    })
    log(
      "INFO",
      `agent ready: ${initialized.agentInfo?.title ?? launch.label} ${initialized.agentInfo?.version ?? ""}`,
    )

    return {
      generation,
      agent: connection.agent,
      capabilities: initialized.agentCapabilities ?? {},
    }
  }
}
