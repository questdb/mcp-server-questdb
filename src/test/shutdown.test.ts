import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentChat } from "../agent/agentChat.js"
import { runConnect } from "../agent/connect.js"
import * as mcpHttpServer from "../agent/questdbMcpHttpServer.js"
import { Logger } from "../logger.js"
import * as openBrowser from "../openBrowser.js"
import * as sessionStore from "../sessionStore.js"
import { createShutdownController } from "../shutdown.js"
import * as wsServer from "../wsServer.js"

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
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

describe("runConnect shutdown signals", () => {
  it("registers termination handlers before chat.start and stops the agent during openInBrowser", async () => {
    // Given runConnect with a real detached agent process and an in-flight openInBrowser
    const dir = mkdtempSync(join(tmpdir(), "connect-shutdown-"))
    const pidFile = join(dir, "agent.pid")
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
    vi.stubEnv("LOG_PATH", join(dir, "logs"))

    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    const before = new Map(
      signals.map((sig) => [sig, new Set(process.listeners(sig))]),
    )
    const added = (sig: (typeof signals)[number]) =>
      process.listeners(sig).filter((fn) => !before.get(sig)!.has(fn))

    const stopWs = vi.fn(() => Promise.resolve())
    const stopMcpHttp = vi.fn(() => Promise.resolve())
    vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_210)
    vi.spyOn(wsServer, "startWsServer").mockResolvedValue({ stop: stopWs })
    vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
      urlFor: (route: string) => `http://127.0.0.1:43211/${route}`,
      stop: stopMcpHttp,
    })

    let onBrowserStart!: () => void
    const browserStarted = new Promise<void>((r) => (onBrowserStart = r))
    let finishBrowser!: () => void
    const browserDone = new Promise<boolean>(
      (r) => (finishBrowser = () => r(true)),
    )
    vi.spyOn(openBrowser, "openInBrowser").mockImplementation(() => {
      onBrowserStart()
      return browserDone
    })

    let resolveExit!: (code: number | undefined) => void
    const exited = new Promise<number | undefined>((r) => (resolveExit = r))
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(((code?: number) => resolveExit(code)) as never)

    let signalsAtStart: Record<string, number> = {}
    const origStart = Object.getOwnPropertyDescriptor(
      AgentChat.prototype,
      "start",
    )?.value as (this: AgentChat) => void
    vi.spyOn(AgentChat.prototype, "start").mockImplementation(function (
      this: AgentChat,
    ) {
      signalsAtStart = Object.fromEntries(
        signals.map((sig) => [sig, added(sig).length]),
      )
      origStart.call(this)
    })

    let agentPid: number | undefined
    let connecting: Promise<void> | undefined
    try {
      connecting = runConnect(
        {
          agent: {
            kind: "custom",
            launch: {
              id: "custom-test",
              label: "Test Agent",
              command: process.execPath,
              args: [
                "-e",
                `require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 10_000)`,
                pidFile,
              ],
              env: {},
            },
          },
          workspace: dir,
          consoleOrigin: "http://localhost:9000",
          consoleUrl: "http://localhost:9000",
          pinnedPort: null,
          openBrowser: true,
        },
        new Logger({ stderrLevel: "ERROR" }),
      )

      // When openInBrowser is in flight and the detached agent has spawned
      await browserStarted
      await vi.waitFor(() => {
        const text = readFileSync(pidFile, "utf8").trim()
        expect(text).not.toBe("")
        agentPid = Number(text)
      })

      // Then all termination handlers were registered before chat.start()
      expect(signalsAtStart).toEqual({ SIGINT: 1, SIGTERM: 1, SIGHUP: 1 })

      // And SIGTERM during openInBrowser shuts down and stops the agent process
      const sigterm = added("SIGTERM")
      expect(sigterm).toHaveLength(1)
      ;(sigterm[0] as () => void)()

      await expect(exited).resolves.toBe(0)
      expect(stopMcpHttp).toHaveBeenCalledTimes(1)
      expect(stopWs).toHaveBeenCalledTimes(1)
      expect(exitSpy).toHaveBeenCalledWith(0)
      await vi.waitFor(() => {
        expect(() => process.kill(agentPid!, 0)).toThrow()
      })

      finishBrowser()
      await connecting
    } finally {
      finishBrowser()
      await connecting?.catch(() => undefined)
      for (const sig of signals) {
        for (const fn of added(sig)) process.removeListener(sig, fn)
      }
      if (agentPid !== undefined) {
        try {
          process.kill(
            process.platform === "win32" ? agentPid : -agentPid,
            "SIGKILL",
          )
        } catch {
          /* already exited */
        }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "escalates to SIGKILL and waits for a SIGTERM-trapping agent before exiting",
    async () => {
      // Given runConnect with a detached POSIX agent that traps and ignores SIGTERM
      const dir = mkdtempSync(join(tmpdir(), "connect-shutdown-sigkill-"))
      const pidFile = join(dir, "agent.pid")
      vi.stubEnv("QUESTDB_MCP_SERVER_HOME", dir)
      vi.stubEnv("LOG_PATH", join(dir, "logs"))

      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
      const before = new Map(
        signals.map((sig) => [sig, new Set(process.listeners(sig))]),
      )
      const added = (sig: (typeof signals)[number]) =>
        process.listeners(sig).filter((fn) => !before.get(sig)!.has(fn))

      const stopWs = vi.fn(() => Promise.resolve())
      const stopMcpHttp = vi.fn(() => Promise.resolve())
      vi.spyOn(sessionStore, "findFreePort").mockResolvedValue(43_212)
      vi.spyOn(wsServer, "startWsServer").mockResolvedValue({ stop: stopWs })
      vi.spyOn(mcpHttpServer, "startQuestdbMcpHttpServer").mockResolvedValue({
        urlFor: (route: string) => `http://127.0.0.1:43213/${route}`,
        stop: stopMcpHttp,
      })

      let resolveExit!: (code: number | undefined) => void
      const exited = new Promise<number | undefined>((r) => (resolveExit = r))
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(((code?: number) => resolveExit(code)) as never)

      let agentPid: number | undefined
      try {
        await runConnect(
          {
            agent: {
              kind: "custom",
              launch: {
                id: "custom-trapping",
                label: "Trapping Agent",
                command: process.execPath,
                args: [
                  "-e",
                  [
                    'const fs = require("node:fs");',
                    'process.on("SIGTERM", () => {});',
                    "setInterval(() => {}, 10_000);",
                    'fs.writeFileSync(process.argv[1] + ".tmp", String(process.pid));',
                    'fs.renameSync(process.argv[1] + ".tmp", process.argv[1]);',
                  ].join(" "),
                  pidFile,
                ],
                env: {},
              },
            },
            workspace: dir,
            consoleOrigin: "http://localhost:9000",
            consoleUrl: "http://localhost:9000",
            pinnedPort: null,
            openBrowser: false,
          },
          new Logger({ stderrLevel: "ERROR" }),
        )

        await vi.waitFor(() => {
          if (!existsSync(pidFile)) throw new Error("pid file not written yet")
          const parsed = Number(readFileSync(pidFile, "utf8").trim())
          expect(Number.isInteger(parsed) && parsed > 0).toBe(true)
          agentPid = parsed
        })

        // When SIGTERM triggers shutdown
        const sigterm = added("SIGTERM")
        expect(sigterm).toHaveLength(1)
        ;(sigterm[0] as () => void)()

        await expect(exited).resolves.toBe(0)

        // Then the trapping agent has already exited via SIGKILL before process.exit(0) runs
        expect(() => process.kill(agentPid!, 0)).toThrow()
        expect(stopMcpHttp).toHaveBeenCalledTimes(1)
        expect(stopWs).toHaveBeenCalledTimes(1)
        expect(exitSpy).toHaveBeenCalledWith(0)
      } finally {
        for (const sig of signals) {
          for (const fn of added(sig)) process.removeListener(sig, fn)
        }
        if (agentPid !== undefined) {
          try {
            process.kill(-agentPid, "SIGKILL")
          } catch {
            /* already exited */
          }
        }
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
