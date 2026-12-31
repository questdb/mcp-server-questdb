import { join } from "node:path"
import * as acp from "@agentclientprotocol/sdk"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { WebSocket } from "ws"
import type {
  AgentOutboundMessage,
  AgentQuestionMessage,
} from "../../agentProtocol.js"
import { DETACHED_GRACE_MS } from "../../agent/agentChat.js"
import type { Log } from "../../types.js"
import { createBrowserConn } from "../../wsServer.js"
import {
  type Harness,
  startChat,
  handled,
  comeBack,
  createBridge,
  useAgent,
  agentThat,
  say,
  stopTurn,
  prompt,
  waitFor,
  turnEnd,
  dispatchedTurns,
  isReady,
  isError,
  endOfTurn,
  replyText,
  pidsIn,
  startStreaming,
} from "./harness.js"

describe("AgentChat", () => {
  const cancelledUnsent = {
    outcome: "completed",
    stopReason: "cancelled",
    dispatched: false,
  }
  const agentStopped = {
    outcome: "failed",
    error: "The coding agent stopped.",
  }

  it.each(
    [
      {
        until: "the same page is back",
        happens: () => undefined,
        result: { outcome: "completed", stopReason: "end_turn" },
        dispatched: ["c1-hello"],
      },
      {
        until: "a new page opens",
        happens: ({ chat }: Harness) => chat.onBrowserAttached(false),
        result: cancelledUnsent,
        dispatched: [],
      },
      {
        until: "the grace period is over",
        happens: () => vi.advanceTimersByTime(DETACHED_GRACE_MS),
        result: {
          outcome: "failed",
          error: expect.stringMatching(/expired/) as unknown,
        },
        dispatched: [],
      },
      {
        until: "the agent exits",
        happens: ({ chat }: Harness) =>
          pidsIn(join(chat.info.cwd, "pids")).forEach((pid) =>
            process.kill(pid),
          ),
        result: agentStopped,
        dispatched: [],
      },
    ].flatMap((row) => [
      { ...row, processPerConversation: false },
      { ...row, processPerConversation: true },
    ]),
  )(
    "keeps a message from the agent while no page is there until $until (process per conversation: $processPerConversation)",
    async ({ happens, result, dispatched, processPerConversation }) => {
      // Given a page that leaves before the session for its message is open
      const log = vi.fn<Log>()
      const harness = await startChat({
        log,
        launch: {
          processPerConversation,
          env: { FAKE_AGENT_PID_FILE: "pids" },
        },
      })
      const { chat, outbox, store } = harness
      const realSetTimeout = setTimeout
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
      onTestFinished(() => void vi.useRealTimers())
      prompt(chat, "c1", "hello")
      chat.onBrowserDetached()
      const saved = await vi.waitFor(async () => {
        const mapping = await store.get("c1")
        if (!mapping) throw new Error("no session yet")
        return mapping
      })
      await new Promise((resolve) => realSetTimeout(resolve, 60))
      const sent = () =>
        log.mock.calls.filter(([, text]) => text === "sending prompt to agent")
      expect(sent()).toEqual([])

      // When
      happens(harness)
      vi.useRealTimers()
      if (result === agentStopped)
        await vi.waitFor(() =>
          expect(log).toHaveBeenCalledWith(
            "ERROR",
            "agent turn failed: The coding agent stopped.",
          ),
        )
      comeBack(chat)

      // Then the console learns whether the agent has it
      expect((await waitFor(outbox, turnEnd("c1"))).result).toMatchObject(
        result,
      )
      expect(dispatchedTurns(outbox)).toEqual(dispatched)
      expect(sent()).toHaveLength(dispatched.length)
      if (result === agentStopped && !processPerConversation)
        expect(outbox.filter(isError).at(-1)?.error).toBe(
          "The agent stopped. Start it again to continue.",
        )

      // And the next message is answered in the session that was opened
      outbox.length = 0
      prompt(chat, "c1", "next")
      await waitFor(outbox, turnEnd("c1"))
      expect(replyText(outbox, "c1")).toBe("echo:next")
      expect((await store.get("c1"))?.sessionId).toBe(saved.sessionId)
    },
  )

  it("keeps a turn's end the socket could not write, and delivers it when the console is back", async () => {
    // Given a console whose socket stops taking frames as it closes
    let writable = true
    const { chat, outbox, failedSends } = await startChat({
      writable: () => writable,
      onDispatched: () => (writable = false),
    })
    await waitFor(outbox, isReady)

    // When a turn ends while the socket is closing, then the console is back
    prompt(chat, "c1", "hello")
    await waitFor(failedSends, turnEnd("c1"))
    const deliveredWhileClosing = outbox.filter(turnEnd("c1")).length
    const failedTurnEnds = failedSends.filter(turnEnd("c1")).length
    expect(failedTurnEnds).toBe(1)
    expect(deliveredWhileClosing).toBe(0)
    expect(replyText(outbox, "c1")).toBe("")
    expect(replyText(failedSends, "c1")).toBe("echo:hello")
    writable = true
    chat.onBrowserDetached()
    comeBack(chat)

    // Then
    expect(outbox.filter(turnEnd("c1"))).toHaveLength(1)
    expect(replyText(outbox, "c1")).toBe("echo:hello")
  })
})

describe("AgentChat while the console is away", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const numbered = (outbox: AgentOutboundMessage[]) =>
    outbox.filter((msg) => "seq" in msg)

  it.each(["hello", "question"])(
    "sends a returning console all that follows the last frame it handled, once and in order (%s)",
    async (text) => {
      // Given replies of two chats that were written to the console's socket
      const { chat, outbox } = await startChat()
      prompt(chat, "c1", text)
      prompt(chat, "c2", "two links")
      if (text === "question") {
        await waitFor(
          outbox,
          (msg): msg is AgentQuestionMessage =>
            msg.type === "agent_question" && msg.conversationId === "c1",
        )
        stopTurn(chat, "c1")
      }
      await waitFor(outbox, turnEnd("c1"))
      await vi.waitFor(() =>
        expect(replyText(outbox, "c2")).toBe("first:accept"),
      )
      const written = numbered(outbox)
      expect(written.length).toBeGreaterThan(3)

      // When the socket had passed on only a part of them, however much
      for (let has = 0; has <= written.length; has++) {
        outbox.length = 0
        comeBack(chat, { lastSeq: has })

        // Then
        expect(numbered(outbox)).toEqual(written.slice(has))
      }
    },
  )

  it("does not keep what the console handled before it answered a ping", async () => {
    // Given a reply before a ping, and one between the ping and its answer
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    const onAnswered = chat.onPingSent()
    prompt(chat, "c2", "hello")
    await waitFor(outbox, turnEnd("c2"))

    // When
    onAnswered()
    outbox.length = 0
    comeBack(chat, { lastSeq: 0 })

    // Then
    expect(replyText(outbox, "c1")).toBe("")
    expect(outbox.some(turnEnd("c1"))).toBe(false)
    expect(replyText(outbox, "c2")).toBe("echo:hello")
    expect(outbox.filter(turnEnd("c2"))).toHaveLength(1)
  })

  it.each([
    { has: "all of it", running: true, missing: 0 },
    { has: "all but its last pieces", running: true, missing: 2 },
    { has: "all but its last pieces", running: false, missing: 2 },
    { has: "only its start", running: true, missing: Infinity },
    { has: "only its start", running: false, missing: Infinity },
  ])(
    "lets a reply that is too large to keep go on, for a console that comes back with $has (running: $running)",
    async ({ running, missing }) => {
      // Given a console that is there while a reply outgrows what is kept
      const { chat, outbox } = await startChat({ maxBufferedBytes: 800 })
      prompt(chat, "c1", running ? "slow" : "burst:40")
      if (running)
        await vi.waitFor(
          () => expect(replyText(outbox, "c1").length).toBeGreaterThan(10),
          { timeout: 5_000 },
        )
      else await waitFor(outbox, turnEnd("c1"))
      expect(outbox.some(turnEnd("c1"))).toBe(!running)

      // When the console comes back
      const shown = replyText(outbox, "c1").length
      const last = handled.get(chat)!
      outbox.length = 0
      comeBack(chat, { lastSeq: Math.max(1, last - missing) })

      // Then it gets the rest, or is told that a part is missing
      if (missing === Infinity) {
        const { result } = await waitFor(outbox, turnEnd("c1"))
        expect(result).toEqual({
          outcome: "failed",
          error: expect.stringMatching(/too large.*retry/i) as unknown,
        })
        expect(replyText(outbox, "c1")).toBe("")
        return
      }
      expect(shown).toBeGreaterThan(10)
      if (running) {
        expect(replyText(outbox, "c1")).toBe(".".repeat(missing))
        expect(outbox.some(turnEnd("c1"))).toBe(false)
        await vi.waitFor(() =>
          expect(replyText(outbox, "c1").length).toBeGreaterThan(missing + 2),
        )
      } else {
        expect(outbox.filter(turnEnd("c1"))).toMatchObject([
          { result: { outcome: "completed" } },
        ])
      }
    },
  )

  it("stops the large reply, not the small one that is sent as they no longer fit", async () => {
    // Given a large reply that still runs, and then a small one, while the
    // console is away
    let onLargeSent = () => {}
    const largeSent = new Promise<void>((resolve) => (onLargeSent = resolve))
    let onSmallReceived = () => {}
    const smallReceived = new Promise<void>(
      (resolve) => (onSmallReceived = resolve),
    )
    let onCancelled = () => {}
    const cancelled = new Promise<void>((resolve) => (onCancelled = resolve))
    let opened = 0
    const app = acp
      .agent()
      .onRequest("initialize", () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
      }))
      .onRequest("session/new", () => ({ sessionId: `s${++opened}` }))
      .onNotification("session/cancel", () => onCancelled())
      .onRequest("session/prompt", async ({ client, params }) => {
        const last = params.prompt.at(-1)
        const isLarge = last?.type === "text" && last.text === "large"
        if (!isLarge) onSmallReceived()
        await (isLarge ? smallReceived : largeSent)
        await client.notify("session/update", {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: isLarge ? "a".repeat(800) : "ok" },
          },
        })
        if (!isLarge) return { stopReason: "end_turn" }
        onLargeSent()
        await cancelled
        return { stopReason: "cancelled" }
      })
    useAgent(app)
    const log = vi.fn<Log>()
    const { chat, outbox } = await startChat({
      log,
      maxBufferedBytes: 1_000,
      onDispatched: (chat) => {
        if (dispatchedTurns(outbox).length === 2) chat.onBrowserDetached()
      },
    })
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "large")
    prompt(chat, "c2", "small")
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        "INFO",
        "agent turn finished: cancelled",
      ),
    )
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("INFO", "agent turn finished: end_turn"),
    )

    // When the console is back
    comeBack(chat)

    // Then
    const { result } = await waitFor(outbox, turnEnd("c1"))
    expect(result).toMatchObject({
      outcome: "failed",
      error: expect.stringMatching(/too large/) as unknown,
    })
    expect(replyText(outbox, "c1")).toBe("")
    expect(replyText(outbox, "c2")).toBe("ok")
    expect(outbox.filter(turnEnd("c2"))).toMatchObject([
      { result: { outcome: "completed" } },
    ])
  })

  describe("with a message or a Stop that the old connection lost", () => {
    const notReceived = { outcome: "completed", dispatched: false }
    const lost = {
      outcome: "failed",
      error: "The connection to Fake Agent was lost.",
    }

    it("says that a message was lost, or cancelled if the user stopped it, and stops the running one", async () => {
      // Given a running reply
      const { chat, outbox } = await startStreaming()

      // When
      comeBack(chat, {
        turns: [
          { conversationId: "c1", turnId: "c1-slow", cancelled: true },
          { conversationId: "c1", turnId: "c1-lost" },
          { conversationId: "c2", turnId: "c2-lost" },
          { conversationId: "c3", turnId: "c3-lost", cancelled: true },
        ],
      })

      // Then
      await waitFor(outbox, turnEnd("c1"))
      await vi.waitFor(() =>
        expect(
          outbox.flatMap((msg) =>
            msg.type === "agent_turn_end" ? [[msg.turnId, msg.result]] : [],
          ),
        ).toMatchObject([
          ["c1-lost", lost],
          ["c2-lost", lost],
          ["c3-lost", notReceived],
          ["c1-slow", { outcome: "completed", stopReason: "cancelled" }],
        ]),
      )
    })

    it("leaves a running reply, and gives a finished one its own end", async () => {
      // Given a running reply, and one that ended unseen
      const { chat, outbox } = await startStreaming()
      prompt(chat, "c2", "hello")
      const end = await waitFor(outbox, turnEnd("c2"))
      outbox.length = 0

      // When
      comeBack(chat, {
        lastSeq: end.seq! - 1,
        turns: [
          { conversationId: "c1", turnId: "c1-slow" },
          { conversationId: "c2", turnId: "c2-hello", cancelled: true },
        ],
      })

      // Then
      expect(outbox.filter(turnEnd("c2"))).toEqual([end])
      await vi.waitFor(() =>
        expect(replyText(outbox, "c1").length).toBeGreaterThan(3),
      )
      expect(outbox.some(turnEnd("c1"))).toBe(false)
    })

    it.each([true, false])(
      "does not send the agent a message withdrawn during the cut (the stopped one ended before: %s)",
      async (endsBefore) => {
        // Given a message that waits for a stopped one, and a cut
        const log = vi.fn<Log>()
        const { chat, outbox } = await startChat({
          log,
          onDispatched: (chat, turnId) => {
            if (endsBefore && turnId === "c3-let go") chat.onBrowserDetached()
          },
        })
        prompt(chat, "c1", "hang")
        await vi.waitFor(() => expect(replyText(outbox, "c1")).toBe("working"))
        stopTurn(chat, "c1")
        prompt(chat, "c1", "hello")
        const letGo = () => prompt(chat, "c3", "let go")
        const hasEnded = () =>
          vi.waitFor(() =>
            expect(log).toHaveBeenCalledWith(
              "INFO",
              "agent turn finished: cancelled",
            ),
          )
        if (endsBefore) {
          letGo()
          await hasEnded()
        } else chat.onBrowserDetached()

        // When the console withdraws the waiting message and comes back
        comeBack(chat, {
          turns: [
            { conversationId: "c1", turnId: "c1-hang", cancelled: true },
            { conversationId: "c1", turnId: "c1-hello", cancelled: true },
          ],
        })
        if (!endsBefore) {
          letGo()
          await hasEnded()
        }

        // Then
        await vi.waitFor(() =>
          expect(
            outbox
              .filter(turnEnd("c1"))
              .map(({ turnId }) => turnId)
              .sort(),
          ).toEqual(["c1-hang", "c1-hello"]),
        )
        expect(outbox.filter(turnEnd("c1"))).toContainEqual(
          expect.objectContaining({
            turnId: "c1-hello",
            result: expect.objectContaining(notReceived) as unknown,
          }),
        )
        expect(dispatchedTurns(outbox)).not.toContain("c1-hello")
        expect(replyText(outbox, "c1")).toBe("working")
      },
    )
  })

  it("tells a returning console when another pairing discarded its replay", async () => {
    // Given a console that leaves and is replaced
    const { chat } = await startChat()
    const { session, sent, attach, hello } = createBridge()
    session.attachAgentChannel(chat)
    const leave = attach()
    const id = hello()
    leave()
    const other = attach()
    hello()
    other()

    // When the original console returns, then reconnects again
    const close = attach(id)
    const current = hello()
    close()
    const finish = attach(current)
    hello()
    finish()

    // Then only the last connection can receive replay
    expect(
      sent.filter((msg) => msg.type === "hello_ack").map((msg) => msg.resumed),
    ).toEqual([false, false, false, true])
  })

  it("replays an offline reply exactly once after a reconnect closes before hello", async () => {
    // Given a reply that finishes after the paired socket closes
    const log = vi.fn()
    const { chat, outbox } = await startChat({
      log,
      onDispatched: () => disconnect(),
    })
    const { session, attach, hello } = createBridge()
    session.attachAgentChannel(chat)
    const disconnect = attach()
    const issued = hello()
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "hello")
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("INFO", "agent turn finished: end_turn"),
    )

    // When one retry closes before hello and the next pairs with the original ID
    const failedRetry = attach(issued)
    failedRetry()
    expect(outbox.filter(turnEnd("c1"))).toHaveLength(0)
    const has = () => ({ lastSeq: handled.get(chat) ?? 0, turns: [] })
    const close = attach(issued)
    const resumed = hello(has())

    // Then the same conversation gets its reply, even across another reconnect
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(outbox.filter(turnEnd("c1"))).toHaveLength(1)
    close()
    const finish = attach(resumed)
    hello(has())
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(outbox.filter(turnEnd("c1"))).toMatchObject([
      {
        turnId: "c1-hello",
        result: { outcome: "completed", stopReason: "end_turn" },
      },
    ])
    finish()
  })

  it("keeps expiry authoritative while saving the finished session", async () => {
    // Given an offline reply whose final mapping write crosses the deadline
    const { chat, outbox, store } = await startChat({
      onDispatched: (chat) => chat.onBrowserDetached(),
    })
    await waitFor(outbox, isReady)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const save = store.compareAndSet.bind(store)
    vi.spyOn(store, "compareAndSet").mockImplementation((id, before, next) => {
      const writing = save(id, before, next)
      if (before?.instructionsPending && !next?.instructionsPending) {
        vi.advanceTimersByTime(DETACHED_GRACE_MS)
        comeBack(chat)
      }
      return writing
    })

    // When the console returns before that write finishes
    prompt(chat, "c1", "hello")
    const end = await waitFor(outbox, turnEnd("c1"))

    // Then a discarded reply is not reported as complete
    expect(replyText(outbox, "c1")).toBe("")
    expect(end.result.outcome).toBe("failed")
    if (end.result.outcome === "failed")
      expect(end.result.error).toMatch(/expired/i)
  })

  it.each([
    ["just fits the replay", 5, "completed"],
    ["is too large for the replay", 6, "failed"],
  ] as const)(
    "gives a returning console all of a reply that %s, or says it is lost",
    async (_name, count, outcome) => {
      // Given a socket that has sent nothing on yet, and an agent that replies
      // with large pieces while the console is away
      const piece = "x".repeat(6_600_000)
      useAgent(
        agentThat(async ({ client, params }) => {
          for (let i = 0; i < count; i++)
            await client.notify("session/update", say(params.sessionId, piece))
          return { stopReason: "end_turn" }
        }),
      )
      const terminate = vi.fn()
      const socket = {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
        send: (data: string) => {
          socket.bufferedAmount += data.length
        },
        close: () => undefined,
        terminate,
      }
      const conn = createBrowserConn(socket, {})
      const log = vi.fn<Log>()
      const { chat, outbox } = await startChat({
        log,
        writable: (msg) => conn.send(msg),
        onDispatched: (chat) => chat.onBrowserDetached(),
      })
      await waitFor(outbox, isReady)
      prompt(chat, "c1", "large")
      await vi.waitFor(
        () =>
          expect(log).toHaveBeenCalledWith(
            "INFO",
            expect.stringMatching(/^agent turn finished/),
          ),
        { timeout: 5000 },
      )

      // When the console returns
      comeBack(chat)

      // Then the socket takes the whole replay, and only a complete reply ends
      // as completed
      expect(terminate).not.toHaveBeenCalled()
      expect(outbox.filter(turnEnd("c1"))[0].result.outcome).toBe(outcome)
      expect(replyText(outbox, "c1").length).toBe(
        outcome === "completed" ? count * piece.length : 0,
      )
    },
  )

  it("reports an expired offline reply to the returning console exactly once", async () => {
    // Given a prompt whose reply finishes while the console is away
    const log = vi.fn()
    const { chat, outbox } = await startChat({
      log,
      onDispatched: (chat) => chat.onBrowserDetached(),
    })
    await waitFor(outbox, isReady)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    prompt(chat, "c1", "hello")
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("INFO", "agent turn finished: end_turn"),
    )

    // When the same console returns after replay has expired
    vi.advanceTimersByTime(DETACHED_GRACE_MS + 1)
    comeBack(chat)
    chat.onBrowserDetached()
    comeBack(chat)

    // Then it can settle the original turn without showing a partial success,
    // and knows that the agent has the message
    expect(dispatchedTurns(outbox)).toEqual(["c1-hello"])
    expect(replyText(outbox, "c1")).toBe("")
    const ends = outbox.filter(turnEnd("c1"))
    expect(ends).toHaveLength(1)
    expect(ends[0].turnId).toBe("c1-hello")
    const { result } = ends[0]
    expect(result.outcome).toBe("failed")
    if (result.outcome === "failed") expect(result.error).toMatch(/retry/i)
  })

  it("stops a running turn when the console stays away past the grace period", async () => {
    // Given a turn that streams until it is stopped
    const { chat, outbox } = await startStreaming()

    // When the console leaves for the whole grace period, then comes back
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    chat.onBrowserDetached()
    vi.advanceTimersByTime(DETACHED_GRACE_MS)
    vi.useRealTimers()
    comeBack(chat)

    // Then the agent was told to stop, and the turn ends as expired, not as
    // the user's Stop
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result.outcome).toBe("failed")
    if (end.result.outcome === "failed")
      expect(end.result.error).toMatch(/expired.*retry/i)
  })

  it("keeps a running turn when the console comes back within the grace period", async () => {
    // Given a turn that streams until it is stopped
    const { chat, outbox } = await startStreaming()

    // When the console comes back just before the grace period ends
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    chat.onBrowserDetached()
    vi.advanceTimersByTime(DETACHED_GRACE_MS - 1)
    comeBack(chat)
    vi.advanceTimersByTime(DETACHED_GRACE_MS)
    vi.useRealTimers()

    // Then the turn goes on streaming, with no end
    const streamed = replyText(outbox, "c1").length
    await vi.waitFor(() => {
      if (replyText(outbox, "c1").length <= streamed)
        throw new Error("not streaming")
    })
    expect(outbox.some(turnEnd("c1"))).toBe(false)
  })

  it("stops the running turns when a fresh console pairs, so a reloaded page can use its conversation again", async () => {
    // Given a turn that streams until it is stopped
    const { chat, outbox } = await startStreaming()

    // When the page reloads: its socket closes and the new page pairs
    chat.onBrowserDetached()
    chat.onBrowserAttached(false)

    // Then the old turn is stopped, and the conversation takes a new message
    const stopped = await waitFor(outbox, turnEnd("c1"))
    expect(stopped).toMatchObject({
      turnId: "c1-slow",
      result: { outcome: "completed", stopReason: "cancelled" },
    })
    prompt(chat, "c1", "hello")
    const next = await waitFor(outbox, endOfTurn("c1-hello"))
    expect(next.result).toMatchObject({ outcome: "completed" })
  })
})
