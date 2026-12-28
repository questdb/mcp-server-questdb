import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import type {
  AgentOutboundMessage,
  AgentStatusMessage,
} from "../../agentProtocol.js"
import type { Log } from "../../types.js"
import { AcpAgentProcess } from "../../agent/acpAgentProcess.js"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import {
  customAgentLaunch,
  resolveAgentLaunch,
} from "../../agent/agentPresets.js"
import { parseInboundAgentMessage } from "../../agent/inboundMessages.js"
import {
  FAKE_AGENT,
  type Harness,
  startChat,
  createBridge,
  useAgent,
  pick,
  stopTurn,
  restartAgent,
  answerQuestion,
  prompt,
  waitFor,
  turnEnd,
  dispatchedTurns,
  isReady,
  isError,
  isQuestion,
  endOfTurn,
  configOf,
  replyText,
  startRouteEcho,
} from "./harness.js"

const noticesOf = (outbox: AgentOutboundMessage[], conversationId: string) =>
  outbox.flatMap((msg) =>
    msg.type === "agent_update" &&
    msg.conversationId === conversationId &&
    msg.update.kind === "notice"
      ? [msg.update]
      : [],
  )

describe("AgentChat", () => {
  it("answers a prompt in its conversation and applies the chosen effort first", async () => {
    // Given
    const { chat, outbox } = await startChat()
    pick(chat, "deep", "low")

    // When
    prompt(chat, "c1", "hello")

    // Then
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result).toEqual({
      outcome: "completed",
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 5 },
      // The fixture keeps Fast even after a request for Deep.
      modelName: "Fast",
    })
    expect(replyText(outbox, "c1")).toBe("echo:hello")
    expect(configOf(outbox, "c1")?.effort?.current).toBe("low")
  })

  it("tells the console the agent's commands, and that it reads images", async () => {
    // Given
    const { outbox } = await startChat()

    // When
    const status = await waitFor(
      outbox,
      (msg): msg is AgentStatusMessage =>
        msg.type === "agent_status" && (msg.commands?.length ?? 0) > 0,
    )

    // Then
    expect(status.commands).toContainEqual({
      name: "review",
      description: "Review the current changes",
      hint: "[focus]",
    })
    expect(status.commands).toContainEqual({
      name: "compact",
      description: "Summarize the conversation",
      hint: null,
    })
    expect(status.acceptsImages).toBe(true)
  })

  it("lists a command only under the full name the agent knows it by", async () => {
    // Given an agent with commands of any name length
    const skill =
      "performance-optimization-advisor:providing-performance-optimization-advice"
    const longest = "a".repeat(256)
    const app = acp
      .agent()
      .onRequest("initialize", () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
      }))
      .onRequest("session/new", async ({ client }) => {
        await client.notify("session/update", {
          sessionId: "s",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: ["b".repeat(257), skill, longest].map(
              (name) => ({ name, description: "" }),
            ),
          },
        })
        return { sessionId: "s" }
      })
    useAgent(app)

    // When
    const { outbox } = await startChat()
    const { commands } = await waitFor(outbox, isReady)

    // Then none is cut, and one that is too long is left out
    expect(commands?.map(({ name }) => name)).toEqual([skill, longest])
  })

  it("sends the images the user attached to an agent that reads them", async () => {
    // Given
    const { chat, outbox } = await startChat()

    // When
    chat.handleBrowserMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_prompt",
      conversationId: "c1",
      turnId: "t1",
      prompt: [
        { type: "text", text: "What is this?" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    })
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(replyText(outbox, "c1")).toBe("I see 1 image (image/png).")
  })

  it("tells the console once that the agent has a message, only when it was sent to it", async () => {
    // Given messages that never reach the agent: stopped first, one that needs
    // the earlier conversation, one during another answer and a refused one
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "stopped")
    stopTurn(chat, "c1")
    chat.handleBrowserMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_prompt",
      conversationId: "c2",
      turnId: "c2-history",
      prompt: [{ type: "text", text: "and then?" }],
      continuesSession: true,
    })
    await waitFor(outbox, turnEnd("c2"))
    chat.handleRejectedMessage({
      type: "agent_prompt",
      conversationId: "c1",
      turnId: "c1-refused",
      reason: "Too long.",
    })

    // When one is answered, and one fails in the agent
    prompt(chat, "c1", "hello")
    prompt(chat, "c1", "too early")
    await vi.waitFor(() =>
      expect(outbox.filter(turnEnd("c1")).map(({ turnId }) => turnId)).toEqual([
        "c1-stopped",
        "c1-refused",
        "c1-too early",
        "c1-hello",
      ]),
    )
    prompt(chat, "c2", "auth")
    await vi.waitFor(() => expect(outbox.filter(turnEnd("c2"))).toHaveLength(2))

    // Then the ones that were not sent say why
    expect(outbox.filter(turnEnd("c1")).map(({ result }) => result)).toEqual([
      expect.objectContaining({ stopReason: "cancelled" }),
      { outcome: "failed", error: "Too long." },
      {
        outcome: "failed",
        error: "The agent is still answering the previous message.",
      },
      expect.objectContaining({ stopReason: "end_turn" }),
    ])

    // And only the two were dispatched, after the status with their session
    // and before the rest of the reply
    expect(dispatchedTurns(outbox)).toEqual(["c1-hello", "c2-auth"])
    const dispatched = outbox.findIndex(
      (msg) => msg.type === "agent_update" && msg.turnId === "c1-hello",
    )
    expect(outbox[dispatched]).toMatchObject({ update: { kind: "dispatched" } })
    expect(configOf(outbox.slice(0, dispatched), "c1")).toBeDefined()
  })

  it("answers a tool call that is still open when its turn ends by itself", async () => {
    // Given a turn with a tool call that the console is still running
    const { session, sent, attach, hello } = createBridge()
    const { chat, outbox } = await startChat()
    session.attachAgentChannel(chat)
    attach()
    hello()
    prompt(chat, "c1", "question")
    const { requestId: question } = await waitFor(outbox, isQuestion)
    const running = session.callBrowserTool(
      "run_query",
      { sql: "insert into t values (1)" },
      undefined,
      "c1",
    )
    const [call] = sent.filter((msg) => msg.type === "tool_call")

    // When the agent finishes its reply without waiting for the call
    answerQuestion(chat, question, null)
    const end = await waitFor(outbox, turnEnd("c1"))

    // Then the call is answered at once, not as cancelled by the user, and its
    // late result goes nowhere
    expect(end.result).toMatchObject({ stopReason: "end_turn" })
    expect(await running).toEqual({
      content: [
        {
          type: "text",
          text: "turn_ended: your reply in the Web Console chat ended before this tool call finished. The call may have completed in the console. Verify current state first; do NOT retry a data-modifying call unless verification shows it did not apply.",
        },
      ],
      isError: true,
    })
    const answered = sent.length
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "late" }],
    })
    expect(sent).toHaveLength(answered)
  })

  const SIGN_IN =
    "Open Fake Agent in your terminal and sign in, then try again."

  it.each([
    ["auth", SIGN_IN, SIGN_IN],
    ["throw:Not logged in. Please log in.", SIGN_IN, SIGN_IN],
    ["throw:The model is not available.", "The model is not available.", null],
  ])(
    "says why the agent failed %j instead of a protocol error",
    async (text, error, statusError) => {
      // Given
      const { chat, outbox } = await startChat()
      await waitFor(outbox, isReady)

      // When
      prompt(chat, "c1", text)

      // Then
      const end = await waitFor(outbox, turnEnd("c1"))
      expect(end.result).toEqual({ outcome: "failed", error })
      const status = outbox.filter((msg) => msg.type === "agent_status").at(-1)
      expect(status?.error).toBe(statusError)
    },
  )

  it("remembers each conversation's agent session across bridge restarts", async () => {
    // Given
    const first = await startChat()
    prompt(first.chat, "c1", "hello")
    await waitFor(first.outbox, turnEnd("c1"))
    const sessionId = (await first.store.get("c1"))?.sessionId
    await first.chat.stop()

    // When
    const second = await startChat({ storePath: first.storePath })

    second.chat.handleBrowserMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_prompt",
      conversationId: "c1",
      turnId: "again",
      prompt: [{ type: "text", text: "again" }],
      continuesSession: true,
    })
    await waitFor(second.outbox, turnEnd("c1"))

    // Then the reopened session answers, without what the agent said while
    // it was being reopened
    expect(sessionId).toMatch(/^fake-/)
    expect((await second.store.get("c1"))?.sessionId).toBe(sessionId)
    expect(replyText(second.outbox, "c1")).toBe("echo:again")
    expect(noticesOf(second.outbox, "c1")).toEqual([])
  })

  it("resumes the winning session on a prestarted bridge and after a restart", async () => {
    // Given two bridges with distinct warm sessions and one shared store
    const resumed: string[] = []
    const prompted: [sessionId: string, blocks: number][] = []
    let created = 0
    const send = async ({ chat, outbox }: Harness, conversationId: string) => {
      prompt(chat, conversationId, "hello")
      const end = await waitFor(outbox, turnEnd(conversationId))
      expect(end.result.outcome).toBe("completed")
    }
    const app = acp
      .agent()
      .onRequest("session/new", async () => {
        const sessionId = `s${++created}`
        // While the first bridge is opening s3, the other claims the chat.
        if (sessionId === "s3") await send(second, "race")
        return { sessionId }
      })
      .onRequest("session/resume", ({ params }) => {
        resumed.push(params.sessionId)
        return {}
      })
      .onRequest("session/prompt", ({ params }) => {
        prompted.push([params.sessionId, params.prompt.length])
        return { stopReason: "end_turn" }
      })
    const client = acp.client().connect(app)
    const connection = vi
      .spyOn(AcpAgentProcess.prototype, "connection")
      .mockResolvedValue({
        generation: 1,
        agent: client.agent,
        capabilities: { sessionCapabilities: { resume: {} } },
      })
    onTestFinished(() => {
      connection.mockRestore()
      client.close()
    })
    const first = await startChat()
    await waitFor(first.outbox, isReady)
    const second = await startChat({ storePath: first.storePath })
    await waitFor(second.outbox, isReady)

    // When the waiting bridge continues a saved chat, then wins a new one
    await send(first, "saved")
    await send(second, "saved")
    await send(first, "race")
    await first.chat.stop()
    await second.chat.stop()
    const third = await startChat({ storePath: first.storePath })
    await send(third, "saved")
    await send(third, "race")

    // Then no prompt goes to s3. Only the first prompt of each winning
    // session carries the extra instructions, even after both bridges stop.
    expect(resumed).toEqual(["s1", "s2", "s1", "s2"])
    expect(prompted).toEqual([
      ["s1", 2],
      ["s1", 1],
      ["s2", 2],
      ["s2", 1],
      ["s1", 1],
      ["s2", 1],
    ])
  })

  it("requests missing history before dispatching to a replacement session", async () => {
    const first = await startChat()
    prompt(first.chat, "c1", "Cobalt-917")
    await waitFor(first.outbox, turnEnd("c1"))
    await first.chat.stop()

    const { chat, outbox } = await startChat({
      storePath: first.storePath,
      launch: { env: { FAKE_AGENT_REJECT_RESUME: "1" } },
    })
    const followUp = parseInboundAgentMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_prompt",
      conversationId: "c1",
      turnId: "follow",
      prompt: [{ type: "text", text: "which title?" }],
      continuesSession: true,
    })
    if (followUp?.type !== "agent_prompt") throw new Error("Expected prompt")
    chat.handleBrowserMessage(followUp)
    expect((await waitFor(outbox, turnEnd("c1"))).result).toMatchObject({
      outcome: "failed",
      needsHistory: true,
    })
    expect(replyText(outbox, "c1")).toBe("")

    prompt(chat, "c1", "Cobalt-917: which title?")
    await vi.waitFor(() => expect(outbox.filter(turnEnd("c1"))).toHaveLength(2))
    expect(replyText(outbox, "c1")).toBe("echo:Cobalt-917: which title?")
    chat.handleBrowserMessage({ ...followUp, turnId: "more" })
    await vi.waitFor(() => expect(outbox.filter(turnEnd("c1"))).toHaveLength(3))
    expect(replyText(outbox, "c1")).toContain("echo:which title?")
  })

  it("blocks a Gemini prompt when the session never lists the QuestDB tools and recovers after retry", async () => {
    let trusted = false
    const { chat, outbox } = await startChat({
      launch: { id: "gemini" },
      onMcpServerOffered: (chat, route) => {
        chat.routeOf(route)!.toolsListed = trusted
      },
    })
    const failed = await waitFor(outbox, isError)
    expect(failed.error).toContain("/permissions trust")
    prompt(chat, "c1", "list tables")
    const { result } = await waitFor(outbox, turnEnd("c1"))
    expect(result.outcome).toBe("failed")
    if (result.outcome === "failed")
      expect(result.error).toContain("did not load the QuestDB tools")
    expect(replyText(outbox, "c1")).toBe("")

    trusted = true
    restartAgent(chat)
    await waitFor(outbox, isReady)
    prompt(chat, "c2", "hello")
    expect((await waitFor(outbox, turnEnd("c2"))).result.outcome).toBe(
      "completed",
    )
  })

  it.each(["before", "after"])(
    "says why the QuestDB tools did not start when the agent reports it %s it opens the session",
    async (when) => {
      // Given an agent that reports the failure while no message uses the session
      const { chat, outbox } = await startChat({
        launch: { env: { FAKE_AGENT_TOOLS_FAIL: when } },
      })
      const isToolsError = (
        msg: AgentOutboundMessage,
      ): msg is AgentStatusMessage =>
        msg.type === "agent_status" &&
        msg.state === "error" &&
        /could not start the QuestDB tools.*502 Bad Gateway/.test(
          msg.error ?? "",
        )

      // Then the console learns it before the first message
      await waitFor(outbox, isToolsError)

      // And a message does not make the agent look ready
      outbox.length = 0
      prompt(chat, "c1", "hello")
      await waitFor(outbox, turnEnd("c1"))
      await waitFor(outbox, isToolsError)
      await vi.waitFor(() =>
        expect(
          outbox.filter((msg) => msg.type === "agent_status").at(-1)?.state,
        ).toBe("error"),
      )
    },
  )

  it.each([
    "tools startup tool_call",
    "tools startup notice",
    "warm start error",
    "setting refusal",
    "reopenSession error",
    "turn error",
    "active-turn notice",
    "reopened-session notice",
    "rejected link",
  ] as const)(
    "redacts credentials across %s log and console sinks",
    async (sink) => {
      // Given an agent reporting a benign synthetic credential in the sink
      const raw = "Proxy http://alice:placeholder@proxy.test:8080/ refused"
      const redacted = "Proxy http://[redacted]@proxy.test:8080/ refused"
      const badLink = "ftp://proxy.test/auth?key=placeholder123"
      const redactedLink = "ftp://proxy.test/auth?key=[redacted]"
      let opened = 0
      const app = acp
        .agent()
        .onRequest("initialize", () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { resume: {} } },
        }))
        .onRequest("session/new", async ({ client }) => {
          if (sink === "warm start error") throw new Error(raw)
          const sessionId = `s-${++opened}`
          if (sink === "tools startup tool_call") {
            await client.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "startup-1",
                title: "mcp__questdb_console__startup",
                status: "failed",
                content: [
                  { type: "content", content: { type: "text", text: raw } },
                ],
              },
            })
          } else if (sink === "tools startup notice") {
            await client.notify("session/update", {
              sessionId,
              update: {
                sessionUpdate: "notice",
                severity: "error",
                title: "MCP server questdb_console failed to start",
                description: raw,
              },
            })
          }
          return {
            sessionId,
            ...(sink === "setting refusal" && {
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select" as const,
                  currentValue: "fast",
                  options: [
                    { value: "fast", name: "Fast" },
                    { value: "deep", name: "Deep" },
                  ],
                },
              ],
            }),
          }
        })
        .onRequest("session/set_config_option", () => {
          if (sink === "setting refusal") throw new Error(raw)
          return { configOptions: [] }
        })
        .onRequest("session/resume", () => {
          if (sink === "reopenSession error") throw new Error(raw)
          return {}
        })
        .onRequest("session/prompt", async ({ client, params }) => {
          if (sink === "turn error") throw new Error(raw)
          if (
            sink === "active-turn notice" ||
            sink === "reopened-session notice"
          ) {
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "notice",
                severity: "warning",
                title: `Warning: ${raw}`,
                description: raw,
              },
            })
          } else if (sink === "rejected link") {
            await client.request("elicitation/create", {
              mode: "url",
              sessionId: params.sessionId,
              elicitationId: "bad-link",
              url: badLink,
              message: "Open link",
            })
          }
          return { stopReason: "end_turn" }
        })
      useAgent(app)
      const log = vi.fn<Log>()
      const { chat, outbox, store } = await startChat({ log })

      // When the path runs
      if (sink === "warm start error") {
        await waitFor(outbox, isError)
      } else if (sink === "setting refusal") {
        await waitFor(outbox, isReady)
        pick(chat, "deep", null)
        await vi.waitFor(() =>
          expect(log).toHaveBeenCalledWith(
            "WARN",
            expect.stringContaining("agent refused a setting:"),
          ),
        )
      } else if (
        sink === "reopenSession error" ||
        sink === "reopened-session notice"
      ) {
        await waitFor(outbox, isReady)
        await store.compareAndSet("c1", undefined, {
          sessionId: "saved-1",
          instructionsPending: false,
        })
        prompt(chat, "c1", "hello")
        await waitFor(outbox, turnEnd("c1"))
      } else if (
        sink === "tools startup tool_call" ||
        sink === "tools startup notice"
      ) {
        await waitFor(outbox, isError)
        prompt(chat, "c1", "hello")
        await waitFor(outbox, turnEnd("c1"))
      } else {
        await waitFor(outbox, isReady)
        prompt(chat, "c1", "hello")
        await waitFor(outbox, turnEnd("c1"))
      }

      // Then neither log nor console frames leak the credential
      const expected = sink === "rejected link" ? redactedLink : redacted
      const logged = JSON.stringify(log.mock.calls)
      const sent = JSON.stringify(outbox)
      expect(logged).toContain(expected)
      expect(logged).not.toContain("placeholder")
      expect(sent).not.toContain("placeholder")

      if (
        sink === "tools startup tool_call" ||
        sink === "tools startup notice"
      ) {
        expect(outbox.find(isError)?.error).toContain(redacted)
        expect(outbox.find(turnEnd("c1"))?.result).toMatchObject({
          outcome: "failed",
          error: expect.stringContaining(redacted) as unknown,
        })
        expect(noticesOf(outbox, "c1")).toEqual([])
      } else if (sink === "warm start error") {
        expect(outbox.find(isError)?.error).toContain(redacted)
      } else if (sink === "turn error") {
        expect(outbox.find(turnEnd("c1"))?.result).toEqual({
          outcome: "failed",
          error: redacted,
        })
      } else if (sink === "active-turn notice") {
        expect(noticesOf(outbox, "c1")).toEqual([
          {
            kind: "notice",
            severity: "warning",
            title: `Warning: ${redacted}`,
            description: redacted,
          },
        ])
      } else if (sink === "reopened-session notice") {
        expect(noticesOf(outbox, "c1")).toEqual([])
      } else if (sink === "rejected link") {
        expect(outbox.some(isQuestion)).toBe(false)
      }
    },
  )

  it("says once that an agent answered without asking for the QuestDB tools", async () => {
    // Given an agent that does not load them, and a command, which can run
    // without them
    const { chat, outbox } = await startChat({
      loadsTools: false,
      onDispatched: (chat, turnId) => {
        if (turnId === "away-hello") chat.onBrowserDetached()
      },
    })
    prompt(chat, "c1", "/compact")
    await waitFor(outbox, turnEnd("c1"))
    expect(noticesOf(outbox, "c1")).toEqual([])
    expect(chat.toolsState).toBe("unknown")

    // When its first answer ends while the console is away, and it answers
    // more messages for a new page, also after it was started again
    prompt(chat, "away", "hello")
    await vi.waitFor(() => expect(chat.toolsState).toBe("missing"))
    chat.onBrowserAttached(false)
    prompt(chat, "c2", "list `orders`")
    await waitFor(outbox, turnEnd("c2"))
    restartAgent(chat)
    expect(chat.toolsState).toBe("unknown")
    prompt(chat, "c3", "hello")
    await waitFor(outbox, turnEnd("c3"))

    // Then the first answer the console gets says it, after the whole reply,
    // and the agent stays usable
    const update = expect.objectContaining({
      kind: "notice",
      severity: "warning",
      title: "Fake Agent has not loaded the QuestDB tools",
    }) as unknown
    expect(replyText(outbox, "c2")).toBe("echo:list `orders`")
    expect(
      outbox
        .filter((msg) => "turnId" in msg && msg.conversationId === "c2")
        .slice(-2),
    ).toMatchObject([{ update }, { type: "agent_turn_end" }])
    expect(noticesOf(outbox, "c2")).toHaveLength(1)
    expect(noticesOf(outbox, "c3")).toEqual([])
    expect(outbox.some((msg) => msg.type === "agent_status" && msg.error)).toBe(
      false,
    )
    expect(chat.toolsState).toBe("missing")

    // When it asks for them after all
    chat.handleToolsListed()

    // Then the problem is over
    expect(chat.toolsState).not.toBe("missing")
  })

  it("keeps each conversation's QuestDB tools on its own route when the agent shares MCP servers between sessions", async () => {
    // Given an agent like OpenCode, and conversations c1 and c2 that each
    // registered their route, c2 last
    const mcp = await startRouteEcho()
    const shared = await startChat({
      launch: { env: { FAKE_AGENT_SHARED_MCP: "1" } },
      mcpUrl: mcp.url,
    })
    const isolated = await startChat({
      launch: {
        env: { FAKE_AGENT_SHARED_MCP: "1" },
        processPerConversation: true,
      },
      mcpUrl: mcp.url,
    })
    const launch = await resolveAgentLaunch(
      {
        kind: "custom",
        launch: customAgentLaunch(
          `"${process.execPath}" "${FAKE_AGENT}"`,
          "Custom",
        ),
      },
      { log: vi.fn(), notify: vi.fn() },
    )
    const custom = await startChat({
      launch: { ...launch, env: { FAKE_AGENT_SHARED_MCP: "1" } },
      mcpUrl: mcp.url,
    })
    for (const { chat, outbox } of [shared, isolated, custom]) {
      prompt(chat, "c1", "hello")
      await waitFor(outbox, turnEnd("c1"))
      prompt(chat, "c2", "hello")
      await waitFor(outbox, turnEnd("c2"))
    }

    // When c1 calls a QuestDB tool
    for (const { chat } of [shared, isolated, custom])
      prompt(chat, "c1", "tool")

    // Then only the agent with a process per conversation reaches c1's route
    const routeCalled = async ({ chat, outbox }: Harness) => {
      await waitFor(outbox, endOfTurn("c1-tool"))
      const route = replyText(outbox, "c1").split("tables:")[1] ?? ""
      return chat.routeOf(route)?.conversationId
    }
    expect(await routeCalled(isolated)).toBe("c1")
    expect(await routeCalled(custom)).toBe("c1")
    expect(await routeCalled(shared)).toBe("c2")
  })
})

describe("AgentChat commands", () => {
  it.each<{
    first: string
    text: string
    // The first message leaves out what the agent received in an old chat
    continues?: true
    session: "new" | "lost" | "unsaved" | "unused"
    restarts: boolean
    asks: boolean
  }>([
    {
      first: "a command",
      text: "/blocks",
      session: "new",
      restarts: false,
      asks: false,
    },
    {
      first: "a command, then a restart",
      text: "/blocks",
      session: "new",
      restarts: true,
      asks: false,
    },
    {
      first: "a message that failed",
      text: "auth",
      session: "new",
      restarts: false,
      asks: false,
    },
    {
      first: "a message that failed, then a restart",
      text: "auth",
      session: "new",
      restarts: true,
      asks: false,
    },
    {
      first: "a command in a saved session that got no message",
      text: "/blocks",
      session: "unused",
      restarts: false,
      asks: false,
    },
    {
      first: "a command in an old chat whose session cannot be reopened",
      text: "/blocks",
      continues: true,
      session: "lost",
      restarts: false,
      asks: true,
    },
    {
      first: "a command in an old chat whose session is no longer saved",
      text: "/blocks",
      continues: true,
      session: "unsaved",
      restarts: true,
      asks: true,
    },
  ])(
    "asks for the history only when the session did not get it: after $first",
    async ({ text, continues, session, restarts, asks }) => {
      // Given a session whose first message is a command or failed
      const send = (
        { chat }: Harness,
        turnId: string,
        text: string,
        continuesSession?: true,
      ) =>
        chat.handleBrowserMessage({
          v: MCP_BRIDGE_VERSION,
          type: "agent_prompt",
          conversationId: "c1",
          turnId,
          prompt: [{ type: "text", text }],
          ...(continuesSession && { continuesSession }),
        })
      let harness = await startChat({
        launch: {
          env: session === "lost" ? { FAKE_AGENT_REJECT_RESUME: "1" } : {},
        },
      })
      if (session === "lost" || session === "unused")
        await harness.store.compareAndSet("c1", undefined, {
          sessionId: "saved",
          instructionsPending: session === "unused",
        })
      send(harness, "first", text, continues)
      await waitFor(harness.outbox, turnEnd("c1"))
      expect(dispatchedTurns(harness.outbox)).toEqual(["first"])
      if (restarts) {
        await harness.chat.stop()
        harness = await startChat({ storePath: harness.storePath })
      }
      harness.outbox.length = 0

      // When the next message leaves out what the agent has received
      send(harness, "next", "blocks", true)
      const { result } = await waitFor(harness.outbox, turnEnd("c1"))

      // Then it is answered, with the instructions, unless history is missing
      if (asks) {
        expect(result).toMatchObject({ outcome: "failed", needsHistory: true })
        return
      }
      expect(result.outcome).toBe("completed")
      expect(replyText(harness.outbox, "c1")).toBe(
        "blocks:2:<questdb_console_instructions>",
      )
    },
  )

  it("delivers deferred instructions once across restarts after a command", async () => {
    // Given a session whose only prompt was a command
    const first = await startChat()
    prompt(first.chat, "c1", "/blocks")
    await waitFor(first.outbox, turnEnd("c1"))
    expect(replyText(first.outbox, "c1")).toBe("blocks:1:/blocks")
    await first.chat.stop()

    // When the next two ordinary messages each resume the same session
    const resume = async () => {
      const { chat, outbox } = await startChat({ storePath: first.storePath })
      prompt(chat, "c1", "blocks")
      await waitFor(outbox, turnEnd("c1"))
      await chat.stop()
      return replyText(outbox, "c1")
    }

    // Then only the first ordinary message includes the instructions
    expect(await resume()).toBe("blocks:2:<questdb_console_instructions>")
    expect(await resume()).toBe("blocks:1:blocks")
  })
})
