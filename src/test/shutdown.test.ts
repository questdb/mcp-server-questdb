import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentChat } from "../agent/agentChat.js"
import { inheritedProviderSecrets, runConnect } from "../agent/connect.js"
import * as mcpHttpServer from "../agent/questdbMcpHttpServer.js"
import { BridgeSession, type BrowserConn } from "../bridgeSession.js"
import { Logger } from "../logger.js"
import * as openBrowser from "../openBrowser.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import * as sessionStore from "../sessionStore.js"
import { createShutdownController } from "../shutdown.js"
import type { AnyMessage } from "../types.js"
import * as wsServer from "../wsServer.js"

const FAKE_AGENT = fileURLToPath(
  new URL("./fixtures/fakeAgent.mjs", import.meta.url),
)

const { realFs } = vi.hoisted(() => ({
  realFs: {} as {
    writeSync: (typeof import("node:fs"))["writeSync"]
  },
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  realFs.writeSync = actual.writeSync
  return {
    ...actual,
    writeSync: vi.fn(actual.writeSync),
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.mocked(writeSync).mockReset().mockImplementation(realFs.writeSync)
})

const defaults = {
  log: () => {},
  settleWs: () => Promise.resolve(),
  stepBudgetMs: 2_000,
  hardBudgetMs: 5_000,
}

describe("createShutdownController", () => {
  it("stops the MCP server then the WS server once, and exits 0", async () => {
    // Given a controller over recording stubs
    const order: string[] = []
    const exit = vi.fn()
    const stopMcp = vi.fn(() => {
      order.push("mcp")
      return Promise.resolve()
    })
    const stopWs = vi.fn(() => {
      order.push("ws")
      return Promise.resolve()
    })
    const controller = createShutdownController({
      ...defaults,
      stopMcp,
      getStopWs: () => stopWs,
      exit,
    })

    // When shutdown runs
    await controller.shutdown("test")

    // Then both stops run in order and the process exits 0
    expect(order).toEqual(["mcp", "ws"])
    expect(stopMcp).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it("is idempotent — a second shutdown does nothing", async () => {
    // Given a controller already asked to shut down
    const exit = vi.fn()
    const stopMcp = vi.fn(() => Promise.resolve())
    const controller = createShutdownController({
      ...defaults,
      stopMcp,
      getStopWs: () => null,
      exit,
    })

    // When shutdown is invoked twice
    await Promise.all([
      controller.shutdown("test"),
      controller.shutdown("test"),
    ])

    // Then the stop and exit happen exactly once
    expect(stopMcp).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it("skips the WS step when no server is bound", async () => {
    // Given a controller with no WS server
    const exit = vi.fn()
    const controller = createShutdownController({
      ...defaults,
      stopMcp: () => Promise.resolve(),
      getStopWs: () => null,
      exit,
    })

    // When shutdown runs
    await controller.shutdown("test")

    // Then it still exits cleanly
    expect(exit).toHaveBeenCalledWith(0)
  })

  it("closes a WS server that finishes binding during shutdown", async () => {
    // A shutdown racing the first pairing: getStopWs() is null until the
    // in-flight bind resolves. settleWs awaits that bind, after which getStopWs
    // returns the freshly-bound server so it actually gets closed.
    const exit = vi.fn()
    const stopWs = vi.fn(() => Promise.resolve())
    let bound: (() => Promise<void>) | null = null
    const settleWs = vi.fn(() => {
      bound = stopWs // the bind completed mid-shutdown
      return Promise.resolve()
    })
    const controller = createShutdownController({
      ...defaults,
      stopMcp: () => Promise.resolve(),
      settleWs,
      getStopWs: () => bound,
      exit,
    })

    await controller.shutdown("test")

    // settle ran before getStopWs, so the mid-bind socket was observed + closed.
    expect(settleWs).toHaveBeenCalledTimes(1)
    expect(stopWs).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(0)
  })

  it("exits 3 on an fd-exhaustion fatal", async () => {
    // Given a controller
    const exit = vi.fn()
    const controller = createShutdownController({
      ...defaults,
      stopMcp: () => Promise.resolve(),
      getStopWs: () => null,
      exit,
    })

    // When a fatal fd-exhaustion is reported
    await controller.requestFatal("fd-exhaustion", new Error("EMFILE"))

    // Then the process exits with code 3
    expect(exit).toHaveBeenCalledWith(3)
  })

  it("exits 0 on a non-fd-exhaustion fatal", async () => {
    // Given a controller
    const exit = vi.fn()
    const controller = createShutdownController({
      ...defaults,
      stopMcp: () => Promise.resolve(),
      getStopWs: () => null,
      exit,
    })

    // When some other fatal is reported
    await controller.requestFatal("other", new Error("boom"))

    // Then the default exit code 0 is used
    expect(exit).toHaveBeenCalledWith(0)
  })

  it("does not let a hanging stop step block the exit", async () => {
    // Given a stopMcp that never resolves and a short step budget
    vi.useFakeTimers()
    const exit = vi.fn()
    const controller = createShutdownController({
      ...defaults,
      stopMcp: () => new Promise<void>(() => {}),
      getStopWs: () => null,
      exit,
      stepBudgetMs: 50,
      hardBudgetMs: 1_000,
    })

    // When shutdown runs and the step budget elapses
    const done = controller.shutdown("test")
    await vi.advanceTimersByTimeAsync(60)
    await done

    // Then the budget timeout lets shutdown complete and exit
    expect(exit).toHaveBeenCalledWith(0)
  })

  it("logs why it shuts down, what went wrong on the way, and the exit code", async () => {
    // Given a WebSocket server that hangs and an MCP server that fails to stop
    vi.useFakeTimers()
    const log = vi.fn()
    const controller = createShutdownController({
      ...defaults,
      log,
      stopMcp: () => Promise.reject(new Error("agent did not exit")),
      getStopWs: () => () => new Promise<void>(() => {}),
      exit: vi.fn(),
    })

    // When
    const done = controller.shutdown("received SIGTERM")
    await vi.advanceTimersByTimeAsync(defaults.stepBudgetMs)
    await done

    // Then
    expect(log.mock.calls).toEqual([
      ["INFO", "shutting down: received SIGTERM"],
      ["WARN", "shutdown: stopping the MCP server failed: agent did not exit"],
      [
        "WARN",
        `shutdown: stopping the WebSocket server did not finish within ${defaults.stepBudgetMs}ms`,
      ],
      ["INFO", "exiting with code 0"],
    ])
  })
})

describe("runConnect", () => {
  it("remembers its agent, opens the console, and closes the WebSocket before stopping the agent so shutdown never triggers queued follow-ups", async () => {
    // Given runConnect with a paired browser running a streaming turn
    const dir = mkdtempSync(join(tmpdir(), "connect-shutdown-ws-order-"))
    const pidFile = join(dir, "agent.pids")
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
    vi.stubEnv("LOG_PATH", join(dir, "logs"))

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const before = new Map(
      signals.map((sig) => [sig, new Set(process.listeners(sig))]),
    )
    const added = (sig: (typeof signals)[number]) =>
      process.listeners(sig).filter((fn) => !before.get(sig)!.has(fn))

    const events: string[] = []
    let capturedSession: BridgeSession | null = null
    let capturedToken = ""
    let wsClosed = false
    const received: AnyMessage[] = []

    const stopWs = vi.fn(() => {
      events.push("ws.stop")
      wsClosed = true
      return Promise.resolve()
    })
    const stopMcpHttp = vi.fn(() => {
      events.push("mcpHttp.stop")
      return Promise.resolve()
    })
    vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_214)
    vi.spyOn(wsServer, "startWsServer").mockImplementation((cfg) => {
      capturedSession = cfg.session
      capturedToken = cfg.token
      return Promise.resolve({ stop: stopWs })
    })
    vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
      urlFor: (route: string) => `http://127.0.0.1:43215/${route}`,
      stop: stopMcpHttp,
    })

    const origChatStop = Object.getOwnPropertyDescriptor(
      AgentChat.prototype,
      "stop",
    )?.value as (this: AgentChat) => Promise<void>
    vi.spyOn(AgentChat.prototype, "stop").mockImplementation(function (
      this: AgentChat,
    ) {
      events.push("chat.stop")
      return origChatStop.call(this)
    })

    let resolveExit!: (code: number | undefined) => void
    const exited = new Promise<number | undefined>((r) => (resolveExit = r))
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      events.push(`exit(${code})`)
      resolveExit(code)
    }) as never)

    const readPids = (): number[] =>
      existsSync(pidFile)
        ? readFileSync(pidFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map(Number)
        : []
    const onAgentResolved = vi.fn(() => Promise.resolve())
    const openInBrowser = vi
      .spyOn(openBrowser, "openInBrowser")
      .mockResolvedValue(true)

    try {
      await runConnect(
        {
          agent: {
            kind: "custom",
            launch: {
              id: "custom-ws-order",
              label: "Fake Agent",
              command: process.execPath,
              args: [FAKE_AGENT],
              env: { FAKE_AGENT_PID_FILE: pidFile },
            },
          },
          workspace: dir,
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
          pinnedPort: null,
          openBrowser: true,
        },
        new Logger({ stderrLevel: "ERROR" }),
        onAgentResolved,
      )

      expect(onAgentResolved).toHaveBeenCalledTimes(1)
      expect(openInBrowser.mock.calls[0][0]).toContain(capturedToken)
      expect(capturedSession).not.toBeNull()
      const session = capturedSession!
      let followUpTriggered = false
      const conn: BrowserConn = {
        send: (msg) => {
          if (wsClosed) return false
          received.push(msg)
          if (
            msg.type === "agent_turn_end" &&
            msg.result.outcome === "failed"
          ) {
            followUpTriggered = true
            session.handleMessage({
              v: MCP_BRIDGE_VERSION,
              type: "agent_prompt",
              conversationId: "c1",
              turnId: "t-followup",
              prompt: [{ type: "text", text: "queued" }],
            })
          }
          return true
        },
        close: () => {
          wsClosed = true
        },
        terminate: () => {
          wsClosed = true
        },
      }
      session.attachBrowser(conn)
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "hello",
        token: capturedToken,
        userAgent: "test",
        expectedBridgeVersion: MCP_BRIDGE_VERSION,
        consoleOrigin: "http://localhost:9000",
        tools: [],
        permissions: { grantSchemaAccess: true, read: true, write: false },
      })
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) => m.type === "agent_status" && m.state === "ready",
          ),
        ).toBe(true)
      })
      const [pid1] = readPids()
      expect(pid1).toBeGreaterThan(0)

      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: [{ type: "text", text: "slow" }],
      })
      await vi.waitFor(() => {
        expect(
          received.some((m) => m.type === "agent_update" && m.turnId === "t1"),
        ).toBe(true)
      })

      // When SIGTERM shuts down connect
      const sigterm = added("SIGTERM")
      expect(sigterm).toHaveLength(1)
      ;(sigterm[0] as () => void)()

      await expect(exited).resolves.toBe(0)

      // Then WS stopped before agent teardown, no failure frame triggered a follow-up, and no second process spawned
      expect(events).toEqual([
        "ws.stop",
        "chat.stop",
        "mcpHttp.stop",
        "exit(0)",
      ])
      expect(followUpTriggered).toBe(false)
      expect(stopWs).toHaveBeenCalledTimes(1)
      expect(stopMcpHttp).toHaveBeenCalledTimes(1)
      expect(exitSpy).toHaveBeenCalledWith(0)
      expect(readPids()).toEqual([pid1])
      expect(() => process.kill(pid1, 0)).toThrow()
    } finally {
      for (const sig of signals) {
        for (const fn of added(sig)) process.removeListener(sig, fn)
      }
      for (const pid of readPids()) {
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL")
        } catch {
          /* already exited */
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("survives EPIPE on stderr when printing the banner and console status updates", async () => {
    // Given stderr rejects synchronous writes with EPIPE
    const dir = mkdtempSync(join(tmpdir(), "connect-epipe-"))
    const pidFile = join(dir, "agent.pids")
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
    vi.stubEnv("LOG_PATH", join(dir, "logs"))

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const before = new Map(
      signals.map((sig) => [sig, new Set(process.listeners(sig))]),
    )
    const added = (sig: (typeof signals)[number]) =>
      process.listeners(sig).filter((fn) => !before.get(sig)!.has(fn))

    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
    vi.mocked(writeSync).mockImplementation((fd, ...rest) => {
      if (fd === process.stderr.fd) throw epipe
      return (realFs.writeSync as (...args: unknown[]) => number)(fd, ...rest)
    })

    let capturedSession: BridgeSession | null = null
    let capturedToken = ""
    const stopWs = vi.fn(() => Promise.resolve())
    const stopMcpHttp = vi.fn(() => Promise.resolve())
    vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_216)
    vi.spyOn(wsServer, "startWsServer").mockImplementation((cfg) => {
      capturedSession = cfg.session
      capturedToken = cfg.token
      return Promise.resolve({ stop: stopWs })
    })
    vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
      urlFor: (route: string) => `http://127.0.0.1:43217/${route}`,
      stop: stopMcpHttp,
    })

    let resolveExit!: (code: number | undefined) => void
    const exited = new Promise<number | undefined>((r) => (resolveExit = r))
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => resolveExit(code)) as never)

    const readPids = (): number[] =>
      existsSync(pidFile)
        ? readFileSync(pidFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map(Number)
        : []

    try {
      // When runConnect prints its startup banner and later prints Connected on agent_settings
      await runConnect(
        {
          agent: {
            kind: "custom",
            launch: {
              id: "custom-epipe",
              label: "Fake Agent",
              command: process.execPath,
              args: [FAKE_AGENT],
              env: { FAKE_AGENT_PID_FILE: pidFile },
            },
          },
          workspace: dir,
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
          pinnedPort: null,
          openBrowser: false,
        },
        new Logger({ stderrLevel: "ERROR" }),
      )

      const session = capturedSession!
      const received: AnyMessage[] = []
      session.attachBrowser({
        send: (msg) => {
          received.push(msg)
          return true
        },
        close: () => undefined,
        terminate: () => undefined,
      })
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "hello",
        token: capturedToken,
        userAgent: "test",
        expectedBridgeVersion: MCP_BRIDGE_VERSION,
        consoleOrigin: "http://localhost:9000",
        tools: [],
        permissions: { grantSchemaAccess: true, read: true, write: false },
      })
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) => m.type === "agent_status" && m.state === "ready",
          ),
        ).toBe(true)
      })
      const [pid1] = readPids()

      // Sending agent_settings triggers watchConsoleAgentChat -> printLines (which hits EPIPE)
      expect(() =>
        session.handleMessage({
          v: MCP_BRIDGE_VERSION,
          type: "agent_settings",
          model: null,
          effort: null,
        }),
      ).not.toThrow()

      // Then connect stays healthy, answers a prompt, and shuts down cleanly on SIGTERM
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t-ok",
        prompt: [{ type: "text", text: "hello" }],
      })
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) =>
              m.type === "agent_turn_end" &&
              m.turnId === "t-ok" &&
              m.result.outcome === "completed",
          ),
        ).toBe(true)
      })

      const sigterm = added("SIGTERM")
      expect(sigterm).toHaveLength(1)
      ;(sigterm[0] as () => void)()
      await expect(exited).resolves.toBe(0)
      expect(stopMcpHttp).toHaveBeenCalledTimes(1)
      expect(stopWs).toHaveBeenCalledTimes(1)
      expect(exitSpy).toHaveBeenCalledWith(0)
      expect(() => process.kill(pid1, 0)).toThrow()
    } finally {
      for (const sig of signals) {
        for (const fn of added(sig)) process.removeListener(sig, fn)
      }
      for (const pid of readPids()) {
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL")
        } catch {
          /* already exited */
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("registers trimmed provider API keys in logger and AgentChat secrets across logs, stderr, and tool updates", async () => {
    // Given runConnect with exported XAI_API_KEY and GEMINI_API_KEY that do not match KNOWN_KEYS regex prefixes
    const dir = mkdtempSync(join(tmpdir(), "connect-xai-redact-"))
    const pidFile = join(dir, "agent.pids")
    const logFile = join(dir, "connect.log")
    const rawKey = "dummy-secret-placeholder-12345"
    const geminiKey = "gemini-dummy-placeholder-67890"
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
    vi.stubEnv("LOG_LEVEL", "DEBUG")
    vi.stubEnv("LOG_PATH", logFile)
    vi.stubEnv("XAI_API_KEY", `  ${rawKey}  `)
    vi.stubEnv("GEMINI_API_KEY", ` ${geminiKey} `)
    expect(
      inheritedProviderSecrets({
        XAI_API_KEY: `  ${rawKey}  `,
        GEMINI_API_KEY: ` ${geminiKey} `,
        OPENAI_API_KEY: "short",
      }),
    ).toEqual([rawKey, geminiKey])

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const before = new Map(
      signals.map((sig) => [sig, new Set(process.listeners(sig))]),
    )
    const added = (sig: (typeof signals)[number]) =>
      process.listeners(sig).filter((fn) => !before.get(sig)!.has(fn))

    let capturedSession: BridgeSession | null = null
    let capturedToken = ""
    vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_218)
    vi.spyOn(wsServer, "startWsServer").mockImplementation((cfg) => {
      capturedSession = cfg.session
      capturedToken = cfg.token
      return Promise.resolve({ stop: () => Promise.resolve() })
    })
    vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
      urlFor: (route: string) => `http://127.0.0.1:43219/${route}`,
      stop: () => Promise.resolve(),
    })

    let resolveExit!: (code: number | undefined) => void
    const exited = new Promise<number | undefined>((r) => (resolveExit = r))
    vi.spyOn(process, "exit").mockImplementation(((code?: number) =>
      resolveExit(code)) as never)

    const readPids = (): number[] =>
      existsSync(pidFile)
        ? readFileSync(pidFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map(Number)
        : []

    try {
      const logger = new Logger({ stderrLevel: "ERROR" })
      await runConnect(
        {
          agent: {
            kind: "custom",
            launch: {
              id: "custom-xai-redact",
              label: "Fake Agent",
              command: process.execPath,
              args: [FAKE_AGENT],
              env: { FAKE_AGENT_PID_FILE: pidFile },
            },
          },
          workspace: dir,
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
          pinnedPort: null,
          openBrowser: false,
        },
        logger,
      )

      // When logging directly and running a turn whose agent echoes XAI_API_KEY to stderr and a failed tool_call_update
      logger.log("INFO", `direct log: ${rawKey} ${geminiKey}`)
      const session = capturedSession!
      const received: AnyMessage[] = []
      session.attachBrowser({
        send: (msg) => {
          received.push(msg)
          return true
        },
        close: () => undefined,
        terminate: () => undefined,
      })
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "hello",
        token: capturedToken,
        userAgent: "test",
        expectedBridgeVersion: MCP_BRIDGE_VERSION,
        consoleOrigin: "http://localhost:9000",
        tools: [],
        permissions: { grantSchemaAccess: true, read: true, write: false },
      })
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) => m.type === "agent_status" && m.state === "ready",
          ),
        ).toBe(true)
      })
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t-redact",
        prompt: [{ type: "text", text: "failtool" }],
      })
      await vi.waitFor(() => {
        expect(
          received.some(
            (m) =>
              m.type === "agent_turn_end" &&
              m.turnId === "t-redact" &&
              m.result.outcome === "completed",
          ),
        ).toBe(true)
      })

      const sigterm = added("SIGTERM")
      expect(sigterm).toHaveLength(1)
      ;(sigterm[0] as () => void)()
      await expect(exited).resolves.toBe(0)

      // Then logger lines, agent stderr, and failed tool updates all redact the key
      const activeLogFile = logger.getFilePath()
      expect(activeLogFile).not.toBeNull()
      const logText = readFileSync(activeLogFile!, "utf8")
      expect(logText).toContain("direct log: [redacted] [redacted]")
      expect(logText).toContain("[agent] stderr leak: [redacted]")
      expect(logText).not.toContain(rawKey)
      expect(logText).not.toContain(geminiKey)

      const failedTool = received.find(
        (m) =>
          m.type === "agent_update" &&
          m.update.kind === "tool_call_update" &&
          m.update.status === "failed",
      )
      expect(failedTool).toBeDefined()
      expect(JSON.stringify(failedTool)).toContain("[redacted]")
      expect(JSON.stringify(failedTool)).not.toContain(rawKey)
    } finally {
      for (const sig of signals) {
        for (const fn of added(sig)) process.removeListener(sig, fn)
      }
      for (const pid of readPids()) {
        try {
          process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL")
        } catch {
          /* already exited */
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("runConnect startup cleanup", () => {
  const customOptions = (workspace: string) => ({
    agent: {
      kind: "custom" as const,
      launch: {
        id: "custom-startup-cleanup",
        label: "Startup Cleanup Agent",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        env: {},
      },
    },
    workspace,
    isDefaultWorkspace: false,
    consoleUrl: "http://localhost:9000",
    isDefaultConsoleUrl: false,
    pinnedPort: null,
    openBrowser: false,
  })

  it("closes both WS and MCP HTTP servers if wiring fails before shutdown takes ownership", async () => {
    const dir = mkdtempSync(join(tmpdir(), "connect-cleanup-attach-"))
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
    vi.stubEnv("LOG_PATH", join(dir, "logs"))

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const before = new Map(
      signals.map((sig) => [sig, process.listeners(sig).length]),
    )

    const stopWs = vi.fn(() => Promise.resolve())
    const stopMcpHttp = vi.fn(() => Promise.resolve())
    vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_228)
    vi.spyOn(wsServer, "startWsServer").mockResolvedValue({ stop: stopWs })
    vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
      urlFor: (route: string) => `http://127.0.0.1:43229/${route}`,
      stop: stopMcpHttp,
    })
    vi.spyOn(BridgeSession.prototype, "attachAgentChannel").mockImplementation(
      () => {
        throw new Error("attach channel failed")
      },
    )

    try {
      await expect(
        runConnect(customOptions(dir), new Logger({ stderrLevel: "ERROR" })),
      ).rejects.toThrow("attach channel failed")

      expect(stopWs).toHaveBeenCalledTimes(1)
      expect(stopMcpHttp).toHaveBeenCalledTimes(1)
      for (const sig of signals) {
        expect(process.listeners(sig).length).toBe(before.get(sig))
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
