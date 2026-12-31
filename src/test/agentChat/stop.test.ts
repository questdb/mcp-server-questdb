import { join } from "node:path"
import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import type {
  AgentOutboundMessage,
  AgentQuestionMessage,
} from "../../agentProtocol.js"
import {
  AgentChat,
  DETACHED_GRACE_MS,
  STOP_LIMIT_MS,
} from "../../agent/agentChat.js"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import type { AgentLaunch } from "../../agent/agentPresets.js"
import { startQuestdbMcpHttpServer } from "../../agent/questdbMcpHttpServer.js"
import {
  startChat,
  comeBack,
  createBridge,
  useAgent,
  pick,
  stopTurn,
  restartAgent,
  prompt,
  waitFor,
  turnEnd,
  dispatchedTurns,
  isReady,
  isQuestion,
  endOfTurn,
  replyText,
  isRunning,
  pidsIn,
  startStreaming,
} from "./harness.js"

describe("AgentChat", () => {
  it("settles only the stopped turn's tools once while its agent waits on HTTP", async () => {
    // Given two conversations waiting for the console, one with a second call
    const { session, sent, attach, hello } = createBridge()
    const http = await startQuestdbMcpHttpServer({
      session,
      token: "test",
      routeOf: (route) => chat.routeOf(route),
      log: () => undefined,
    })
    const { chat, outbox } = await startChat({ mcpUrl: http.urlFor })
    session.attachAgentChannel(chat)
    const disconnect = attach()
    try {
      hello()
      await waitFor(outbox, isReady)
      prompt(chat, "c1", "tool")
      prompt(chat, "c2", "tool")
      const calls = () => sent.filter((msg) => msg.type === "tool_call")
      await vi.waitFor(() => expect(calls()).toHaveLength(2))
      const query = (signal?: AbortSignal) =>
        session.callBrowserTool("run_query", { sql: "select 1" }, signal, "c1")
      const caller = new AbortController()
      const running = query(caller.signal)
      const interrupted = calls()
        .filter((msg) => msg.conversationId === "c1")
        .map(({ requestId }) => requestId)
      const stop = () =>
        session.handleMessage({
          v: MCP_BRIDGE_VERSION,
          type: "agent_cancel",
          conversationId: "c1",
        })

      // When Stop is replayed while the original requests are still open
      stop()
      stop()
      const cancelled = () => sent.filter((msg) => msg.type === "cancel")
      expect(cancelled()).toEqual(
        interrupted.map((requestId) => ({
          v: MCP_BRIDGE_VERSION,
          type: "cancel",
          requestId,
        })),
      )
      const result = await running
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toBe(
        "CANCELLED: the turn was interrupted while the tool call was in progress. The call may have completed in the console. Verify current state first; do NOT retry a data-modifying call unless verification shows it did not apply.",
      )
      const late = await query()
      expect(late.isError).toBe(true)
      expect(late.content[0].text).toBe(
        "CANCELLED: the user stopped this turn, so the call did not run.",
      )
      await waitFor(outbox, turnEnd("c1"))
      expect(replyText(outbox, "c1")).toBe(`tables:${result.content[0].text}`)

      // Then a new turn runs; even late results of the old calls cannot answer it
      stop()
      prompt(chat, "c1", "tool again")
      await vi.waitFor(() => expect(calls()).toHaveLength(4))
      caller.abort()
      for (const { requestId, conversationId } of calls()) {
        const text = interrupted.includes(requestId)
          ? "late"
          : String(conversationId)
        session.handleMessage({
          v: MCP_BRIDGE_VERSION,
          type: "tool_result",
          requestId,
          content: [{ type: "text", text }],
        })
      }
      await waitFor(outbox, turnEnd("c2"))
      await waitFor(outbox, endOfTurn("c1-tool again"))
      expect(replyText(outbox, "c2")).toBe("tables:c2")
      expect(replyText(outbox, "c1")).toBe(
        `tables:${result.content[0].text}tables:c1`,
      )
      expect(cancelled()).toHaveLength(2)
    } finally {
      disconnect()
      await http.stop()
    }
  })

  it.each([false, true])(
    "answers a message sent right after Stop once the agent has ended the stopped one (own process: %s)",
    async (processPerConversation) => {
      // Given a turn that streams until it is stopped
      const { chat, outbox } = await startStreaming({ processPerConversation })

      // When the user stops it and sends the next message at once
      stopTurn(chat, "c1", "c1-slow")
      prompt(chat, "c1", "hello")

      // Then it is answered after the stopped one has ended
      await vi.waitFor(() =>
        expect(
          outbox.flatMap((msg) =>
            msg.type === "agent_turn_end"
              ? [[msg.turnId, msg.result.outcome]]
              : [],
          ),
        ).toEqual([
          ["c1-slow", "completed"],
          ["c1-hello", "completed"],
        ]),
      )
      expect(replyText(outbox, "c1")).toMatch(/^\.+echo:hello$/)
    },
  )

  it("ends a turn stopped before its message reached the agent at once, and answers the next message", async () => {
    // Given an agent that is slow to start
    const { chat, outbox } = await startChat({
      launch: { env: { FAKE_AGENT_START_DELAY_MS: "1000" } },
    })

    // When a message is sent and stopped while the agent starts, then the
    // next one is sent
    prompt(chat, "c1", "hello")
    stopTurn(chat, "c1")
    const endAtStop = outbox.find(turnEnd("c1"))
    prompt(chat, "c1", "again")

    // Then the turn ends as stopped without waiting for the agent, which
    // never answers it, and the next message is answered
    expect(endAtStop).toMatchObject({
      turnId: "c1-hello",
      result: { outcome: "completed", stopReason: "cancelled" },
    })
    const next = await waitFor(outbox, endOfTurn("c1-again"))
    expect(next.result).toMatchObject({ outcome: "completed" })
    expect(replyText(outbox, "c1")).toBe("echo:again")
  })

  it.each([
    ["session/new", "answers in time", "new-2"],
    ["session/load", "answers in time", "saved-1"],
    ["session/set_config_option", "answers in time", "new-2"],
    ["session/load", "answers late", "saved-1"],
    ["session/new", "does not answer", "new-2"],
    ["session/load", "does not answer", "new-2"],
    ["session/set_config_option", "does not answer", "new-2"],
  ] as const)(
    "answers the message after Stop while the agent holds %s and %s in session %s",
    async (heldMethod, answers, expectedSession) => {
      // Given an agent that does not answer one request until it is released
      let reached!: () => void
      const holding = new Promise<void>((resolve) => (reached = resolve))
      let release!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      let held = false
      const hold = async (method: typeof heldMethod) => {
        if (method !== heldMethod || held) return
        held = true
        reached()
        await released
      }
      const configOptions = (
        currentValue: string,
      ): acp.SessionConfigOption[] => [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue,
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const chunk = (sessionId: string, text: string) => ({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk" as const,
          content: { type: "text" as const, text },
        },
      })
      let opened = 0
      const prompted: string[] = []
      const app = acp
        .agent()
        .onRequest("initialize", () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }))
        .onRequest("session/new", async () => {
          const sessionId = `new-${++opened}`
          // The first answer is late, but still the first one
          if (held && answers === "answers late") await new Promise(() => {})
          await hold("session/new")
          return { sessionId, configOptions: configOptions("high") }
        })
        .onRequest("session/load", async ({ params, client }) => {
          await hold("session/load")
          await client.notify(
            "session/update",
            chunk(params.sessionId, "old reply"),
          )
          return { configOptions: configOptions("high") }
        })
        .onRequest("session/set_config_option", async ({ params }) => {
          await hold("session/set_config_option")
          return { configOptions: configOptions(String(params.value)) }
        })
        .onRequest("session/prompt", async ({ params, client }) => {
          // The late answer arrives while the next message is answered
          release()
          await new Promise((resolve) => setTimeout(resolve, 50))
          prompted.push(params.sessionId)
          await client.notify(
            "session/update",
            chunk(params.sessionId, "answer."),
          )
          return { stopReason: "end_turn" as const }
        })
      useAgent(app)
      const { chat, outbox, store } = await startChat()
      if (heldMethod === "session/load")
        await store.compareAndSet("c1", undefined, {
          sessionId: "saved-1",
          instructionsPending: false,
        })
      pick(chat, null, "low")

      // When a message is stopped while the agent holds it, and more are sent
      prompt(chat, "c1", "first")
      await holding
      await new Promise((resolve) => setTimeout(resolve, 50))
      stopTurn(chat, "c1")
      if (answers !== "does not answer") setTimeout(release, 50)
      if (answers === "answers late" || answers === "does not answer") {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 })
        onTestFinished(() => void vi.useRealTimers())
      }
      for (const text of ["second", "third"]) {
        prompt(chat, "c1", text)
        const end = await waitFor(outbox, endOfTurn(`c1-${text}`))
        expect(end.result.outcome).toBe("completed")
      }

      // Then both are answered in the session that is saved, and nothing of
      // a history or a late answer shows
      expect(replyText(outbox, "c1")).toBe("answer.answer.")
      expect(prompted).toEqual([expectedSession, expectedSession])
      expect((await store.get("c1"))?.sessionId).toBe(expectedSession)
    },
  )

  it.each([
    ["session/new", false],
    ["initialize", true],
  ] as const)(
    "shows the agent ready after Stop when its first %s never answers (own process: %s)",
    async (hangs, processPerConversation) => {
      // Given an agent whose first request hangs
      let hung = false
      const hangOnce = async (method: string) => {
        if (method !== hangs || hung) return
        hung = true
        await new Promise(() => {})
      }
      let opened = 0
      const app = acp
        .agent()
        .onRequest("initialize", async () => {
          await hangOnce("initialize")
          return { protocolVersion: acp.PROTOCOL_VERSION }
        })
        .onRequest("session/new", async () => {
          await hangOnce("session/new")
          return { sessionId: `new-${++opened}` }
        })
        .onRequest("session/prompt", () => ({ stopReason: "end_turn" }))
      useAgent(app)
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      onTestFinished(() => void vi.useRealTimers())
      const { chat, outbox } = await startChat({
        launch: { processPerConversation },
      })
      prompt(chat, "c1", "first")
      await vi.waitFor(() => expect(hung).toBe(true))
      // By then the message waits for the request
      await new Promise((resolve) => setImmediate(resolve))

      // When its first message is stopped, then the agent is ready, and the
      // next message in the chat is answered
      stopTurn(chat, "c1")
      await waitFor(outbox, isReady)
      outbox.length = 0
      prompt(chat, "c1", "second")
      const end = await waitFor(outbox, turnEnd("c1"))
      expect(end.result.outcome).toBe("completed")

      // And the stopped request reports no error when its limit is over
      await vi.advanceTimersByTimeAsync(11 * 60_000)
      expect(
        outbox.filter(
          (msg) => msg.type === "agent_status" && msg.state !== "ready",
        ),
      ).toEqual([])
    },
  )

  it("does not stop a newer message with a Stop for one that has ended", async () => {
    // Given a message that waits for an answer
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "question")
    await waitFor(outbox, isQuestion)

    // When a Stop for an earlier one arrives
    stopTurn(chat, "c1", "c1-earlier")

    // Then only that one has ended
    expect(outbox.filter(turnEnd("c1"))).toMatchObject([
      {
        turnId: "c1-earlier",
        result: { stopReason: "cancelled", dispatched: false },
      },
    ])
    expect(chat.turnSignalFor("c1")?.aborted).toBe(false)
  })
})

describe("AgentChat with an agent that does not end a stopped message", () => {
  const stop = (chat: AgentChat, conversationId = "c1") =>
    chat.handleBrowserMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_cancel",
      conversationId,
    })

  const endOf = (outbox: AgentOutboundMessage[], turnId: string) =>
    outbox.flatMap((msg) =>
      msg.type === "agent_turn_end" && msg.turnId === turnId
        ? [msg.result]
        : [],
    )

  const isAnswered = (outbox: AgentOutboundMessage[], turnId: string) =>
    vi.waitFor(
      () =>
        expect(endOf(outbox, turnId)).toEqual([
          expect.objectContaining({
            outcome: "completed",
            stopReason: "end_turn",
          }),
        ]),
      { timeout: 5_000 },
    )

  // The message of c1 hangs; those of `others` run until they are stopped.
  const startHanging = async (
    launch: Partial<AgentLaunch> = {},
    others: string[] = [],
  ) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    onTestFinished(() => void vi.useRealTimers())
    const harness = await startChat({
      launch: { env: { FAKE_AGENT_PID_FILE: "pids" }, ...launch },
    })
    prompt(harness.chat, "c1", "hang")
    for (const id of others) prompt(harness.chat, id, "question")
    await vi.waitFor(
      () => {
        expect(replyText(harness.outbox, "c1")).toBe("working")
        expect(
          harness.outbox.filter((msg) => msg.type === "agent_question"),
        ).toHaveLength(others.length)
      },
      { timeout: 5_000 },
    )
    const pids = () => pidsIn(join(harness.chat.info.cwd, "pids"))
    const finish = (conversationId: string) => {
      const question = harness.outbox.find(
        (msg): msg is AgentQuestionMessage =>
          msg.type === "agent_question" &&
          msg.conversationId === conversationId,
      )
      harness.chat.handleBrowserMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_answer",
        requestId: question!.requestId,
        answers: null,
      })
    }
    return { ...harness, pids, finish }
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it.each([
    ["Stop", false],
    ["Stop", true],
    ["a page reload", false],
    ["a page that stays away", false],
  ])(
    "ends its process after %s and answers the next message (own process: %s)",
    async (how, processPerConversation) => {
      // Given a message that hangs
      const { chat, outbox, pids } = await startHanging({
        processPerConversation,
      })
      const hanging = pids()

      // When it is stopped, and stopped again before the limit
      if (how === "Stop") stop(chat)
      else chat.onBrowserDetached()
      if (how === "a page reload") chat.onBrowserAttached(false)
      if (how === "a page that stays away")
        await vi.advanceTimersByTimeAsync(DETACHED_GRACE_MS)
      await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS - 1)
      if (how === "a page that stays away") chat.onBrowserAttached(false)
      stop(chat)

      // Then it goes on until the limit, and a next message waits
      prompt(chat, "c1", "hello")
      await settle()
      expect(endOf(outbox, "c1-hang")).toEqual([])
      expect(endOf(outbox, "c1-hello")).toEqual([])
      expect(dispatchedTurns(outbox)).not.toContain("c1-hello")
      outbox.length = 0
      await vi.advanceTimersByTimeAsync(1)
      expect(endOf(outbox, "c1-hang")).toEqual([
        how === "a page that stays away"
          ? {
              outcome: "failed",
              error:
                "The reply expired while the Console was disconnected. Please retry.",
            }
          : { outcome: "completed", stopReason: "cancelled", usage: null },
      ])

      // And the next message is answered once the old process has ended
      await isAnswered(outbox, "c1-hello")
      expect(replyText(outbox, "c1")).toBe("echo:hello")
      expect(hanging.filter(isRunning)).toHaveLength(
        processPerConversation ? hanging.length - 1 : 0,
      )
      expect(
        outbox.filter((msg) => msg.type === "agent_status").at(-1),
      ).toEqual(expect.objectContaining({ state: "ready", error: null }))
    },
  )

  it.each([
    ["let go", false, 1],
    ["let go with an error", false, 1],
    ["exits", false, 2],
    ["exits", true, 2],
    ["is started again", false, 2],
    ["is started again", true, 2],
  ])(
    "answers a message sent after Stop once the stopped one ends before the limit: %s (own process: %s)",
    async (how, processPerConversation, processes) => {
      // Given a stopped message that the agent did not end yet
      const { chat, outbox, pids } = await startHanging({
        processPerConversation,
      })
      stop(chat)

      // When the chat sends the next one, and the old one ends
      prompt(chat, "c1", "hello")
      await settle()
      expect(endOf(outbox, "c1-hello")).toEqual([])
      expect(dispatchedTurns(outbox)).toEqual(["c1-hang"])
      if (how === "is started again") restartAgent(chat)
      else if (how === "exits") process.kill(pids()[0], "SIGKILL")
      else prompt(chat, "other", how)

      // Then the next message is answered after it, and the limit ends nothing
      await isAnswered(outbox, "c1-hello")
      await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)
      expect(
        outbox.flatMap((msg) =>
          msg.type === "agent_turn_end" && msg.conversationId === "c1"
            ? [msg.turnId]
            : [],
        ),
      ).toEqual(["c1-hang", "c1-hello"])
      expect(replyText(outbox, "c1")).toBe("workingecho:hello")
      expect(isRunning(pids()[0])).toBe(processes === 1)
      if (!processPerConversation) expect(pids()).toHaveLength(processes)
    },
  )

  it.each([
    [
      "Stop",
      { outcome: "completed", stopReason: "cancelled", dispatched: false },
    ],
    [
      "a page reload",
      { outcome: "completed", stopReason: "cancelled", dispatched: false },
    ],
    [
      "a page that stays away",
      {
        outcome: "failed",
        error:
          "The reply expired while the Console was disconnected. Please retry.",
      },
    ],
    ["a shutdown", { outcome: "failed", error: "The coding agent stopped." }],
  ])(
    "ends a message that waits for a stopped one at once on %s",
    async (how, result) => {
      // Given a message that waits for a stopped one, which refuses another
      const { chat, outbox } = await startHanging()
      stop(chat)
      prompt(chat, "c1", "hello")
      prompt(chat, "c1", "too many")
      expect(endOf(outbox, "c1-too many")).toEqual([
        {
          outcome: "failed",
          error: "The agent is still answering the previous message.",
        },
      ])
      // The console repeats a Stop that it cannot be sure arrived
      stopTurn(chat, "c1", "c1-hang")
      await settle()
      expect(endOf(outbox, "c1-hang")).toEqual([])
      expect(endOf(outbox, "c1-hello")).toEqual([])

      // When it is ended too
      if (how === "Stop") {
        stopTurn(chat, "c1", "c1-hello")
      } else if (how === "a page reload") chat.onBrowserAttached(false)
      else if (how === "a shutdown") await chat.stop()
      else {
        chat.onBrowserDetached()
        await vi.advanceTimersByTimeAsync(DETACHED_GRACE_MS)
        comeBack(chat)
      }

      // Then it never reached the agent, and only it has ended
      expect(endOf(outbox, "c1-hello")).toEqual([
        expect.objectContaining(result),
      ])
      if (how === "a shutdown") {
        expect(endOf(outbox, "c1-hang")).toHaveLength(1)
        return
      }
      expect(endOf(outbox, "c1-hang")).toEqual([])

      // And the next one waits as well, until the agent ends the stopped one
      prompt(chat, "c1", "again")
      await settle()
      expect(endOf(outbox, "c1-again")).toEqual([])
      prompt(chat, "other", "let go")
      await isAnswered(outbox, "c1-again")
      expect(dispatchedTurns(outbox)).not.toContain("c1-hello")
      expect(endOf(outbox, "c1-hello")).toHaveLength(1)
    },
  )

  it("does not end the next message when the limit of a stopped one passes", async () => {
    // Given a message that the agent ended at once after Stop
    const { chat, outbox } = await startHanging({}, ["c2"])
    stop(chat, "c2")
    await vi.waitFor(() => expect(endOf(outbox, "c2-question")).toHaveLength(1))

    // When the next one is still running at the limit of the first
    prompt(chat, "c2", "hang")
    await vi.waitFor(() => expect(replyText(outbox, "c2")).toMatch(/working$/))
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)

    // Then it goes on
    expect(endOf(outbox, "c2-hang")).toEqual([])
    expect(chat.turnSignalFor("c2")?.aborted).toBe(false)
  })

  it("holds only its own chat's next message until the other chats are done", async () => {
    // Given a stopped message that hangs beside one of another chat
    const { chat, outbox, pids, finish } = await startHanging({}, ["busy"])
    stop(chat)
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)
    expect(endOf(outbox, "c1-hang")).toHaveLength(1)

    // When the stopped chat and then a new chat send a message
    prompt(chat, "c1", "hello")
    prompt(chat, "new", "hello")

    // Then the new chat has its answer, and only the stopped chat waits
    await isAnswered(outbox, "new-hello")
    expect(dispatchedTurns(outbox).sort()).toEqual([
      "busy-question",
      "c1-hang",
      "new-hello",
    ])
    expect(endOf(outbox, "busy-question")).toEqual([])
    expect(pids().map(isRunning)).toEqual([true])

    // And once the other chat has its answer, a new process answers it
    finish("busy")
    await isAnswered(outbox, "busy-question")
    await isAnswered(outbox, "c1-hello")
    const events = outbox.flatMap((msg) =>
      msg.type === "agent_turn_end"
        ? [`${msg.turnId} ended`]
        : dispatchedTurns([msg]),
    )
    expect(events.indexOf("c1-hello")).toBeGreaterThan(
      events.indexOf("busy-question ended"),
    )
    expect(pids()).toHaveLength(2)
    expect(pids().map(isRunning)).toEqual([false, true])
  })

  it.each(["let go", "let go with an error"])(
    "keeps the process when the agent ends the message after the limit: %s",
    async (ending) => {
      // Given a stopped message past the limit, beside one of another chat, and
      // a next message that waits
      const { chat, outbox, pids, finish } = await startHanging({}, ["busy"])
      stop(chat)
      await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)

      // When the agent ends it after all
      prompt(chat, "other", ending)
      prompt(chat, "c1", "hello")

      // Then the next message is answered, and the other chat is not disturbed
      await isAnswered(outbox, "c1-hello")
      expect(endOf(outbox, "c1-hang")).toHaveLength(1)
      expect(endOf(outbox, "busy-question")).toEqual([])
      finish("busy")
      await isAnswered(outbox, "busy-question")
      expect(pids().map(isRunning)).toEqual([true])
    },
  )

  it.each(["Stop", "a page reload"])(
    "ends a waiting message at once on %s, and lets the next one wait",
    async (how) => {
      // Given a message that waits for another chat past the limit
      const { chat, outbox, pids, finish } = await startHanging({}, ["busy"])
      stop(chat)
      await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)
      prompt(chat, "c1", "hello")
      await settle()

      // When it is stopped too, and the chat sends another
      if (how === "Stop") stop(chat)
      else chat.onBrowserAttached(false)
      prompt(chat, "c1", "again")
      await settle()

      // Then the first never reached the agent, and the next waits as well
      expect(endOf(outbox, "c1-hello")).toEqual([
        expect.objectContaining({ stopReason: "cancelled", dispatched: false }),
      ])
      if (how === "Stop") {
        expect(dispatchedTurns(outbox)).not.toContain("c1-again")
        finish("busy")
      }
      await isAnswered(outbox, "c1-again")
      expect(dispatchedTurns(outbox)).not.toContain("c1-hello")
      expect(pids().map(isRunning)).toEqual([false, true])
    },
  )

  it("answers two chats past the limit once no other chat is busy", async () => {
    // Given two stopped messages that hang, beside one of another chat
    const { chat, outbox, pids, finish } = await startHanging({}, ["busy"])
    prompt(chat, "c2", "hang")
    await vi.waitFor(() => expect(replyText(outbox, "c2")).toMatch(/working$/))
    stop(chat)
    stop(chat, "c2")
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)

    // When both chats send a message, and the other chat is answered
    prompt(chat, "c1", "hello")
    prompt(chat, "c2", "hello")
    await settle()
    expect(pids().map(isRunning)).toEqual([true])
    finish("busy")

    // Then a new process answers both
    await isAnswered(outbox, "busy-question")
    await isAnswered(outbox, "c1-hello")
    await isAnswered(outbox, "c2-hello")
    expect(pids().map(isRunning)).toEqual([false, true])
  })

  it("answers messages sent while the process of a stopped chat ends", async () => {
    // Given a stopped message past the limit, whose process is being ended
    const { chat, outbox, pids } = await startHanging()
    stop(chat)
    await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)

    // When its chat and a new chat send a message at once
    prompt(chat, "c1", "hello")
    prompt(chat, "new", "hello")

    // Then one new process answers both
    await isAnswered(outbox, "c1-hello")
    await isAnswered(outbox, "new-hello")
    expect(pids().map(isRunning)).toEqual([false, true])
  })

  it.each(["exits", "is started again"])(
    "answers a waiting message when the shared process %s",
    async (event) => {
      // Given a message that waits for another chat past the limit
      const { chat, outbox, pids } = await startHanging({}, ["busy"])
      stop(chat)
      await vi.advanceTimersByTimeAsync(STOP_LIMIT_MS)
      prompt(chat, "c1", "hello")
      await settle()

      // When the process exits or the user starts the agent again
      if (event === "exits") process.kill(pids()[0], "SIGKILL")
      else restartAgent(chat)

      // Then a new one answers it
      await isAnswered(outbox, "c1-hello")
      expect(pids()).toHaveLength(2)
    },
  )
})
