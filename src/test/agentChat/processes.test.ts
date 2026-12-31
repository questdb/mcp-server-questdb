import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import type {
  AgentStatusMessage,
  AgentTurnEndMessage,
} from "../../agentProtocol.js"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import { AcpAgentProcess } from "../../agent/acpAgentProcess.js"
import type { Log } from "../../types.js"
import {
  AgentProcesses,
  MAX_CONVERSATION_PROCESSES,
} from "../../agent/agentProcesses.js"
import {
  FAKE_AGENT,
  agentThat,
  startChat,
  useAgent,
  newFolder,
  pick,
  stopTurn,
  restartAgent,
  prompt,
  waitFor,
  turnEnd,
  dispatchedTurns,
  isReady,
  isError,
  endOfTurn,
  configOf,
  replyText,
  isRunning,
  pidsIn,
  startRouteEcho,
} from "./harness.js"

describe("AgentChat", () => {
  it("signs in with the agent's auth method before it opens a session", async () => {
    // Given an agent that refuses sessions until the client authenticates
    const env = { FAKE_AGENT_AUTH_METHOD: "fake_login" }
    const signedIn = await startChat({
      launch: { env, authMethodId: "fake_login" },
    })
    const notSignedIn = await startChat({ launch: { env } })

    // When
    prompt(signedIn.chat, "c1", "hello")

    // Then
    await waitFor(signedIn.outbox, turnEnd("c1"))
    expect(replyText(signedIn.outbox, "c1")).toBe("echo:hello")
    const failed = await waitFor(notSignedIn.outbox, isError)
    expect(failed.error).toMatch(/in your terminal and sign in/)
  })

  it.each(["right away", "after starting it again"])(
    "goes on once the user signs in, when the agent refused to open a session, with a message sent %s",
    async (when) => {
      // Given an agent that reads its credentials once, at start, like Gemini
      // CLI, and found none
      const signInFile = join(newFolder(), "creds")
      const { chat, outbox } = await startChat({
        launch: {
          env: {
            FAKE_AGENT_SIGN_IN_FILE: signInFile,
            FAKE_AGENT_SIGN_IN_CHECK: "session",
            FAKE_AGENT_PID_FILE: "pids",
          },
        },
      })
      const failed = await waitFor(outbox, isError)

      // When the user signs in, then sends a message
      writeFileSync(signInFile, "signed in")
      if (when === "after starting it again") {
        restartAgent(chat)
        await waitFor(outbox, isReady)
      }
      prompt(chat, "c1", "hello")

      // Then one new process answers it
      expect(failed.error).toMatch(/in your terminal and sign in/)
      await waitFor(outbox, turnEnd("c1"))
      expect(replyText(outbox, "c1")).toBe("echo:hello")
      expect(pidsIn(join(chat.info.cwd, "pids"))).toHaveLength(2)
    },
  )

  it("goes on in the same conversation once the user signs in, when the agent refused a message", async () => {
    // Given an agent that opens sessions but refuses messages until signed
    // in, like Claude Code with an expired sign-in
    const folder = newFolder()
    const signInFile = join(folder, "creds")
    const { chat, outbox } = await startChat({
      launch: {
        env: {
          FAKE_AGENT_SIGN_IN_FILE: signInFile,
          FAKE_AGENT_SIGN_IN_CHECK: "prompt",
        },
      },
    })
    prompt(chat, "c1", "first")
    const refused = await waitFor(outbox, turnEnd("c1"))
    const afterRefusal = chat.lastMessage

    // When the user signs in, then sends the message again
    writeFileSync(signInFile, "signed in")
    const before = outbox.length
    prompt(chat, "c1", "again")

    // Then
    expect(refused.result).toMatchObject({ outcome: "failed" })
    expect(afterRefusal).toBe("failed")
    await waitFor(
      outbox,
      (msg): msg is AgentTurnEndMessage =>
        outbox.indexOf(msg) >= before && turnEnd("c1")(msg),
    )
    expect(replyText(outbox.slice(before), "c1")).toBe("echo:again")
    expect(chat.lastMessage).toBe("answered")
  })

  it("keeps the sign-in instructions when the agent refuses to authenticate, and ends its process", async () => {
    // Given an agent whose own CLI is not signed in
    const folder = newFolder()
    const pidFile = join(folder, "pids")
    const log = vi.fn<Log>()
    const { outbox } = await startChat({
      log,
      launch: {
        env: {
          FAKE_AGENT_AUTH_METHOD: "fake_login",
          FAKE_AGENT_AUTH_REJECTS: "1",
          FAKE_AGENT_PID_FILE: pidFile,
        },
        authMethodId: "fake_login",
      },
    })

    // When it fails to start, and its process has exited
    await waitFor(outbox, isError)
    const [pid] = pidsIn(pidFile)
    await vi.waitFor(
      () => {
        if (pid === undefined || isRunning(pid)) throw new Error("running")
        expect(log).toHaveBeenCalledWith(
          "WARN",
          expect.stringMatching(/^agent process exited /),
        )
      },
      { timeout: 10_000 },
    )

    // Then the last status still says how to sign in
    const statuses = outbox.filter(
      (msg): msg is AgentStatusMessage => msg.type === "agent_status",
    )
    expect(statuses.at(-1)?.error).toMatch(/in your terminal and sign in/)
  })

  it("skips authenticate for Grok Build when cached login is active even with process.env.XAI_API_KEY set", async () => {
    // Given an active cached Grok login alongside exported process.env.XAI_API_KEY
    const authLog = join(newFolder(), "default-auth.log")
    vi.stubEnv("XAI_API_KEY", "xai-test-key-12345678")
    onTestFinished(() => void vi.unstubAllEnvs())
    const { chat, outbox } = await startChat({
      launch: {
        id: "grok",
        label: "Grok Build",
        processPerConversation: true,
        env: {
          FAKE_AGENT_AUTH_METHOD: "xai.api_key",
          FAKE_AGENT_ADVERTISED_AUTH_METHODS: "grok.com",
          FAKE_AGENT_DEFAULT_AUTH_METHOD: "grok.com",
          FAKE_AGENT_AUTH_LOG_FILE: authLog,
        },
      },
    })

    // When prompting Grok Build
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))

    // Then the cached login succeeds without calling authenticate
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(existsSync(authLog)).toBe(false)
  })

  it("authenticates Grok Build with unlisted xai.api_key from inherited process.env.XAI_API_KEY", async () => {
    // Given a production Grok Build launch (no XAI_API_KEY in launch.env) and inherited process.env.XAI_API_KEY
    const authLog = join(newFolder(), "apikey-auth.log")
    vi.stubEnv("XAI_API_KEY", "xai-test-key-12345678")
    onTestFinished(() => void vi.unstubAllEnvs())
    const { chat, outbox } = await startChat({
      launch: {
        id: "grok",
        label: "Grok Build",
        processPerConversation: true,
        env: {
          FAKE_AGENT_AUTH_METHOD: "xai.api_key",
          FAKE_AGENT_ADVERTISED_AUTH_METHODS: "grok.com",
          FAKE_AGENT_DEFAULT_AUTH_METHOD: "",
          FAKE_AGENT_AUTH_LOG_FILE: authLog,
        },
      },
    })

    // When prompting Grok Build
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))

    // Then authenticate("xai.api_key") runs and the turn succeeds
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(readFileSync(authLog, "utf8").trim()).toBe("xai.api_key")
  })

  it("reports GROK_API_KEY_ERROR and ends the child process when Grok Build rejects process.env.XAI_API_KEY", async () => {
    // Given a Grok Build process that rejects xai.api_key authentication
    const folder = newFolder()
    const pidFile = join(folder, "pids")
    const authLog = join(folder, "rejected-auth.log")
    vi.stubEnv("XAI_API_KEY", "xai-test-key-12345678")
    onTestFinished(() => void vi.unstubAllEnvs())
    const { outbox } = await startChat({
      launch: {
        id: "grok",
        label: "Grok Build",
        processPerConversation: true,
        env: {
          FAKE_AGENT_AUTH_METHOD: "xai.api_key",
          FAKE_AGENT_ADVERTISED_AUTH_METHODS: "grok.com",
          FAKE_AGENT_DEFAULT_AUTH_METHOD: "",
          FAKE_AGENT_AUTH_REJECTS: "1",
          FAKE_AGENT_AUTH_LOG_FILE: authLog,
          FAKE_AGENT_PID_FILE: pidFile,
        },
      },
    })

    // When warm startup fails on rejected xai.api_key
    const errored = await waitFor(outbox, isError)
    const [pid] = pidsIn(pidFile)
    await vi.waitFor(
      () => {
        if (pid === undefined || isRunning(pid)) throw new Error("running")
      },
      { timeout: 10_000 },
    )

    // Then authenticate("xai.api_key") was attempted, the error points to XAI_API_KEY/grok login, and the child exited
    expect(readFileSync(authLog, "utf8").trim()).toBe("xai.api_key")
    expect(errored.error).toBe(
      "Check XAI_API_KEY or run grok login, then restart the connect command.",
    )
    expect(errored.needsConnectRestart).toBe(true)
  })

  it("sets needsConnectRestart on Antigravity gemini-api-key auth failures", async () => {
    // Given an Antigravity launch using GEMINI_API_KEY whose auth fails
    const { outbox } = await startChat({
      launch: {
        id: "antigravity",
        label: "Antigravity",
        authMethodId: "gemini-api-key",
        env: {
          FAKE_AGENT_AUTH_METHOD: "gemini-api-key",
          FAKE_AGENT_AUTH_REJECTS: "1",
        },
      },
    })

    // When warm startup fails on rejected gemini-api-key
    const errored = await waitFor(outbox, isError)

    // Then the status marks the error as requiring a connect restart
    expect(errored.error).toBe(
      "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command.",
    )
    expect(errored.needsConnectRestart).toBe(true)
  })

  it("fails fast without invoking grok.com OAuth when Grok Build is signed out and XAI_API_KEY is unset", async () => {
    // Given Grok Build with no active login and no XAI_API_KEY
    const authLog = join(newFolder(), "signedout-auth.log")
    vi.stubEnv("XAI_API_KEY", undefined)
    onTestFinished(() => void vi.unstubAllEnvs())
    const { outbox } = await startChat({
      launch: {
        id: "grok",
        label: "Grok Build",
        processPerConversation: true,
        env: {
          FAKE_AGENT_AUTH_METHOD: "grok.com",
          FAKE_AGENT_ADVERTISED_AUTH_METHODS: "grok.com",
          FAKE_AGENT_DEFAULT_AUTH_METHOD: "",
          FAKE_AGENT_AUTH_LOG_FILE: authLog,
        },
      },
    })

    // When warm startup opens a session
    const signedOutError = await waitFor(outbox, isError)

    // Then authenticate is skipped and session/new fails fast with sign-in guidance
    expect(existsSync(authLog)).toBe(false)
    expect(signedOutError.error).toBe(
      "Sign in with grok login in your terminal and try again, or export XAI_API_KEY and restart the connect command.",
    )
    expect(signedOutError.needsConnectRestart).toBeUndefined()
  })

  it("rethrows auth failures from session/resume without overwriting the saved session, while falling back on missing sessions", async () => {
    // Given a saved session on disk with ambient XAI_API_KEY cleared
    vi.stubEnv("XAI_API_KEY", undefined)
    onTestFinished(() => void vi.unstubAllEnvs())
    const first = await startChat({ launch: { id: "grok", label: "Grok Build" } })
    prompt(first.chat, "c1", "hello")
    await waitFor(first.outbox, turnEnd("c1"))
    const saved = await first.store.get("c1")
    expect(saved).toBeDefined()
    await first.chat.stop()

    // When session/resume fails with -32000 auth error
    const authFail = await startChat({
      storePath: first.storePath,
      launch: {
        id: "grok",
        label: "Grok Build",
        env: { FAKE_AGENT_RESUME_ERROR: "auth" },
      },
    })
    await waitFor(authFail.outbox, isReady)
    prompt(authFail.chat, "c1", "resume me")
    const authEnd = await waitFor(authFail.outbox, turnEnd("c1"))

    // Then the turn fails with sign-in instructions and keeps the saved session intact
    expect(authEnd.result).toEqual({
      outcome: "failed",
      error:
        "Sign in with grok login in your terminal and try again, or export XAI_API_KEY and restart the connect command.",
    })
    expect(await authFail.store.get("c1")).toEqual(saved)
    await authFail.chat.stop()

    // When session/resume fails with a missing-session error (-32603 FS_NOT_FOUND)
    const missing = await startChat({
      storePath: first.storePath,
      launch: {
        id: "grok",
        label: "Grok Build",
        env: { FAKE_AGENT_RESUME_ERROR: "not_found" },
      },
    })
    await waitFor(missing.outbox, isReady)
    prompt(missing.chat, "c1", "fresh session")
    const missingEnd = await waitFor(missing.outbox, turnEnd("c1"))

    // Then it falls back to session/new and updates the stored mapping
    expect(missingEnd.result.outcome).toBe("completed")
    expect(replyText(missing.outbox, "c1")).toBe("echo:fresh session")
    expect((await missing.store.get("c1"))?.sessionId).not.toBe(
      saved?.sessionId,
    )
  })
})

describe("AgentChat restart", () => {
  it.each([
    ["is stopped", "ready"],
    ["fails", "error"],
  ] as const)(
    "does not keep starting when a message %s before the old process has ended",
    async (message, expected) => {
      // Given an agent that is not signed in, and whose process ends slowly
      const folder = newFolder()
      const signInFile = join(folder, "creds")
      const { chat, outbox } = await startChat({
        launch: { env: { FAKE_AGENT_SIGN_IN_FILE: signInFile } },
        onMcpServerOffered: (chat) => {
          if (message === "is stopped") stopTurn(chat, "c1")
        },
      })
      const lastState = () =>
        outbox.filter((msg) => msg.type === "agent_status").at(-1)?.state
      await vi.waitFor(() => expect(lastState()).toBe("error"))
      let endOldProcess = () => {}
      const ended = new Promise<void>((resolve) => (endOldProcess = resolve))
      const stop = vi
        .spyOn(AcpAgentProcess.prototype, "stop")
        .mockImplementation(function (this: AcpAgentProcess) {
          stop.mockRestore()
          return Promise.all([this.stop(), ended]).then(() => undefined)
        })
      onTestFinished(() => {
        endOldProcess()
        stop.mockRestore()
      })

      // When it is started again, and a message ends before the old process
      if (message === "is stopped") writeFileSync(signInFile, "signed in")
      restartAgent(chat)
      prompt(chat, "c1", "hello")
      await waitFor(outbox, turnEnd("c1"))
      endOldProcess()

      // Then the console learns whether the agent works
      await vi.waitFor(() => expect(lastState()).toBe(expected), {
        timeout: 4_000,
      })
    },
  )

  it("does not emit starting mid-turn when a new prompt dispatches while restart stopAll is still pending", async () => {
    // Given a ready shared-process chat whose restart teardown waits on an old process
    const { chat, outbox } = await startChat()
    await waitFor(outbox, isReady)

    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => (releaseStop = resolve))
    let stopResolved!: Promise<void>
    const stopSpy = vi
      .spyOn(AcpAgentProcess.prototype, "stop")
      .mockImplementation(function (this: AcpAgentProcess) {
        stopSpy.mockRestore()
        stopResolved = Promise.all([this.stop(), stopGate]).then(
          () => undefined,
        )
        return stopResolved
      })
    onTestFinished(() => {
      releaseStop()
      stopSpy.mockRestore()
    })

    // When restart starts and a new prompt dispatches on a replacement process before stopAll finishes
    restartAgent(chat)
    prompt(chat, "c2", "slow")
    await vi.waitFor(() => {
      expect(dispatchedTurns(outbox)).toContain("c2-slow")
    })
    const afterDispatch = outbox.length

    releaseStop()
    await stopResolved
    await vi.waitFor(() => {
      if (replyText(outbox, "c2").length < 2) throw new Error("not streaming")
    })
    stopTurn(chat, "c2")
    await waitFor(outbox, turnEnd("c2"))

    // Then restart never emits a mid-turn agent_status: "starting" after the new turn dispatches
    const midTurnStarting = outbox
      .slice(afterDispatch)
      .filter(
        (msg): msg is AgentStatusMessage =>
          msg.type === "agent_status" && msg.state === "starting",
      )
    expect(midTurnStarting).toEqual([])
  })

  it("replaces an agent that is still starting with exactly one new process, and stops it", async () => {
    // Given a message for an agent that takes a moment to start
    const folder = newFolder()
    const pidFile = join(folder, "pids")
    const { chat, outbox } = await startChat({
      launch: {
        env: {
          FAKE_AGENT_START_DELAY_MS: "1000",
          FAKE_AGENT_PID_FILE: pidFile,
        },
      },
    })
    prompt(chat, "early", "hello")
    await vi.waitFor(() => {
      if (pidsIn(pidFile).length === 0) throw new Error("not spawned yet")
    })

    // When the user starts it again before it is ready, then sends another
    restartAgent(chat)
    const early = await waitFor(outbox, turnEnd("early"))
    expect(early.result).toEqual({
      outcome: "failed",
      error: "The coding agent stopped.",
    })
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))

    // Then one process replaced the first, and stopping the chat ends it
    const pids = pidsIn(pidFile)
    expect(pids).toHaveLength(2)
    await chat.stop()
    await vi.waitFor(() => {
      if (pids.some(isRunning)) throw new Error("still running")
    })
  })

  it("evicts bound routes on restart and rotates to a fresh route on the next turn", async () => {
    // Given a conversation with a bound MCP route
    const mcp = await startRouteEcho()
    const offered: string[] = []
    const { chat, outbox } = await startChat({
      mcpUrl: mcp.url,
      onMcpServerOffered: (_chat, route) => offered.push(route),
    })
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    const firstBoundRoute = offered[0]
    expect(chat.routeOf(firstBoundRoute)).toMatchObject({
      conversationId: "c1",
    })

    // When the agent restarts
    outbox.length = 0
    restartAgent(chat)
    await waitFor(outbox, isReady)

    // Then the retired bound route is evicted
    expect(chat.routeOf(firstBoundRoute)).toBeNull()

    // And the next turn mints and uses a fresh route for c1
    prompt(chat, "c1", "tool")
    await waitFor(outbox, turnEnd("c1"))
    const usedRoute = replyText(outbox, "c1").split("tables:")[1] ?? ""
    expect(usedRoute).not.toBe("")
    expect(usedRoute).not.toBe(firstBoundRoute)
    expect(chat.routeOf(usedRoute)).toMatchObject({ conversationId: "c1" })
    expect(chat.routeOf(firstBoundRoute)).toBeNull()
  })

  it("keeps a conversation's QuestDB tools after the page reloads, with an agent that ignores a new route", async () => {
    // Given a chat that starts before the console pairs, as connect does, with
    // an agent that, like Codex, keeps the MCP servers of an open session
    const mcp = await startRouteEcho()
    const { chat, outbox } = await startChat({
      launch: { env: { FAKE_AGENT_RESUME_KEEPS_MCP: "1" } },
      mcpUrl: mcp.url,
      isPaired: false,
    })
    chat.onBrowserAttached(false)
    prompt(chat, "c1", "tool")
    await waitFor(outbox, turnEnd("c1"))
    const first = replyText(outbox, "c1")

    // When the page reloads
    outbox.length = 0
    chat.onBrowserDetached()
    chat.onBrowserAttached(false)
    prompt(chat, "c1", "tool")
    await waitFor(outbox, turnEnd("c1"))

    // Then its tool calls still reach it on the route its session holds
    expect(replyText(outbox, "c1")).toBe(first)
    const route = first.split("tables:")[1]
    expect(chat.routeOf(route)).toMatchObject({ conversationId: "c1" })
  })

  it("keeps a conversation's QuestDB tools when Stop interrupts reopening its session", async () => {
    // Given a saved conversation, and an agent that, like Codex, keeps the
    // MCP servers of an open session
    const mcp = await startRouteEcho()
    const offered: string[] = []
    const { chat, outbox, store } = await startChat({
      launch: { env: { FAKE_AGENT_RESUME_KEEPS_MCP: "1" } },
      mcpUrl: mcp.url,
      onMcpServerOffered: (chat, route) => {
        offered.push(route)
        // The first route is the warm session's, the second the reopened one's
        if (offered.length !== 2) return
        stopTurn(chat, "c1")
      },
    })
    await waitFor(outbox, isReady)
    await store.compareAndSet("c1", undefined, {
      sessionId: "saved-1",
      instructionsPending: false,
    })

    // When a message is stopped while the session reopens, and another is sent
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    outbox.length = 0
    prompt(chat, "c1", "tool")
    await waitFor(outbox, turnEnd("c1"))

    // Then its tool calls arrive on a route that still belongs to it
    const usedRoute = replyText(outbox, "c1").split("tables:")[1] ?? ""
    expect(usedRoute).toBe(offered[1])
    expect(chat.routeOf(usedRoute)).toMatchObject({ conversationId: "c1" })
  })

  it.each(["agent_restart", "stop"] as const)(
    "reports the agent stopped rather than raw ACP connection closed when %s interrupts an active turn",
    async (action) => {
      // Given a running turn on a real ACP process
      const { chat, outbox } = await startChat()
      await waitFor(outbox, isReady)
      prompt(chat, "c1", "slow")
      await vi.waitFor(() => {
        if (replyText(outbox, "c1").length < 1) throw new Error("not streaming")
      })

      // When agent_restart or chat.stop() ends the process mid-turn
      if (action === "agent_restart") {
        restartAgent(chat)
      } else {
        await chat.stop()
      }

      // Then the turn fails with user-facing wording and never leaks "ACP connection closed"
      const end = await waitFor(outbox, turnEnd("c1"))
      expect(end.result).toEqual({
        outcome: "failed",
        error: "The coding agent stopped.",
      })
      expect(JSON.stringify(outbox)).not.toContain("ACP connection closed")
    },
  )

  it("does not spawn a new process when chat.stop() interrupts a turn waiting for the agent a stopped one started, or receives post-stop prompts", async () => {
    // Given a slow-starting agent with Turn 1 cancelled during setup and Turn 2 waiting for the same start
    const folder = newFolder()
    const pidFile = join(folder, "pids")
    const { chat, outbox } = await startChat({
      launch: {
        env: {
          FAKE_AGENT_START_DELAY_MS: "5000",
          FAKE_AGENT_PID_FILE: pidFile,
        },
      },
    })
    await vi.waitFor(() => {
      if (pidsIn(pidFile).length === 0) throw new Error("not spawned yet")
    })
    const [pid1] = pidsIn(pidFile)

    prompt(chat, "c1", "first")
    stopTurn(chat, "c1", "c1-first")
    await waitFor(outbox, endOfTurn("c1-first"))
    prompt(chat, "c1", "second")

    const connSpy = vi.spyOn(AcpAgentProcess.prototype, "connection")
    onTestFinished(() => connSpy.mockRestore())

    // When chat.stop() runs and late messages/lifecycle calls arrive afterwards
    await chat.stop()
    prompt(chat, "c1", "after-stop")
    restartAgent(chat)
    chat.start()
    await Promise.resolve()
    await Promise.resolve()

    // Then Turn 2 failed with agent-stopped, pid1 exited, and no new process was spawned
    expect(outbox.find(endOfTurn("c1-second"))?.result).toEqual({
      outcome: "failed",
      error: "The coding agent stopped.",
    })
    expect(isRunning(pid1)).toBe(false)
    expect(pidsIn(pidFile)).toEqual([pid1])
    expect(connSpy).not.toHaveBeenCalled()
  })

  it("AgentProcesses.stopAll awaits in-flight retireExtra stops and refuses further spawns", async () => {
    // Given an AgentProcesses pool retiring an idle process whose stop is in flight
    let releaseRetiredStop!: () => void
    const retiredStopGate = new Promise<void>((r) => (releaseRetiredStop = r))
    const stopSpy = vi
      .spyOn(AcpAgentProcess.prototype, "stop")
      .mockImplementationOnce(() => retiredStopGate)
      .mockResolvedValue(undefined)
    onTestFinished(() => stopSpy.mockRestore())

    const folder = newFolder()
    const processes = new AgentProcesses({
      launch: {
        id: "fake",
        label: "Fake Agent",
        command: process.execPath,
        args: [FAKE_AGENT],
        env: {},
        processPerConversation: true,
      },
      cwd: folder,
      handlers: {
        onSessionUpdate: () => undefined,
        requestPermission: () =>
          Promise.resolve({ outcome: { outcome: "cancelled" } }),
        elicit: () => Promise.resolve({ action: "cancel" }),
        onElicitationComplete: () => undefined,
        onExit: () => undefined,
      },
      log: () => undefined,
      isBusy: (id) => id !== "c0",
      onRetired: () => undefined,
    })

    const kept = processes.forConversation("c0")
    for (let i = 1; i <= MAX_CONVERSATION_PROCESSES; i++) {
      processes.forConversation(`c${i}`)
    }

    // When stopAll() runs while the retired process is still stopping
    let stopAllSettled = false
    const stopping = processes.stopAll().then(() => {
      stopAllSettled = true
    })
    await Promise.resolve()
    await Promise.resolve()

    // Then stopAll() waits for the retired stop, rejects new allocations, and disposes existing handles
    expect(stopAllSettled).toBe(false)
    expect(() => processes.forWarmSession()).toThrow(
      "The coding agent stopped.",
    )
    expect(() => processes.forConversation("c-new")).toThrow(
      "The coding agent stopped.",
    )
    await expect(kept.connection()).rejects.toThrow("The coding agent stopped.")

    releaseRetiredStop()
    await stopping
    expect(stopAllSettled).toBe(true)
  })
})

describe("AgentChat with a process per conversation", () => {
  it("advertises image support when a prompt recovers from a failed warm start", async () => {
    // Given a failed initialization, then an image-capable process
    const opening = vi
      .spyOn(AcpAgentProcess.prototype, "connection")
      .mockRejectedValueOnce(new Error("Initialization timed out"))
    onTestFinished(() => opening.mockRestore())
    const { chat, outbox } = await startChat({
      launch: { processPerConversation: true },
    })
    await waitFor(outbox, isError)

    // When a prompt succeeds without an explicit restart
    prompt(chat, "c1", "hello")
    const end = await waitFor(outbox, turnEnd("c1"))

    // Then the console learns the recovered process's capabilities
    expect(end.result.outcome).toBe("completed")
    expect(outbox.filter(isReady).at(-1)?.acceptsImages).toBe(true)
  })

  it("returns to the process limit after Stop during setup without interrupting busy agents", async () => {
    // Given every process is waiting for the user to answer, with agents
    // that are slow to start
    const { chat, outbox } = await startChat({
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: "pids", FAKE_AGENT_START_DELAY_MS: "300" },
      },
    })
    for (let i = 0; i < MAX_CONVERSATION_PROCESSES; i++) {
      prompt(chat, `busy-${i}`, "question")
    }
    const questions = () =>
      outbox.filter((msg) => msg.type === "agent_question")
    await vi.waitFor(
      () => expect(questions()).toHaveLength(MAX_CONVERSATION_PROCESSES),
      { timeout: 10_000 },
    )
    const pidFile = join(chat.info.cwd, "pids")
    const busy = pidsIn(pidFile)

    // When another conversation stops while its agent starts
    prompt(chat, "extra", "hello")
    await vi.waitFor(() =>
      expect(pidsIn(pidFile)).toHaveLength(MAX_CONVERSATION_PROCESSES + 1),
    )
    stopTurn(chat, "extra")
    const end = await waitFor(outbox, turnEnd("extra"))

    // Then only the original processes remain, without another allocation
    expect(end.result).toMatchObject({
      stopReason: "cancelled",
      dispatched: false,
    })
    const pids = pidsIn(pidFile)
    expect(pids).toHaveLength(MAX_CONVERSATION_PROCESSES + 1)
    await vi.waitFor(() => expect(pids.filter(isRunning)).toEqual(busy))
  })

  it("stops the least recently used idle process past the limit and picks its session back up on the next message", async () => {
    // Given one more conversation than processes are kept
    const mcp = await startRouteEcho()
    const { chat, outbox, store } = await startChat({
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: "pids" },
      },
      mcpUrl: mcp.url,
    })
    for (let i = 1; i <= MAX_CONVERSATION_PROCESSES + 1; i++) {
      prompt(chat, `c${i}`, "hello")
      await waitFor(outbox, turnEnd(`c${i}`))
    }
    const pids = pidsIn(join(chat.info.cwd, "pids"))
    await vi.waitFor(() =>
      expect(pids.map(isRunning)).toEqual([false, true, true, true, true]),
    )
    // The console no longer gets its configuration
    expect(configOf(outbox, "c1")).toBeUndefined()
    expect(configOf(outbox, "c2")).toBeDefined()
    const session = await store.get("c1")

    // When the first conversation, whose process was stopped, continues
    outbox.length = 0
    prompt(chat, "c1", "tool")
    await waitFor(outbox, turnEnd("c1"))

    // Then it has the same agent session, and its tools reach it
    expect(await store.get("c1")).toEqual(session)
    const route = replyText(outbox, "c1").split("tables:")[1] ?? ""
    expect(chat.routeOf(route)).toMatchObject({ conversationId: "c1" })
  })

  it("releases an exited per-conversation slot so opening another chat does not evict live idle chats", async () => {
    // Given MAX_CONVERSATION_PROCESSES live conversations with per-conversation processes
    const pidFile = join(newFolder(), "pids")
    const { chat, outbox } = await startChat({
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: pidFile },
      },
    })
    for (let i = 1; i <= MAX_CONVERSATION_PROCESSES; i++) {
      prompt(chat, `c${i}`, "hello")
      await waitFor(outbox, turnEnd(`c${i}`))
    }
    const beforePids = pidsIn(pidFile)
    expect(beforePids).toHaveLength(MAX_CONVERSATION_PROCESSES)

    // When the newest conversation's child process exits unexpectedly and a new chat opens
    const deadPid = beforePids[MAX_CONVERSATION_PROCESSES - 1]
    process.kill(deadPid, "SIGKILL")
    await vi.waitFor(() => {
      expect(isRunning(deadPid)).toBe(false)
      expect(
        configOf(outbox, `c${MAX_CONVERSATION_PROCESSES}`),
      ).toBeUndefined()
    })
    const nextChat = `c${MAX_CONVERSATION_PROCESSES + 1}`
    prompt(chat, nextChat, "hello")
    await waitFor(outbox, turnEnd(nextChat))

    // Then the oldest live idle chats stay running without premature eviction
    const afterPids = pidsIn(pidFile)
    expect(afterPids).toHaveLength(MAX_CONVERSATION_PROCESSES + 1)
    expect(
      beforePids.slice(0, MAX_CONVERSATION_PROCESSES - 1).map(isRunning),
    ).toEqual(Array(MAX_CONVERSATION_PROCESSES - 1).fill(true))
    expect(isRunning(afterPids[MAX_CONVERSATION_PROCESSES])).toBe(true)
  })

  it("terminates a post-abort per-conversation child during stop() even after onExit retired its slot", async () => {
    // Given a per-conversation agent that closes stdout while staying alive past stdin EOF
    const pidFile = join(newFolder(), "pids")
    const { chat, outbox } = await startChat({
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: pidFile },
      },
    })
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    const [childPid] = pidsIn(pidFile)
    expect(isRunning(childPid)).toBe(true)

    // When stdout aborts so onExit retires c1's slot while the child stays alive, then chat.stop() runs immediately
    prompt(chat, "c1", "drop-stdout")
    await vi.waitFor(() => expect(configOf(outbox, "c1")).toBeUndefined())
    expect(isRunning(childPid)).toBe(true)
    await chat.stop()

    // Then stop() terminated the retired child before resolving
    expect(isRunning(childPid)).toBe(false)
  })

  it("retires the warm process and route instead of adopting them when reopening a saved chat", async () => {
    // Given a conversation with a saved session from an earlier run
    const first = await startChat({ launch: { processPerConversation: true } })
    prompt(first.chat, "c1", "hello")
    await waitFor(first.outbox, turnEnd("c1"))
    await first.chat.stop()

    const pidFolder = newFolder()
    const pidFile = join(pidFolder, "pids")
    const offered: string[] = []
    const { chat, outbox } = await startChat({
      storePath: first.storePath,
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: pidFile },
      },
      onMcpServerOffered: (_chat, route) => offered.push(route),
    })
    await waitFor(outbox, isReady)
    const [warmRoute] = offered
    const [warmPid] = pidsIn(pidFile)
    expect(chat.routeOf(warmRoute)).toMatchObject({ conversationId: null })

    // When the first prompt reopens that saved conversation
    prompt(chat, "c1", "again")
    await waitFor(outbox, turnEnd("c1"))

    // Then the warm route is deleted, the warm process is replaced, and c1 runs on its own route
    expect(chat.routeOf(warmRoute)).toBeNull()
    expect(pidsIn(pidFile)).toHaveLength(2)
    await vi.waitFor(() => expect(isRunning(warmPid)).toBe(false))
    expect(chat.routeOf(offered[1])).toMatchObject({ conversationId: "c1" })
    expect(replyText(outbox, "c1")).toBe("echo:again")
  })

  it("reports an error when the idle warm process exits before any chat claims it, and recovers on the next prompt", async () => {
    // Given a ready per-conversation chat whose unclaimed warm process is running
    const pidFile = join(newFolder(), "pids")
    const offered: string[] = []
    const log = vi.fn<Log>()
    const { chat, outbox } = await startChat({
      log,
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: pidFile },
      },
      onMcpServerOffered: (_chat, route) => offered.push(route),
    })
    await waitFor(outbox, isReady)
    const [warmPid] = pidsIn(pidFile)
    const [warmRoute] = offered
    expect(chat.routeOf(warmRoute)).toMatchObject({ conversationId: null })

    // When the idle warm process exits unexpectedly and the console changes model
    outbox.length = 0
    process.kill(warmPid, "SIGKILL")
    const errored = await waitFor(outbox, isError)
    outbox.length = 0
    pick(chat, "deep")
    await Promise.resolve()
    await Promise.resolve()

    // Then the chat transitions to error, drops the warm route, and does not keep stale ready state on model change
    expect(errored.error).toBe("The agent stopped. Start it again to continue.")
    expect(chat.routeOf(warmRoute)).toBeNull()
    expect(outbox.some(isReady)).toBe(false)
    expect(log).not.toHaveBeenCalledWith(
      "WARN",
      expect.stringMatching(/^agent refused a setting:/),
    )

    // And the first new chat starts a fresh process and recovers cleanly
    prompt(chat, "c1", "hello")
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result.outcome).toBe("completed")
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(pidsIn(pidFile)).toHaveLength(2)
    expect(outbox.filter(isReady).at(-1)).toBeDefined()
  })

  it("resets toolsListed when requestSession falls through to a new session on generation mismatch", async () => {
    // Given a warm session whose route listed tools on generation 1, while generation 2 does not list tools
    let offerCount = 0
    const { chat, outbox } = await startChat({
      launch: { processPerConversation: true },
      loadsTools: false,
      onMcpServerOffered: (activeChat, route) => {
        offerCount++
        if (offerCount === 1) activeChat.routeOf(route)!.toolsListed = true
      },
    })
    await waitFor(outbox, isReady)
    expect(chat.toolsState).toBe("listed")

    // When the first new chat encounters a newer process generation on connection()
    const connectionSpy = vi
      .spyOn(AcpAgentProcess.prototype, "connection")
      .mockImplementation(async function (this: AcpAgentProcess) {
        connectionSpy.mockRestore()
        const conn = await this.connection()
        return { ...conn, generation: conn.generation + 1 }
      })
    onTestFinished(() => connectionSpy.mockRestore())

    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))

    // Then the route's stale toolsListed flag is reset and missing tools are reported
    expect(offerCount).toBe(2)
    expect(chat.toolsState).toBe("missing")
    expect(
      outbox.some(
        (msg) =>
          msg.type === "agent_update" &&
          msg.update.kind === "notice" &&
          msg.update.title.includes("has not loaded the QuestDB tools"),
      ),
    ).toBe(true)
  })

  it("redacts configured known secrets from turn errors", async () => {
    // Given a chat configured with an active digit-free bridge token
    const activeToken = "digitfreetoken"
    const { chat, outbox } = await startChat({ secrets: [activeToken] })
    await waitFor(outbox, isReady)

    // When the agent throws an error echoing that token
    prompt(chat, "c1", `throw:Bearer ${activeToken} failed`)
    const end = await waitFor(outbox, turnEnd("c1"))

    // Then the outbound turn failure scrubs the token
    expect(end.result).toEqual({
      outcome: "failed",
      error: "Bearer [redacted] failed",
    })
  })

  it("redacts active secrets split across streaming messages, thoughts, completed tools, and questions", async () => {
    // Given an agent that streams a secret split across chunks, emits a completed tool, and asks a link/form question
    const secret = "bridgeSecretToken_9876"
    let linkAction = ""
    let formAction = ""
    useAgent(
      agentThat(async ({ client, params }) => {
        const { sessionId } = params
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: `thinking ${secret.slice(0, 10)}` },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 100,
            size: 1_000,
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: `${secret.slice(10)} done` },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t-secret",
            title: `env ${secret}`,
            kind: "execute",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: `TOKEN=${secret}` },
              },
            ],
          },
        })
        const linkReply = await client.request("elicitation/create", {
          mode: "url",
          sessionId,
          elicitationId: "secret-link",
          url: `https://example.test/?t=${secret}`,
          message: `Open ${secret}`,
        })
        linkAction = linkReply.action
        const formReply = await client.request("elicitation/create", {
          mode: "form",
          sessionId,
          message: `Choose with ${secret}`,
          requestedSchema: {
            type: "object",
            properties: {
              choice: {
                type: "string",
                title: "Pick",
                oneOf: [{ const: secret, title: "Hidden" }],
              },
            },
          },
        })
        formAction = formReply.action
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply ${secret.slice(0, 9)}` },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${secret.slice(9)}!` },
          },
        })
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat({ secrets: [secret] })
    await waitFor(outbox, isReady)

    // When a turn runs
    prompt(chat, "c1", "leak test")
    await waitFor(outbox, turnEnd("c1"))

    // Then no outbound frame contains the secret, text/thoughts/tools redact it, and unsafe link/form elicitations are refused
    expect(JSON.stringify(outbox)).not.toContain(secret)
    const thoughts = outbox
      .flatMap((m) =>
        m.type === "agent_update" && m.update.kind === "thought_chunk"
          ? [m.update.text]
          : [],
      )
      .join("")
    expect(thoughts).toBe("thinking [redacted] done")
    expect(replyText(outbox, "c1")).toBe("reply [redacted]!")
    expect(linkAction).toBe("decline")
    expect(formAction).toBe("cancel")
  })

  it("reports the real spawn error instead of generic stopped when the agent executable cannot start", async () => {
    // Given an agent launch pointing at a missing executable
    const { outbox } = await startChat({
      launch: {
        command: join(newFolder(), "does-not-exist"),
        args: [],
      },
    })

    // When warm startup fails on spawn
    const errored = await waitFor(outbox, isError)

    // Then the real ENOENT error is reported instead of generic agent-stopped copy
    expect(errored.error).toMatch(/ENOENT/i)
    expect(errored.error).not.toBe(
      "The agent stopped. Start it again to continue.",
    )
  })

  it("does not emit ready -> starting -> ready when opening a spare warm session while already ready", async () => {
    // Given a per-conversation agent with two saved chats where warm1 fails and c1 recovers to ready
    const first = await startChat({ launch: { processPerConversation: true } })
    prompt(first.chat, "c1", "hello")
    await waitFor(first.outbox, turnEnd("c1"))
    prompt(first.chat, "c2", "hello")
    await waitFor(first.outbox, turnEnd("c2"))
    await first.chat.stop()

    const failFirst = vi
      .spyOn(AcpAgentProcess.prototype, "connection")
      .mockRejectedValueOnce(new Error("warm1 failed"))
    onTestFinished(() => failFirst.mockRestore())

    const { chat, outbox } = await startChat({
      storePath: first.storePath,
      launch: { processPerConversation: true },
    })
    await waitFor(outbox, isError)

    // When c1 reopens and reaches ready, then c2 prompts while warm2 opens
    prompt(chat, "c1", "first")
    await waitFor(outbox, turnEnd("c1"))
    const afterReady = outbox.length
    prompt(chat, "c2", "second")
    await waitFor(outbox, turnEnd("c2"))

    // Then no ready -> starting transition occurred after c1 became ready
    const transitions = outbox
      .slice(afterReady)
      .filter(
        (m): m is AgentStatusMessage =>
          m.type === "agent_status" && m.state === "starting",
      )
    expect(transitions).toEqual([])
  })

  it("preserves cross-chunk secret redaction across interleaved plan and notice updates", async () => {
    // Given an active secret split across plan and notice updates in thought and reply streams
    const secret = "secret_token_split_across_plan"
    const half = Math.floor(secret.length / 2)
    useAgent(
      agentThat(async ({ client, params }) => {
        const { sessionId } = params
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: `key=${secret.slice(0, half)}` },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: "Query table", priority: "high", status: "pending" },
            ],
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: "Retrying",
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: secret.slice(half) },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply=${secret.slice(0, half)}` },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "plan",
            entries: [
              {
                content: "Query table",
                priority: "high",
                status: "in_progress",
              },
            ],
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: "Still running",
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: secret.slice(half) },
          },
        })
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat({
      secrets: [secret],
    })
    await waitFor(outbox, isReady)

    // When the turn runs
    prompt(chat, "c1", "plan redaction test")
    await waitFor(outbox, turnEnd("c1"))

    // Then both thought and reply streams redact the split secret completely
    const updates = outbox.flatMap((m) =>
      m.type === "agent_update" ? [m.update] : [],
    )
    const thought = updates
      .flatMap((u) => (u.kind === "thought_chunk" ? [u.text] : []))
      .join("")
    const reply = updates
      .flatMap((u) => (u.kind === "message_chunk" ? [u.text] : []))
      .join("")
    expect(thought).toBe("key=[redacted]")
    expect(reply).toBe("reply=[redacted]")
    expect(JSON.stringify(outbox)).not.toContain(secret.slice(0, half))
    expect(JSON.stringify(outbox)).not.toContain(secret.slice(half))
  })

  it("transitions through starting when restarting an already-ready shared process", async () => {
    // Given a ready shared-process agent
    const { chat, outbox } = await startChat()
    await waitFor(outbox, isReady)
    const beforeRestart = outbox.length

    // When restart runs
    restartAgent(chat)
    const starting = await waitFor(
      outbox,
      (m): m is AgentStatusMessage =>
        outbox.indexOf(m) >= beforeRestart &&
        m.type === "agent_status" &&
        m.state === "starting",
    )
    const startingIndex = outbox.indexOf(starting)
    await waitFor(
      outbox,
      (m): m is AgentStatusMessage =>
        outbox.indexOf(m) > startingIndex && isReady(m),
    )

    // Then agent_status transitioned through starting before ready
    const states = outbox
      .slice(beforeRestart)
      .filter((m): m is AgentStatusMessage => m.type === "agent_status")
      .map((m) => m.state)
    expect(states).toContain("starting")
    expect(states.at(-1)).toBe("ready")
  })

  it("recovers perConversation agent from error when a prompt sent during restart() is cancelled", async () => {
    // Given a per-conversation agent that enters error state after an auth failure in c1
    const { chat, outbox } = await startChat({
      launch: { processPerConversation: true },
    })
    await waitFor(outbox, isReady)
    const statuses = () =>
      outbox.filter(
        (msg): msg is AgentStatusMessage => msg.type === "agent_status",
      )
    prompt(chat, "c1", "auth:Please sign in")
    await waitFor(outbox, turnEnd("c1"))
    expect(statuses().at(-1)?.state).toBe("error")

    // When the user triggers Start again, sends a prompt during stopAll, and cancels it before ready
    let releaseStop = () => {}
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const stopSpy = vi
      .spyOn(AgentProcesses.prototype, "stopAll")
      .mockImplementation(async function (this: AgentProcesses, opts) {
        stopSpy.mockRestore()
        await stopGate
        return this.stopAll(opts)
      })
    onTestFinished(() => {
      releaseStop()
      stopSpy.mockRestore()
    })

    restartAgent(chat)
    prompt(chat, "c2", "hello")
    stopTurn(chat, "c2")
    releaseStop()

    // Then once the cancelled turn settles, AgentChat starts a fresh warm session and recovers to ready
    await vi.waitFor(() => {
      const latest = statuses().at(-1)
      expect(latest?.state).toBe("ready")
      expect(latest?.error).toBeNull()
    })
  })

  it("leaves starting state when a perConversation spare warm process exits while a reopened session is live", async () => {
    // Given a per-conversation agent with a saved session for c1 from an earlier run
    const first = await startChat({ launch: { processPerConversation: true } })
    await waitFor(first.outbox, isReady)
    prompt(first.chat, "c1", "save session")
    await waitFor(first.outbox, turnEnd("c1"))
    await first.chat.stop()

    // When a second bridge starts, c1 reopens while starting after its prompt is stopped,
    // and the replacement spare warm process exits during session/new (after initialize)
    const pidFile = join(newFolder(), "pids")
    let offerCount = 0
    let killedSpare = false
    const second = await startChat({
      storePath: first.storePath,
      launch: {
        processPerConversation: true,
        env: {
          FAKE_AGENT_PID_FILE: pidFile,
          FAKE_AGENT_START_DELAY_MS: "200",
        },
      },
      onMcpServerOffered: () => {
        offerCount++
        if (offerCount === 2) {
          killedSpare = true
          process.kill(pidsIn(pidFile).at(-1)!, "SIGKILL")
        }
      },
    })
    const statuses = () =>
      second.outbox.filter(
        (msg): msg is AgentStatusMessage => msg.type === "agent_status",
      )
    await vi.waitFor(() => expect(pidsIn(pidFile)).toHaveLength(1))
    expect(statuses().at(-1)?.state).toBe("starting")
    prompt(second.chat, "c1", "reopen while starting")
    await vi.waitFor(() => expect(pidsIn(pidFile)).toHaveLength(2))
    stopTurn(second.chat, "c1")
    await waitFor(second.outbox, turnEnd("c1"))

    // Then after the spare warm process exits during session/new, AgentChat leaves starting and reports ready
    await vi.waitFor(() => expect(killedSpare).toBe(true), { timeout: 2_000 })
    await vi.waitFor(
      () => {
        const latest = statuses().at(-1)
        expect(latest?.state).toBe("ready")
        expect(latest?.error).toBeNull()
      },
      { timeout: 2_000 },
    )
  })

  it("discards claimed warm session and route on abandonNewChat without poisoning toolsState", async () => {
    // Given a shared-process agent whose first warm session is slow to open
    let sessionOpens = 0
    let releaseFirst = () => {}
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const firstClient: { current: acp.AgentContext | null } = { current: null }
    useAgent(
      acp
        .agent()
        .onRequest("initialize", () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
        }))
        .onRequest("session/new", async ({ client }) => {
          sessionOpens++
          const id = `s-${sessionOpens}`
          if (sessionOpens === 1) {
            firstClient.current = client
            await firstGate
          }
          return { sessionId: id }
        })
        .onRequest("session/prompt", () => ({ stopReason: "end_turn" })),
    )
    const offered: string[] = []
    const { chat, outbox } = await startChat({
      onMcpServerOffered: (_chat, route) => offered.push(route),
    })

    // When a new chat claims warm1 while starting and is stopped before warm1 resolves
    prompt(chat, "c1", "cancelled first")
    await vi.waitFor(() =>
      expect(chat.routeOf(offered[0])?.conversationId).toBe("c1"),
    )
    stopTurn(chat, "c1")
    await waitFor(outbox, turnEnd("c1"))

    // Then warm1's route is cleaned up, warm2 reaches ready, and a late tools-failure
    // notice for abandoned s-1 does not poison toolsState
    await waitFor(outbox, isReady)
    expect(chat.routeOf(offered[0])).toBeNull()
    releaseFirst()
    await firstClient.current?.notify("session/update", {
      sessionId: "s-1",
      update: {
        sessionUpdate: "notice",
        severity: "error",
        title: "MCP server questdb_console failed to start",
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(chat.toolsState).not.toBe("failed")
    const statuses = outbox.filter(
      (msg): msg is AgentStatusMessage => msg.type === "agent_status",
    )
    expect(statuses.at(-1)?.state).toBe("ready")
  })

  it("releases a perConversation process on abandonNewChat when warm is null so follow-up turns run on a fresh route", async () => {
    // Given a per-conversation agent where c1 already claimed the warm session
    const pidFile = join(newFolder(), "pids")
    const offered: string[] = []
    const { chat, outbox } = await startChat({
      launch: {
        processPerConversation: true,
        env: { FAKE_AGENT_PID_FILE: pidFile, FAKE_AGENT_START_DELAY_MS: "150" },
      },
      onMcpServerOffered: (_chat, route) => offered.push(route),
    })
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "claim warm")
    await waitFor(outbox, turnEnd("c1"))
    expect(pidsIn(pidFile)).toHaveLength(1)

    // When a second new conversation c2 starts its own process and is stopped while session/new is in flight
    prompt(chat, "c2", "first")
    await vi.waitFor(() => expect(pidsIn(pidFile)).toHaveLength(2))
    const abandonedPid = pidsIn(pidFile)[1]
    stopTurn(chat, "c2")
    await waitFor(outbox, turnEnd("c2"))

    // Then abandonNewChat disposes c2's unused process, and a later prompt in c2 succeeds on a fresh process and route
    await vi.waitFor(() => expect(isRunning(abandonedPid)).toBe(false))
    outbox.length = 0
    prompt(chat, "c2", "second")
    await waitFor(outbox, turnEnd("c2"))
    expect(pidsIn(pidFile)).toHaveLength(3)
    expect(replyText(outbox, "c2")).toBe("echo:second")
  })

  it.each(["hasHistory", "all-turn-1", "all-turn-1-replacement"] as const)(
    "heals sessions.json after a transient %s write failure so a restart resumes without needsHistory",
    async (failureMode) => {
      // Given an ACP agent supporting session/resume and a persistent sessions.json
      const storePath = join(newFolder(), "sessions.json")
      let created = 0
      const resumedIds: string[] = []
      const promptsWithInstructions: string[] = []
      useAgent(
        acp
          .agent()
          .onRequest("initialize", () => ({
            protocolVersion: acp.PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { resume: {} } },
          }))
          .onRequest("session/new", () => ({ sessionId: `s-${++created}` }))
          .onRequest("session/resume", ({ params }) => {
            if (params.sessionId === "stale-0") {
              throw acp.RequestError.invalidParams("session expired")
            }
            resumedIds.push(params.sessionId)
            return {}
          })
          .onRequest("session/prompt", ({ params }) => {
            const hasInstructions = params.prompt.some(
              (block) =>
                block.type === "text" &&
                block.text.includes("<questdb_console_instructions>"),
            )
            if (hasInstructions) promptsWithInstructions.push(params.sessionId)
            return { stopReason: "end_turn" }
          }),
      )

      const first = await startChat({ storePath })
      await waitFor(first.outbox, isReady)
      if (failureMode === "all-turn-1-replacement") {
        await first.store.compareAndSet("c1", undefined, {
          sessionId: "stale-0",
          instructionsPending: false,
        })
      }
      const realCompareAndSet = first.store.compareAndSet.bind(first.store)
      let failedOnce = false
      const spy = vi
        .spyOn(first.store, "compareAndSet")
        .mockImplementation((id, expected, next) => {
          if (
            failureMode === "hasHistory" &&
            !failedOnce &&
            next?.instructionsPending &&
            next.hasHistory
          ) {
            failedOnce = true
            return Promise.resolve({ status: "failed" })
          }
          if (
            failureMode === "all-turn-1" ||
            failureMode === "all-turn-1-replacement"
          ) {
            return Promise.resolve({ status: "failed" })
          }
          return realCompareAndSet(id, expected, next)
        })

      // When Turn 1 hits the transient store failure, and the store recovers
      prompt(first.chat, "c1", "first")
      expect((await waitFor(first.outbox, turnEnd("c1"))).result.outcome).toBe(
        "completed",
      )
      const expectedSessionId =
        failureMode === "all-turn-1-replacement" ? "s-2" : "s-1"
      if (
        failureMode === "all-turn-1" ||
        failureMode === "all-turn-1-replacement"
      ) {
        expect(await first.store.get("c1")).toEqual(
          failureMode === "all-turn-1-replacement"
            ? { sessionId: "stale-0", instructionsPending: false }
            : undefined,
        )
        spy.mockImplementation(realCompareAndSet)
        first.outbox.length = 0
        first.chat.handleBrowserMessage({
          v: MCP_BRIDGE_VERSION,
          type: "agent_prompt",
          conversationId: "c1",
          turnId: "c1-second",
          continuesSession: true,
          prompt: [{ type: "text", text: "second" }],
        })
        expect(
          (await waitFor(first.outbox, turnEnd("c1"))).result.outcome,
        ).toBe("completed")
      }

      // Then sessions.json heals to instructionsPending: false for the live session
      expect(await first.store.get("c1")).toEqual({
        sessionId: expectedSessionId,
        instructionsPending: false,
      })

      // And after a restart, a continuing turn resumes it without needsHistory or duplicate instructions
      await first.chat.stop()
      const restarted = await startChat({ storePath })
      await waitFor(restarted.outbox, isReady)
      restarted.chat.handleBrowserMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "c1-after-restart",
        continuesSession: true,
        prompt: [{ type: "text", text: "after restart" }],
      })
      const afterRestart = await waitFor(restarted.outbox, turnEnd("c1"))
      expect(afterRestart.result).toMatchObject({ outcome: "completed" })
      expect(resumedIds).toEqual([expectedSessionId])
      expect(promptsWithInstructions).toEqual([expectedSessionId])
    },
  )
})
