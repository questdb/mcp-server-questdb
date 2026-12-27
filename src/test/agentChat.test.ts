import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as acp from "@agentclientprotocol/sdk"
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { WebSocket } from "ws"
import type {
  AgentOutboundMessage,
  AgentQuestionMessage,
  AgentResume,
  AgentStatusMessage,
  AgentTurnEndMessage,
} from "../agentProtocol.js"
import { AcpAgentProcess } from "../agent/acpAgentProcess.js"
import {
  AgentChat,
  DETACHED_GRACE_MS,
  STOP_LIMIT_MS,
} from "../agent/agentChat.js"
import { redactUrlCredentials } from "../consoleOrigin.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import {
  customAgentLaunch,
  resolveAgentLaunch,
  type AgentLaunch,
} from "../agent/agentPresets.js"
import type { AnyMessage, Log } from "../types.js"
import { BridgeSession } from "../bridgeSession.js"
import { startQuestdbMcpHttpServer } from "../agent/questdbMcpHttpServer.js"
import {
  AgentProcesses,
  MAX_CONVERSATION_PROCESSES,
} from "../agent/agentProcesses.js"
import { AgentSessionStore } from "../agent/agentSessionStore.js"
import { autoApprovalOf, isQuestdbToolCall } from "../agent/agentPermissions.js"
import { parseInboundAgentMessage } from "../agent/inboundMessages.js"
import { confirmedModelName } from "../agent/agentConfig.js"
import { elicitationContentOf } from "../agent/agentQuestions.js"
import { createBrowserConn } from "../wsServer.js"

const FAKE_AGENT = fileURLToPath(
  new URL("./fixtures/fakeAgent.mjs", import.meta.url),
)

type Harness = {
  chat: AgentChat
  outbox: AgentOutboundMessage[]
  failedSends: AgentOutboundMessage[]
  store: AgentSessionStore
  storePath: string
}

const chats: AgentChat[] = []
const folders: string[] = []

afterEach(async () => {
  await Promise.all(chats.splice(0).map((chat) => chat.stop()))
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true })
})

type ChatOptions = {
  log?: Log
  storePath?: string
  launch?: Partial<AgentLaunch>
  mcpUrl?: string | ((route: string) => string)
  onMcpServerOffered?: (chat: AgentChat, route: string) => void
  // Whether the agent asks for the QuestDB tools when it opens a session.
  loadsTools?: boolean
  // Whether the console's socket takes a frame right now.
  writable?: (msg: AgentOutboundMessage) => boolean
  // Runs as the console learns that the agent has a message.
  onDispatched?: (chat: AgentChat, turnId: string) => void
  maxBufferedBytes?: number
  isPaired?: boolean
}

const startChat = async ({
  log = () => undefined,
  storePath,
  launch,
  mcpUrl = "http://127.0.0.1:1/mcp",
  onMcpServerOffered,
  loadsTools = true,
  writable = () => true,
  onDispatched,
  maxBufferedBytes,
  isPaired = true,
}: ChatOptions = {}): Promise<Harness> => {
  const folder = await mkdtemp(join(tmpdir(), "agent-chat-test-"))
  folders.push(folder)
  const path = storePath ?? join(folder, "sessions.json")
  const agent = {
    id: "fake",
    label: "Fake Agent",
    command: process.execPath,
    args: [FAKE_AGENT],
    env: {},
    ...launch,
  }
  const store = new AgentSessionStore(path, agent, "/tmp", log)
  const outbox: AgentOutboundMessage[] = []
  const failedSends: AgentOutboundMessage[] = []
  const chat = new AgentChat({
    info: { id: "fake", label: "Fake Agent", cwd: folder },
    launch: agent,
    questdbMcpServerFor: (route) => {
      chat.routeOf(route)!.toolsListed = loadsTools
      onMcpServerOffered?.(chat, route)
      return {
        type: "http",
        name: "questdb_console",
        url: typeof mcpUrl === "string" ? `${mcpUrl}/${route}` : mcpUrl(route),
        headers: [{ name: "Authorization", value: "Bearer test" }],
      }
    },
    store,
    send: (msg) => {
      if (!writable(msg)) {
        failedSends.push(msg)
        return false
      }
      outbox.push(msg)
      if ("seq" in msg && msg.seq) handled.set(chat, msg.seq)
      for (const turnId of dispatchedTurns([msg])) onDispatched?.(chat, turnId)
      return true
    },
    log,
    maxBufferedBytes,
  })
  chats.push(chat)
  if (isPaired) chat.onBrowserAttached(false)
  chat.start()
  return { chat, outbox, failedSends, store, storePath: path }
}

// The number of the last frame that each chat's console handled.
const handled = new WeakMap<AgentChat, number>()

// The same console is back, and says what it has.
const comeBack = (
  chat: AgentChat,
  { lastSeq = handled.get(chat) ?? 0, turns = [] }: Partial<AgentResume> = {},
) => chat.onBrowserAttached(true, { lastSeq, turns })

const createBridge = () => {
  const session = new BridgeSession({
    token: "test",
    getPort: () => 1,
    getDeadlineMs: () => 300_000,
  })
  const sent: AnyMessage[] = []
  const attach = (lastSessionId?: string) => {
    const conn = {
      send: (message: AnyMessage) => {
        sent.push(message)
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    }
    session.attachBrowser(conn, lastSessionId)
    return () => session.handleSocketClose(conn)
  }
  const hello = (agentResume?: AgentResume) => {
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "test",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [],
      permissions: { grantSchemaAccess: true, read: true, write: false },
      agentResume,
    })
    const pairing = session.getPairingSnapshot()
    if (!pairing.paired) throw new Error("expected paired")
    return pairing.sessionId
  }
  return { session, sent, attach, hello }
}

// Runs the chat against an agent in this process, in place of one on stdio.
const useAgent = (app: acp.AgentApp) => {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { connect } = acp.ClientApp.prototype
  const spy = vi
    .spyOn(acp.ClientApp.prototype, "connect")
    .mockImplementation(function (this: acp.ClientApp) {
      return connect.call(this, app)
    })
  onTestFinished(() => spy.mockRestore())
}

const agentThat = (
  answer: (request: {
    client: acp.AgentContext
    params: acp.PromptRequest
  }) => acp.PromptResponse | Promise<acp.PromptResponse>,
) =>
  acp
    .agent()
    .onRequest("initialize", () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
    }))
    .onRequest("session/new", () => ({ sessionId: "s" }))
    .onRequest("session/prompt", answer)

const say = (sessionId: string, text: string): acp.SessionNotification => ({
  sessionId,
  update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  },
})

const newFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "agent-chat-test-"))
  folders.push(folder)
  return folder
}

const pick = (
  chat: AgentChat,
  model: string | null,
  effort: string | null = null,
) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_settings",
    model,
    effort,
  })

const stopTurn = (chat: AgentChat, conversationId: string, turnId?: string) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_cancel",
    conversationId,
    turnId,
  })

const restartAgent = (chat: AgentChat) =>
  chat.handleBrowserMessage({ v: MCP_BRIDGE_VERSION, type: "agent_restart" })

const answerQuestion = (
  chat: AgentChat,
  requestId: string,
  answers: Record<string, string | string[]> | null,
) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_question_answer",
    requestId,
    answers,
  })

const prompt = (chat: AgentChat, conversationId: string, text: string) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_prompt",
    conversationId,
    turnId: `${conversationId}-${text}`,
    prompt: [{ type: "text", text }],
  })

const waitFor = <T extends AgentOutboundMessage>(
  outbox: AgentOutboundMessage[],
  predicate: (msg: AgentOutboundMessage) => msg is T,
): Promise<T> =>
  vi.waitFor(
    () => {
      const found = outbox.find(predicate)
      if (!found) throw new Error("not yet")
      return found
    },
    { timeout: 10_000, interval: 20 },
  )

const turnEnd =
  (conversationId: string) =>
  (msg: AgentOutboundMessage): msg is AgentTurnEndMessage =>
    msg.type === "agent_turn_end" && msg.conversationId === conversationId

const noticesOf = (outbox: AgentOutboundMessage[], conversationId: string) =>
  outbox.flatMap((msg) =>
    msg.type === "agent_update" &&
    msg.conversationId === conversationId &&
    msg.update.kind === "notice"
      ? [msg.update]
      : [],
  )

const dispatchedTurns = (outbox: AgentOutboundMessage[]) =>
  outbox.flatMap((msg) =>
    msg.type === "agent_update" && msg.update.kind === "dispatched"
      ? [msg.turnId]
      : [],
  )

const isReady = (msg: AgentOutboundMessage): msg is AgentStatusMessage =>
  msg.type === "agent_status" && msg.state === "ready"

const isError = (msg: AgentOutboundMessage): msg is AgentStatusMessage =>
  msg.type === "agent_status" && msg.state === "error"

const isQuestion = (msg: AgentOutboundMessage): msg is AgentQuestionMessage =>
  msg.type === "agent_question"

const endOfTurn =
  (turnId: string) =>
  (msg: AgentOutboundMessage): msg is AgentTurnEndMessage =>
    msg.type === "agent_turn_end" && msg.turnId === turnId

const configOf = (outbox: AgentOutboundMessage[], conversationId: string) =>
  outbox.filter(isReady).at(-1)?.conversationConfigs?.[conversationId]

const replyText = (outbox: AgentOutboundMessage[], conversationId: string) =>
  outbox
    .flatMap((msg) =>
      msg.type === "agent_update" &&
      msg.conversationId === conversationId &&
      msg.update.kind === "message_chunk"
        ? [msg.update.text]
        : [],
    )
    .join("")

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

  it("reports the model and effort of each conversation's own session", async () => {
    // Given an earlier conversation with its own model and effort
    const { chat, outbox } = await startChat()
    prompt(chat, "earlier", "hello")
    await waitFor(outbox, turnEnd("earlier"))

    // When the agent updates both sessions during the current reply
    prompt(chat, "current", "refresh options")
    const end = await waitFor(outbox, turnEnd("current"))

    // Then each conversation has its own choices and current selection
    expect(end.result).toMatchObject({
      outcome: "completed",
      modelName: "Deep",
    })
    const config = configOf(outbox, "current")
    expect(config?.model?.current).toBe("deep")
    expect(config?.model?.choices.map(({ value }) => value)).toEqual([
      "fast",
      "deep",
      "pro",
    ])
    expect(config?.effort?.current).toBe("low")
    expect(config?.effort?.choices.map(({ value }) => value)).toEqual([
      "low",
      "high",
      "max",
    ])

    const earlier = configOf(outbox, "earlier")
    expect(earlier?.model?.current).toBe("fast")
    expect(earlier?.model?.choices).toEqual(config?.model?.choices)

    // And a new conversation starts with what the agent gives a new session
    const status = outbox.filter(isReady).at(-1)
    expect(status?.config?.model?.current).toBe("fast")
    expect(status?.config?.effort?.current).toBe("high")

    // When ten more conversations are used, then only theirs are reported
    const next = Array.from({ length: 10 }, (_, index) => `next-${index}`)
    for (const id of next) {
      prompt(chat, id, "hello")
      await waitFor(outbox, turnEnd(id))
    }
    expect(
      Object.keys(
        outbox.filter(isReady).at(-1)?.conversationConfigs ?? {},
      ).sort(),
    ).toEqual(next)
  })

  it.each([
    [["Recommended", "Models"], "Auto (Recommended)", "Auto (Models)"],
    [["Models", " models "], "Auto (auto)", "Auto (agent-auto)"],
    [[null, null], "Auto (auto)", "Auto (agent-auto)"],
  ] as const)(
    "tells replies from two Auto models with groups %j apart",
    (groups, first, second) => {
      // Given
      const choices = ["auto", "agent-auto"].map((value, i) => ({
        value,
        name: "Auto",
        description: null,
        group: groups[i],
      }))

      // When
      const nameOf = (current: string) =>
        confirmedModelName({ id: "model", current, choices })

      // Then
      expect([nameOf("auto"), nameOf("agent-auto")]).toEqual([first, second])
    },
  )

  it("approves the agent's own tools one call at a time, without asking the console", async () => {
    // Given
    const log = vi.fn<Log>()
    const { chat, outbox } = await startChat({ log })

    // When
    prompt(chat, "c1", "please approve")

    // Then
    await waitFor(outbox, turnEnd("c1"))
    expect(outbox.some((msg) => msg.type === "agent_question")).toBe(false)
    expect(replyText(outbox, "c1")).toBe("permission:once")
    // The title is the whole command, so only the DEBUG log has it
    expect(log).toHaveBeenCalledWith("INFO", "auto-approved: execute")
    expect(
      log.mock.calls.filter((call) => call.join(" ").includes("rm -rf")),
    ).toEqual([["DEBUG", "  title: rm -rf build"]])
  })

  it("approves a local tool while its turn runs, and cancels a request arriving after the turn ended", async () => {
    // Given an agent whose session keeps working in the background
    let requestPermission!: () => Promise<acp.RequestPermissionResponse>
    useAgent(
      agentThat(async ({ client, params }) => {
        requestPermission = () =>
          client.request("session/request_permission", {
            sessionId: params.sessionId,
            toolCall: { toolCallId: "t", title: "echo hi", kind: "execute" },
            options: [
              { optionId: "once", name: "Allow once", kind: "allow_once" },
            ],
          })
        const { outcome } = await requestPermission()
        expect(outcome).toEqual({ outcome: "selected", optionId: "once" })
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "work")
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result).toMatchObject({ outcome: "completed" })

    // When the same live session asks again with no turn running
    const { outcome } = await requestPermission()

    // Then nothing runs without a turn to show it and stop it
    expect(outcome).toEqual({ outcome: "cancelled" })
  })

  it("asks the user to open the page the agent links to, and tells the agent they did", async () => {
    // Given
    const { chat, outbox } = await startChat()

    // When
    prompt(chat, "c1", "link")
    const request = await waitFor(outbox, isQuestion)
    answerQuestion(chat, request.requestId, {})

    // Then
    await waitFor(outbox, turnEnd("c1"))
    expect(request).toMatchObject({
      conversationId: "c1",
      message: "Sign in to Example Analytics so I can read your dashboards.",
      url: "https://auth.example.com/authorize?client=questdb",
      fields: [],
    })
    expect(replyText(outbox, "c1")).toBe("link:accept")
  })

  it.each([
    [
      "https://alice:secret@example.com/authorize",
      "https://[redacted]@example.com/authorize",
    ],
    ["https://example.com\\authorize", "https://example.com\\authorize"],
    ["javascript:alert(1)", "javascript:alert(1)"],
  ])(
    "declines a link request for %s without forwarding it to the console",
    async (url, loggedUrl) => {
      // Given an agent that asks to open a link that is not a web page
      const results: acp.CreateElicitationResponse[] = []
      useAgent(
        agentThat(async ({ client, params }) => {
          results.push(
            await client.request("elicitation/create", {
              mode: "url",
              sessionId: params.sessionId,
              elicitationId: "bad-link",
              url,
              message: "Open link",
            }),
          )
          return { stopReason: "end_turn" }
        }),
      )
      const log = vi.fn<Log>()
      const { chat, outbox } = await startChat({ log })

      // When the prompt runs
      prompt(chat, "c1", "bad-link")
      await waitFor(outbox, turnEnd("c1"))

      // Then the bridge declines it, shows no card and logs no credentials
      expect(results).toEqual([{ action: "decline" }])
      expect(outbox.some((msg) => msg.type === "agent_question")).toBe(false)
      const logged = log.mock.calls.filter(([level]) => level !== "DEBUG")
      expect(logged).toContainEqual([
        "WARN",
        `agent asked to open a link that is not a web page: ${loggedUrl}`,
      ])
      expect(JSON.stringify(logged)).not.toContain("alice")
    },
  )

  it.each([
    ["https://a:secret@b.example/x", "https://[redacted]@b.example/x"],
    ["a:secret@b.example/x", "[redacted URL]"],
    ["https://a:s@ec/ret@b.example/x", "[redacted URL]"],
    ["a@b.example/x", "[redacted malformed URL]"],
    ["https://a:secret@b.example:badport/x", "[redacted malformed URL]"],
    ["https://a:sec/ret@b.example/x", "[redacted malformed URL]"],
    ["not a valid url", "not a valid url"],
  ])("fails closed in redactUrlCredentials for %s", (url, expected) => {
    expect(redactUrlCredentials(url)).toBe(expected)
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

  it("shows the agent's question in the console and gives the agent the answers in the types it asked for", async () => {
    // Given
    const { chat, outbox } = await startChat()

    // When
    prompt(chat, "c1", "question")
    const question = await waitFor(outbox, isQuestion)
    answerQuestion(chat, question.requestId, {
      database: "questdb",
      features: ["sql", "ilp"],
      sure: "true",
      replicas: "3",
    })

    // Then
    await waitFor(outbox, turnEnd("c1"))
    expect(question).toMatchObject({
      conversationId: "c1",
      message: "Which database should we use?",
    })
    expect(question.fields).toEqual([
      {
        id: "database",
        kind: "choice",
        title: "Database",
        prompt: null,
        options: [
          { value: "questdb", label: "QuestDB", description: "Time series" },
          { value: "postgres", label: "Postgres", description: null },
        ],
        multiple: false,
        required: true,
        otherFieldId: null,
      },
      {
        id: "database_custom",
        kind: "text",
        title: "Other",
        prompt: null,
        required: false,
      },
      {
        id: "features",
        kind: "choice",
        title: "Features",
        prompt: null,
        options: [
          { value: "sql", label: "SQL", description: null },
          { value: "ilp", label: "ILP", description: null },
        ],
        multiple: true,
        required: false,
        otherFieldId: null,
      },
      {
        id: "sure",
        kind: "choice",
        title: "Are you sure?",
        prompt: null,
        options: [
          { value: "true", label: "Yes", description: null },
          { value: "false", label: "No", description: null },
        ],
        multiple: false,
        required: false,
        otherFieldId: null,
      },
      {
        id: "replicas",
        kind: "text",
        numericType: "integer",
        title: "Replicas",
        prompt: null,
        required: false,
      },
    ])
    expect(JSON.parse(replyText(outbox, "c1").replace("answer:", ""))).toEqual({
      action: "accept",
      content: {
        database: "questdb",
        features: ["sql", "ilp"],
        sure: true,
        replicas: 3,
      },
    })
  })

  it("keeps the spaces in a text answer, but not in a blank, a yes or a number", () => {
    // Given a choice whose options differ only by a space, and other fields
    const separators = [",", ", "]
    const schema = {
      type: "object" as const,
      properties: {
        separator: { type: "string" as const, enum: separators },
        alternatives: {
          type: "array" as const,
          items: { type: "string" as const, enum: separators },
        },
        prefix: { type: "string" as const },
        suffix: { type: "string" as const },
        quote: { type: "boolean" as const },
        scale: { type: "number" as const },
      },
    }

    // When
    const content = elicitationContentOf(schema, {
      separator: ", ",
      alternatives: [", ", ","],
      prefix: "  Item:\n  Details: ",
      suffix: " \t",
      quote: " false ",
      scale: " 1.5 ",
    })

    // Then
    expect(content).toEqual({
      separator: ", ",
      alternatives: [", ", ","],
      prefix: "  Item:\n  Details: ",
      quote: false,
      scale: 1.5,
    })
  })

  it("keeps the question open instead of sending a missing or rounded answer", async () => {
    // Given a required choice and an optional integer
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "question")
    const { requestId } = await waitFor(outbox, isQuestion)
    const answer = (answers: Record<string, string>) =>
      chat.handleBrowserMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_answer",
        requestId,
        answers,
      })

    // When the console sends incomplete or invalid answers, then corrects them
    answer({ replicas: "3" })
    answer({ database_custom: "SQLite" })
    for (const replicas of ["three", "1.5", "9007199254740993"]) {
      answer({ database: "questdb", replicas })
    }
    answer({ database: "questdb", replicas: "9007199254740991" })

    // Then each invalid submission reopens the same question and only the last reaches the agent
    await waitFor(outbox, turnEnd("c1"))
    expect(
      outbox.filter(
        (msg) => msg.type === "agent_question" && msg.requestId === requestId,
      ),
    ).toHaveLength(6)
    expect(JSON.parse(replyText(outbox, "c1").replace("answer:", ""))).toEqual({
      action: "accept",
      content: { database: "questdb", replicas: Number.MAX_SAFE_INTEGER },
    })
  })

  it("tells the agent the user skipped its question, and closes a question when the turn is stopped", async () => {
    // Given
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "question")
    const skipped = await waitFor(outbox, isQuestion)

    // When
    answerQuestion(chat, skipped.requestId, null)
    await waitFor(outbox, turnEnd("c1"))
    prompt(chat, "c2", "question")
    const stopped = await waitFor(
      outbox,
      (msg): msg is AgentQuestionMessage =>
        msg.type === "agent_question" && msg.conversationId === "c2",
    )
    stopTurn(chat, "c2")

    // Then
    expect(replyText(outbox, "c1")).toBe('answer:{"action":"decline"}')
    await waitFor(outbox, turnEnd("c2"))
    expect(
      outbox.some(
        (msg) =>
          msg.type === "agent_question_closed" &&
          msg.requestId === stopped.requestId,
      ),
    ).toBe(true)
  })

  it.each([
    ["question", 'answer:{"action":"cancel"}'],
    ["link", "link:cancel"],
    ["please approve", "permission:cancelled"],
  ])(
    "cancels a %s request arriving after Stop without waiting for an answer",
    async (request, reply) => {
      // Given a Stop queued immediately after the prompt goes to the agent
      let stop = true
      const { chat, outbox } = await startChat({
        log: (_, message) => {
          if (message !== "sending prompt to agent" || !stop) return
          stop = false
          queueMicrotask(() => stopTurn(chat, "c1"))
        },
      })

      // When the agent asks anyway
      prompt(chat, "c1", request)
      const first = await waitFor(
        outbox,
        (msg): msg is AgentQuestionMessage | AgentTurnEndMessage =>
          msg.type === "agent_question" || msg.type === "agent_turn_end",
      )

      // Then no question blocks the turn and the next message gets an answer
      expect(first.type).toBe("agent_turn_end")
      expect(replyText(outbox, "c1")).toBe(reply)
      prompt(chat, "c1", "hello")
      await waitFor(outbox, endOfTurn("c1-hello"))
      expect(replyText(outbox, "c1")).toBe(`${reply}echo:hello`)
    },
  )

  it("tells an agent that keeps working while it asks that the user skipped, as an answer", async () => {
    // Given a question asked the way Codex asks while it keeps working
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "asyncask")
    const question = await waitFor(outbox, isQuestion)

    // When the user skips it
    answerQuestion(chat, question.requestId, null)
    await waitFor(outbox, turnEnd("c1"))

    // Then the agent gets the skip as an answer, which it passes on, rather
    // than a decline, which it drops
    expect(JSON.parse(replyText(outbox, "c1").replace("answer:", ""))).toEqual({
      action: "accept",
      content: {
        question_0: "None of the above",
        question_0_note: "The user skipped this question without answering.",
      },
    })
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

      // And the next message is answered in the session that was opened
      outbox.length = 0
      prompt(chat, "c1", "next")
      await waitFor(outbox, turnEnd("c1"))
      expect(replyText(outbox, "c1")).toBe("echo:next")
      expect((await store.get("c1"))?.sessionId).toBe(saved.sessionId)
    },
  )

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

  it("keeps Gemini's interrupted stream separate from the retried response", async () => {
    const { chat, outbox } = await startChat({
      launch: { id: "gemini" },
      onMcpServerOffered: (chat, route) => {
        chat.routeOf(route)!.toolsListed = true
      },
    })
    prompt(chat, "c1", "retry")
    await waitFor(outbox, turnEnd("c1"))
    expect(
      outbox.flatMap((msg) =>
        msg.type === "agent_update" ? [msg.update] : [],
      ),
    ).toEqual([
      { kind: "dispatched" },
      { kind: "message_chunk", text: "Partial", messageId: null },
      {
        kind: "notice",
        severity: "warning",
        title: "Gemini CLI is retrying the response",
        description: "The previous response was interrupted.",
      },
      { kind: "message_chunk", text: "New", messageId: "gemini-retry-1" },
      { kind: "message_chunk", text: " response", messageId: "gemini-retry-1" },
    ])
  })

  it("shows a message the agent sends twice in a row once", async () => {
    // Given
    const { chat, outbox } = await startChat()

    // When
    prompt(chat, "c1", "/review")
    await waitFor(outbox, turnEnd("c1"))

    // Then the repeat is dropped, but what follows it and short messages
    // that happen to match are kept
    expect(replyText(outbox, "c1")).toBe(
      "Review comment:\n\n- [P1] Close the string literal in trades.sql:3" +
        "\n\nNo other issues.DoneDone",
    )
  })

  const usage: acp.SessionUpdate = {
    sessionUpdate: "usage_update",
    used: 100,
    size: 1_000,
  }
  const notice: acp.SessionUpdate = {
    sessionUpdate: "notice",
    severity: "info",
    title: "Still working",
  }
  const plan: acp.SessionUpdate = {
    sessionUpdate: "plan",
    entries: [
      { content: "Render chart", priority: "medium", status: "in_progress" },
    ],
  }
  const toolCall: acp.SessionUpdate = {
    sessionUpdate: "tool_call",
    toolCallId: "build",
    title: "make build",
  }
  const toolCallUpdate: acp.SessionUpdate = {
    sessionUpdate: "tool_call_update",
    toolCallId: "build",
  }
  const thought: acp.SessionUpdate = {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Next, the chart." },
  }
  const fenced = "```md\n![example](PATH)\n"
  const afterFence = "```\n![real](PATH)"
  const afterFenceShown = "```\n![real](DATA)"
  it.each<
    [
      name: string,
      messageId: string | undefined,
      pieces: (string | acp.SessionUpdate)[],
      shown: string[],
    ]
  >([
    [
      "remembers an open code block across updates that are no new step",
      undefined,
      [fenced, usage, notice, plan, toolCallUpdate, afterFence],
      [fenced, "usage", "notice", "plan", "tool_call_update", afterFenceShown],
    ],
    [
      "waits for the rest of an image across an update of a tool call",
      undefined,
      ["See ![real](", toolCallUpdate, "PATH)"],
      ["See ", "tool_call_update", "![real](DATA)"],
    ],
    [
      "remembers an open code block when a message goes on after a tool call",
      "m1",
      [fenced, toolCall, afterFence],
      [fenced, "tool_call", afterFenceShown],
    ],
    [
      "sees a code block that starts when a message goes on after a tool call",
      "m1",
      ["See:", toolCall, "```md\n\n![example](PATH)\n```\n"],
      ["See:", "tool_call", "```md\n\n![example](PATH)\n```\n"],
    ],
    [
      "starts a new message after a tool call without message IDs",
      undefined,
      [fenced, toolCall, "![real](PATH)"],
      [fenced, "tool_call", "![real](DATA)"],
    ],
  ])("%s", async (_name, messageId, pieces, shown) => {
    // Given an image on disk and an agent whose reply has other updates in it
    const folder = newFolder()
    const imagePath = join(folder, "chart.png")
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ])
    writeFileSync(imagePath, pngBytes)
    useAgent(
      agentThat(async ({ client, params }) => {
        for (const piece of pieces) {
          await client.notify("session/update", {
            sessionId: params.sessionId,
            update:
              typeof piece === "string"
                ? {
                    sessionUpdate: "agent_message_chunk",
                    messageId,
                    content: {
                      type: "text",
                      text: piece.replace("PATH", imagePath),
                    },
                  }
                : piece,
          })
        }
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()

    // When the turn runs
    prompt(chat, "c1", "fence")
    await waitFor(outbox, turnEnd("c1"))

    // Then only the image outside a code block is written in, and the text and
    // the other updates keep their order
    const data = `data:image/png;base64,${pngBytes.toString("base64")}`
    const received: string[] = []
    let afterText = false
    for (const msg of outbox) {
      if (msg.type !== "agent_update" || msg.update.kind === "dispatched")
        continue
      const { update } = msg
      const isText = update.kind === "message_chunk"
      if (isText && afterText) received[received.length - 1] += update.text
      else received.push(isText ? update.text : update.kind)
      afterText = isText
    }
    expect(received).toEqual(
      shown.map((part) =>
        part.replace("PATH", imagePath).replace("DATA", data),
      ),
    )
  })

  it("flushes a held markdown tail under the previous messageId before dropping a duplicate message", async () => {
    // Given an agent whose first message ends with an unfinished image followed by a duplicate message
    const finding = "Review findings: ![chart](trades"
    useAgent(
      agentThat(async ({ client, params }) => {
        const send = (messageId: string, text: string) =>
          client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId,
              content: { type: "text", text },
            },
          })
        await send("msg-1", finding)
        await send("msg-2", finding)
        await send("msg-2", "\n\nNo other issues.")
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()

    // When the turn completes
    prompt(chat, "c1", "/review")
    await waitFor(outbox, turnEnd("c1"))

    // Then the unfinished image flushes under msg-1, not msg-2
    const chunks = outbox.flatMap((msg) =>
      msg.type === "agent_update" && msg.update.kind === "message_chunk"
        ? [{ messageId: msg.update.messageId, text: msg.update.text }]
        : [],
    )
    expect(chunks).toEqual([
      { messageId: "msg-1", text: "Review findings: " },
      { messageId: "msg-1", text: "![chart](trades" },
      { messageId: "msg-2", text: "\n\nNo other issues." },
    ])
  })

  const stillRunning = "The build is still running. I will check it again."
  const reportBuild = (messageId: string): acp.SessionUpdate => ({
    sessionUpdate: "agent_message_chunk",
    messageId,
    content: { type: "text", text: stillRunning },
  })
  it.each<[name: string, between: acp.SessionUpdate[], shown: number]>([
    ["nothing", [], 1],
    ["the context level", [usage], 1],
    ["an update of an earlier step", [toolCallUpdate], 1],
    ["a tool call", [toolCall], 3],
    ["a thought", [thought], 3],
    ["a notice", [notice], 3],
    ["a plan", [plan], 3],
  ])(
    "shows equal messages with %s between them as the page tells them apart",
    async (_name, between, shown) => {
      // Given an agent that sends the same message three times
      useAgent(
        agentThat(async ({ client, params }) => {
          for (const update of [
            reportBuild("m1"),
            ...between,
            reportBuild("m2"),
            ...between,
            reportBuild("m3"),
          ])
            await client.notify("session/update", {
              sessionId: params.sessionId,
              update,
            })
          return { stopReason: "end_turn" }
        }),
      )
      const { chat, outbox } = await startChat()

      // When the turn runs
      prompt(chat, "c1", "watch the build")
      await waitFor(outbox, turnEnd("c1"))

      // Then only direct repeats are dropped
      expect(replyText(outbox, "c1")).toBe(stillRunning.repeat(shown))
    },
  )

  it("shows a message again that the agent repeats after the user answered a question", async () => {
    // Given an agent that asks a question between two equal messages
    useAgent(
      agentThat(async ({ client, params }) => {
        const { sessionId } = params
        await client.notify("session/update", {
          sessionId,
          update: reportBuild("m1"),
        })
        await client.request("elicitation/create", {
          mode: "form",
          sessionId,
          message: "Go on?",
          requestedSchema: {
            type: "object",
            properties: { reason: { type: "string", title: "Why" } },
          },
        })
        await client.notify("session/update", {
          sessionId,
          update: reportBuild("m2"),
        })
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()

    // When the user answers it
    prompt(chat, "c1", "watch the build")
    const { requestId } = await waitFor(outbox, isQuestion)
    answerQuestion(chat, requestId, { reason: "Sure" })
    await waitFor(outbox, turnEnd("c1"))

    // Then both messages show
    expect(replyText(outbox, "c1")).toBe(stillRunning.repeat(2))
  })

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

  it("answers a message with the model it was sent with when another tab changes the model before its session is ready", async () => {
    // Given a message sent with Auto
    const { chat, outbox } = await startChat({
      launch: { env: { FAKE_AGENT_SESSION_MODELS: "1" } },
    })
    const choose = (model: string) => pick(chat, model)
    choose("auto")
    prompt(chat, "c1", "model")

    // When another tab picks Pro while the session is still opening
    choose("pro")
    await waitFor(outbox, turnEnd("c1"))
    const sentReply = replyText(outbox, "c1")
    outbox.length = 0
    prompt(chat, "c1", "model again")
    await waitFor(outbox, turnEnd("c1"))

    // Then the sent message keeps Auto, and the next one uses Pro
    expect(sentReply).toBe("model:auto")
    expect(replyText(outbox, "c1")).toBe("model:pro")
  })

  it("applies settings to the open session while it is idle, and reports what the agent uses", async () => {
    // Given an agent whose effort levels depend on the model, which switches
    // to Deep slowly and refuses Locked
    const levels: Record<string, string[]> = {
      deep: ["low", "high"],
      lite: ["low"],
      locked: ["low"],
    }
    const used = { model: "deep", effort: "high" }
    const options = (
      id: string,
      currentValue: string,
      values: string[],
    ): acp.SessionConfigOption => ({
      id,
      name: id,
      type: "select",
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    })
    const configOptions = () => [
      options("model", used.model, Object.keys(levels)),
      options("effort", used.effort, levels[used.model]),
    ]
    const requested: string[] = []
    const prompted: (typeof used)[] = []
    let finishTurn = () => {}
    const app = acp
      .agent()
      .onRequest("initialize", () => {
        requested.push("initialize")
        return { protocolVersion: acp.PROTOCOL_VERSION }
      })
      .onRequest("session/new", () => {
        requested.push("session/new")
        return { sessionId: "s", configOptions: configOptions() }
      })
      .onRequest("session/set_config_option", async ({ params }) => {
        const value = String(params.value)
        requested.push(value)
        if (value === "locked") throw new Error("Not in your plan")
        if (value === "deep") await new Promise((r) => setTimeout(r, 50))
        if (params.configId === "model") {
          used.model = value
          if (!levels[value].includes(used.effort))
            used.effort = levels[value][0]
        } else used.effort = value
        return { configOptions: configOptions() }
      })
      .onRequest("session/prompt", async ({ params }) => {
        prompted.push({ ...used })
        const last = params.prompt.at(-1)
        if (last?.type === "text" && last.text === "hold")
          await new Promise<void>((resolve) => (finishTurn = resolve))
        return { stopReason: "end_turn" }
      })
    useAgent(app)
    const { chat, outbox } = await startChat()
    await waitFor(outbox, isReady)
    const choose = (model: string, effort: string | null) => {
      outbox.length = 0
      chat.handleBrowserMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_settings",
        model,
        effort,
      })
    }
    const reported = async () => {
      const { config } = await waitFor(outbox, isReady)
      return {
        model: config?.model?.current,
        effort: config?.effort?.current,
        levels: config?.effort?.choices.map(({ value }) => value),
      }
    }
    const onLite = { model: "lite", effort: "low", levels: ["low"] }

    // When the user picks a model without the chosen level, then one the
    // agent refuses, the console learns what the session uses each time
    choose("lite", "high")
    expect(await reported()).toEqual(onLite)
    choose("locked", null)
    expect(await reported()).toEqual(onLite)

    // When two changes and a message follow each other at once, the message
    // uses the last change
    choose("deep", null)
    choose("lite", null)
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    expect(prompted).toEqual([{ model: "lite", effort: "low" }])

    // When the settings change during a turn, the session takes them as soon
    // as the turn ends, and the console learns what it uses
    outbox.length = 0
    prompt(chat, "c1", "hold")
    await vi.waitFor(() => expect(prompted).toHaveLength(2))
    choose("deep", "high")
    finishTurn()
    await waitFor(outbox, turnEnd("c1"))
    expect(requested).toEqual([
      "initialize",
      "session/new",
      "lite",
      "locked",
      "deep",
      "lite",
      "deep",
    ])
    await vi.waitFor(() =>
      expect(configOf(outbox, "c1")).toMatchObject({
        model: { current: "deep" },
        effort: { current: "high" },
      }),
    )
    outbox.length = 0
    prompt(chat, "c1", "again")
    await waitFor(outbox, turnEnd("c1"))
    expect(prompted.at(-1)).toEqual({ model: "deep", effort: "high" })
  })

  // An agent whose effort levels depend on the model: Deep, its default, has
  // two, Lite one and Pro three. Its sessions have a model each, or all share
  // one. They
  // start on High, and a switch lowers them to Low.
  const installAgentWithLevels = ({
    sharesModel = false,
    startup = Promise.resolve(),
    beforeSwitch = () => Promise.resolve(),
    reportsReopened = "in its answer",
  }: {
    sharesModel?: boolean
    startup?: Promise<void>
    beforeSwitch?: (model: string) => Promise<void>
    reportsReopened?: "in its answer" | "in an update" | "not at all"
  } = {}) => {
    const levels: Record<string, string[]> = {
      deep: ["low", "high"],
      lite: ["low"],
      pro: ["low", "high", "max"],
    }
    const own = { defaultModel: "deep", failsToStart: false }
    const models: string[] = []
    const modelOf = (sessionId: string) =>
      sharesModel ? 0 : Number(sessionId.slice(2))
    const select = (id: string, currentValue: string, values: string[]) => ({
      id,
      name: id,
      type: "select" as const,
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    })
    const configOptions = (
      model: string,
      effort = "high",
    ): acp.SessionConfigOption[] => [
      select("model", model, Object.keys(levels)),
      select("effort", effort, levels[model]),
    ]
    let opened = 0
    const answeredOn: string[] = []
    const metas: unknown[] = []
    const app = acp
      .agent()
      .onRequest("initialize", async () => {
        await startup
        if (own.failsToStart) throw new Error("Invalid configuration")
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities:
            reportsReopened === "in an update"
              ? { loadSession: true }
              : { sessionCapabilities: { resume: {} } },
        }
      })
      .onRequest("session/new", ({ params }) => {
        metas.push(params._meta)
        const sessionId = `s-${opened++}`
        const model = (models[modelOf(sessionId)] ??= own.defaultModel)
        return { sessionId, configOptions: configOptions(model) }
      })
      .onRequest("session/resume", ({ params }) => {
        metas.push(params._meta)
        return reportsReopened === "in its answer"
          ? { configOptions: configOptions(models[modelOf(params.sessionId)]) }
          : {}
      })
      .onRequest("session/load", async ({ client, params }) => {
        metas.push(params._meta)
        const { sessionId } = params
        await client.notify("session/update", say(sessionId, "old reply"))
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: configOptions(models[modelOf(sessionId)]),
          },
        })
        return {}
      })
      .onRequest("session/set_config_option", async ({ params }) => {
        const session = modelOf(params.sessionId)
        const value = String(params.value)
        if (params.configId === "effort")
          return { configOptions: configOptions(models[session], value) }
        await beforeSwitch(value)
        models[session] = value
        return { configOptions: configOptions(value, "low") }
      })
      .onRequest("session/prompt", ({ params }) => {
        answeredOn.push(models[modelOf(params.sessionId)])
        return { stopReason: "end_turn" }
      })
    useAgent(app)
    return { answeredOn, metas, models, own }
  }

  it.each(["in an update", "not at all"] as const)(
    "gives a reopened session the chosen settings when the agent reports its own %s",
    async (reportsReopened) => {
      // Given a saved conversation on Deep and High, and other settings picked
      const { answeredOn, metas, models } = installAgentWithLevels({
        reportsReopened,
      })
      const { chat, outbox, store } = await startChat()
      await waitFor(outbox, isReady)
      models[9] = "deep"
      await store.compareAndSet("c1", undefined, {
        sessionId: "s-9",
        instructionsPending: false,
      })
      pick(chat, "pro", "max")
      await vi.waitFor(() =>
        expect(outbox.filter(isReady).at(-1)?.config?.effort?.current).toBe(
          "max",
        ),
      )

      // When the conversation goes on
      prompt(chat, "c1", "hello")
      const end = await waitFor(outbox, turnEnd("c1"))

      // Then it is answered with them, without the history the agent replays
      expect(answeredOn).toEqual(["pro"])
      expect(end.result).toMatchObject({ modelName: "pro" })
      expect(replyText(outbox, "c1")).toBe("")
      const config = configOf(outbox, "c1")
      expect(config?.model?.choices).toHaveLength(3)
      expect(config?.effort).toMatchObject({ current: "max" })

      // And Claude Code was told each time that it need not ask for our tools
      const options = { allowedTools: ["mcp__questdb_console"] }
      expect(metas).toEqual(Array(2).fill({ claudeCode: { options } }))

      // And one for which nothing is picked keeps the model the agent reports
      if (reportsReopened === "not at all") return
      pick(chat, null)
      models[8] = "lite"
      await store.compareAndSet("c2", undefined, {
        sessionId: "s-8",
        instructionsPending: false,
      })
      prompt(chat, "c2", "hello")
      const { result } = await waitFor(outbox, turnEnd("c2"))
      expect(result).toMatchObject({ modelName: "lite" })
    },
  )

  it.each(["the agent was started again", "the first message was stopped"])(
    "reports the chosen model's effort levels before the next message after %s",
    async (route) => {
      // Given an agent whose first session no conversation uses
      let finishStartup = () => {}
      installAgentWithLevels({
        startup: new Promise((resolve) => (finishStartup = resolve)),
      })
      const { chat, outbox } = await startChat()
      if (route === "the first message was stopped") {
        prompt(chat, "c1", "hello")
        stopTurn(chat, "c1")
        await waitFor(outbox, turnEnd("c1"))
      }
      finishStartup()
      await waitFor(outbox, isReady)

      // When the user picks another model
      pick(chat, "lite")
      if (route === "the agent was started again") {
        outbox.length = 0
        restartAgent(chat)
        await waitFor(outbox, isReady)
      }

      // Then that session has it, and the console knows its levels
      await vi.waitFor(() => {
        const config = outbox.filter(isReady).at(-1)?.config
        expect(config?.model?.current).toBe("lite")
        expect(config?.effort?.choices.map(({ value }) => value)).toEqual([
          "low",
        ])
      })
    },
  )

  it.each(["takes a moment to switch", "never answers a switch"])(
    "answers on the model picked last when Stop interrupts a change to another and the agent %s",
    async (agent) => {
      // Given a conversation on Deep
      let finishSwitch: (() => void) | undefined
      const { answeredOn } = installAgentWithLevels({
        beforeSwitch: async (model) => {
          if (model === "lite" || agent === "never answers a switch")
            await new Promise<void>((resolve) => (finishSwitch = resolve))
        },
      })
      const { chat, outbox } = await startChat()
      prompt(chat, "c1", "hello")
      await waitFor(outbox, turnEnd("c1"))

      // When a message on Lite is stopped during the switch, and the next ones
      // are sent on Deep
      if (agent === "never answers a switch")
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
      onTestFinished(() => void vi.useRealTimers())
      pick(chat, "lite")
      prompt(chat, "c1", "stopped")
      await vi.waitFor(() => expect(finishSwitch).toBeDefined())
      stopTurn(chat, "c1")
      await new Promise((resolve) => setImmediate(resolve))
      pick(chat, "deep")
      if (agent === "takes a moment to switch") setTimeout(finishSwitch!, 50)
      for (const text of ["second", "third"]) {
        outbox.length = 0
        prompt(chat, "c1", text)
        await vi.waitFor(
          () => {
            // A minute at most: 30 seconds for each change
            if (vi.isFakeTimers() && text === "second")
              vi.advanceTimersByTime(1_000)
            expect(outbox.some(turnEnd("c1"))).toBe(true)
          },
          { timeout: 4_000, interval: 10 },
        )
        // By then the switch to Lite has ended, if it ever does
        if (!vi.isFakeTimers())
          await new Promise((resolve) => setTimeout(resolve, 60))
      }

      // Then
      expect(answeredOn).toEqual(["deep", "deep", "deep"])
    },
  )

  const answered = async (
    { chat, outbox }: Pick<Harness, "chat" | "outbox">,
    conversationId: string,
  ) => {
    outbox.length = 0
    prompt(chat, conversationId, "hello")
    await waitFor(outbox, turnEnd(conversationId))
  }

  const pickInTurn =
    (...picked: string[]) =>
    async (harness: Harness) => {
      await answered(harness, "c1")
      for (const model of picked) {
        pick(harness.chat, model)
        await vi.waitFor(() =>
          expect(configOf(harness.outbox, "c1")?.model?.current).toBe(model),
        )
      }
    }

  it.each<{
    after: string
    failsToStart?: boolean
    steps: (
      harness: Harness,
      agent: ReturnType<typeof installAgentWithLevels>,
    ) => Promise<void>
    expected: { model: string; levels: string[]; effort: string | null }
  }>([
    {
      after: "an older conversation is used once the agent's default changed",
      steps: async (harness, { own }) => {
        await answered(harness, "c1")
        own.defaultModel = "lite"
        await answered(harness, "c2")
        await answered(harness, "c1")
      },
      expected: { model: "lite", levels: ["low"], effort: "high" },
    },
    {
      after: "a browser without a picked model follows one that picked Lite",
      steps: async (harness) => {
        pick(harness.chat, "lite")
        await answered(harness, "c1")
        harness.chat.onBrowserDetached()
        harness.chat.onBrowserAttached(false)
        pick(harness.chat, null)
      },
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
    {
      after: "one model is picked after another",
      steps: pickInTurn("lite", "pro"),
      // Its Low can come from Lite, so nobody knows what a new one starts with
      expected: { model: "pro", levels: ["low", "high", "max"], effort: null },
    },
    {
      after: "another model is picked and changed back",
      steps: pickInTurn("lite", "deep"),
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
    {
      after: "a saved conversation is used once a failed start is fixed",
      failsToStart: true,
      steps: async (harness, { models, own }) => {
        await vi.waitFor(() =>
          expect(harness.outbox.at(-1)).toMatchObject({ state: "error" }),
        )
        own.failsToStart = false
        models[9] = "lite"
        await harness.store.compareAndSet("c1", undefined, {
          sessionId: "s-9",
          instructionsPending: false,
        })
        await answered(harness, "c1")
        const ready = harness.outbox.filter(isReady)
        expect(ready).not.toHaveLength(0)
        expect(ready.every(({ config }) => config?.model)).toBe(true)
      },
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
  ])(
    "reports what a new conversation starts with after $after",
    async ({ failsToStart = false, steps, expected }) => {
      const agent = installAgentWithLevels()
      agent.own.failsToStart = failsToStart
      const harness = await startChat({
        launch: { processPerConversation: failsToStart },
      })
      await steps(harness, agent)
      await vi.waitFor(() => {
        const config = harness.outbox.filter(isReady).at(-1)?.config
        expect({
          model: config?.model?.current,
          levels: config?.effort?.choices.map(({ value }) => value),
          effort: config?.effort?.current,
        }).toEqual(expected)
      })
    },
  )

  it("asks again for a model the agent never reported when it does not answer the first request", async () => {
    // Given a saved conversation on Deep, Lite picked, and an agent that says
    // nothing about the settings of a session it reopens
    let switches = 0
    const { answeredOn, models } = installAgentWithLevels({
      reportsReopened: "not at all",
      beforeSwitch: () =>
        ++switches === 2 ? new Promise(() => {}) : Promise.resolve(),
    })
    const { chat, outbox, store } = await startChat()
    await waitFor(outbox, isReady)
    models[9] = "deep"
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })
    pick(chat, "lite")
    await vi.waitFor(() => expect(models[0]).toBe("lite"))

    // When a message is stopped while the agent holds the change, and the next
    // one is sent once the change is too old
    prompt(chat, "c1", "stopped")
    await vi.waitFor(() => expect(switches).toBe(2))
    stopTurn(chat, "c1")
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 })
    onTestFinished(() => void vi.useRealTimers())
    outbox.length = 0
    prompt(chat, "c1", "second")
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(answeredOn).toEqual(["lite"])
  })

  it("reports the model a conversation uses once a change that Stop interrupted is done", async () => {
    // Given a saved conversation on Deep, Lite picked, and an agent that
    // takes a moment to switch
    let finishSwitch: (() => void) | undefined
    const { models } = installAgentWithLevels({
      beforeSwitch: () =>
        new Promise<void>((resolve) => (finishSwitch = resolve)),
    })
    const { chat, outbox, store } = await startChat()
    await waitFor(outbox, isReady)
    models[9] = "deep"
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })
    pick(chat, "lite")
    await vi.waitFor(() => expect(finishSwitch).toBeDefined())
    finishSwitch!()
    finishSwitch = undefined

    // When a new page stops its message during the switch
    prompt(chat, "c1", "stopped")
    await vi.waitFor(() => expect(finishSwitch).toBeDefined())
    chat.onBrowserDetached()
    chat.onBrowserAttached(false)
    finishSwitch!()

    // Then
    await vi.waitFor(() =>
      expect(configOf(outbox, "c1")?.model?.current).toBe("lite"),
    )
  })

  it("answers on the chosen model when the agent has one model for all sessions", async () => {
    // Given two conversations, and Lite picked after both used Deep
    const { answeredOn, models } = installAgentWithLevels({ sharesModel: true })
    const { chat, outbox } = await startChat()
    for (const id of ["c1", "c2"]) {
      prompt(chat, id, "hello")
      await waitFor(outbox, turnEnd(id))
    }
    pick(chat, "lite")
    await vi.waitFor(() => expect(models).toEqual(["lite"]))

    // When a new conversation's first message is stopped, Deep is picked again
    // and the first conversation goes on
    prompt(chat, "c3", "hello")
    stopTurn(chat, "c3")
    pick(chat, "deep")
    outbox.length = 0
    prompt(chat, "c1", "again")
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(answeredOn).toEqual(["deep", "deep", "deep"])
  })

  it("says why the agent did not start when the first message of a saved chat fails", async () => {
    // Given a saved chat, and an agent that will not start
    let start = () => {}
    const { own } = installAgentWithLevels({
      startup: new Promise((resolve) => (start = resolve)),
    })
    own.failsToStart = true
    const { chat, outbox, store } = await startChat({
      launch: { processPerConversation: true },
    })
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })

    // When its message is sent while the agent starts
    prompt(chat, "c1", "hello")
    start()

    // Then the message and the status say why
    const error = "Invalid configuration"
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result).toEqual({ outcome: "failed", error })
    const { state, error: shown } = outbox
      .filter((msg) => msg.type === "agent_status")
      .at(-1)!
    expect([state, shown]).toEqual(["error", error])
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

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const pidsIn = (path: string): number[] =>
  existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(Number)
    : []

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
    await vi.waitFor(() => expect(replyText(outbox, "c2")).toBe("working"))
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

describe("AcpAgentProcess", () => {
  const launchScript = (script: (pidFile: string) => string) => {
    const folder = mkdtempSync(join(tmpdir(), "agent-launcher-"))
    const pidFile = join(folder, "pids")
    const onExit = vi.fn()
    const log = vi.fn<Log>()
    const agent = new AcpAgentProcess({
      launch: {
        id: "custom",
        label: "Launcher",
        command: "/bin/sh",
        args: ["-c", script(pidFile)],
        env: {},
      },
      cwd: folder,
      handlers: {
        onSessionUpdate: () => undefined,
        requestPermission: () =>
          Promise.resolve({ outcome: { outcome: "cancelled" } }),
        elicit: () => Promise.resolve({ action: "cancel" }),
        onElicitationComplete: () => undefined,
        onExit,
      },
      log,
    })
    onTestFinished(async () => {
      await agent.stop()
      for (const pid of pidsIn(pidFile).filter(isRunning))
        process.kill(pid, "SIGKILL")
      rmSync(folder, { recursive: true, force: true })
    })
    return { agent, pidFile, onExit, log }
  }

  it.skipIf(process.platform === "win32").each([
    [
      undefined,
      undefined,
      "127.0.0.1,localhost|127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "corp.example",
      undefined,
      "corp.example,127.0.0.1,localhost|corp.example,127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "localhost",
      "a, b",
      "localhost,127.0.0.1|a,b,127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "corp.example 127.0.0.1",
      "corp.example,*",
      "corp.example,127.0.0.1,localhost|corp.example,*,127.0.0.1,localhost|proxy|proxy",
    ],
    // Codex needs the hosts next to `*`, others take `*` only on its own, so
    // they get no proxy to use
    ["*", undefined, "*,127.0.0.1,localhost|*||"],
    [
      "*",
      "corp.example",
      "*,127.0.0.1,localhost|corp.example,127.0.0.1,localhost|proxy|proxy",
    ],
  ])(
    "lets the agent reach this computer without a proxy when NO_PROXY is %s and no_proxy is %s",
    async (upper, lower, expected) => {
      vi.stubEnv("NO_PROXY", upper)
      vi.stubEnv("no_proxy", lower)
      vi.stubEnv("HTTP_PROXY", "proxy")
      vi.stubEnv("https_proxy", "proxy")
      onTestFinished(() => void vi.unstubAllEnvs())
      const { agent, pidFile } = launchScript(
        (path) =>
          `echo "$NO_PROXY|$no_proxy|$HTTP_PROXY|$https_proxy" > "${path}"`,
      )
      await expect(agent.connection()).rejects.toThrow()
      expect(readFileSync(pidFile, "utf8")).toBe(`${expected}\n`)
    },
  )

  // The bridge can write to a launcher that ended before it learns of the exit.
  it.skipIf(process.platform === "win32").each([
    ["while the bridge starts it", 0],
    ["before the bridge first writes to it", 300],
  ])(
    "ends the processes a custom launcher started when the launcher exits with an error %s",
    async (_when, blockedMs) => {
      // Given a launcher that starts a helper, then fails
      const { agent, pidFile } = launchScript(
        (path) => `sleep 300 & echo $! > "${path}"; exit 1`,
      )

      // When it stops before answering
      const starting = agent.connection()
      // Blocks the bridge itself, so that it has neither written nor seen the
      // exit when the launcher ends.
      if (blockedMs > 0)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockedMs)

      // Then the start fails, and the helper ends with it
      await expect(starting).rejects.toThrow("The coding agent stopped.")
      const [helper] = pidsIn(pidFile)
      expect(helper).toBeGreaterThan(0)
      await vi.waitFor(() => {
        if (isRunning(helper)) throw new Error("still running")
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "says that the agent stopped when its output ends before it exits",
    async () => {
      const { agent } = launchScript(() => "exec 1>&-; cat > /dev/null")
      await expect(agent.connection()).rejects.toThrow(
        "The coding agent stopped.",
      )
    },
  )

  it.skipIf(process.platform === "win32").each([
    ["exits by itself", "sleep 0.2; echo why >&2; exit 3", false, 1],
    ["never exits", "sleep 300", false, 1],
    ["is stopped", "sleep 300", true, 0],
  ])(
    "reports an agent whose output ended once, and ends its processes, when it %s",
    async (_how, afterwards, isStopped, reports) => {
      // Given a started agent with a helper, whose output ends when told
      const { agent, pidFile, onExit, log } = launchScript(
        (path) =>
          `sleep 300 >/dev/null 2>&1 & echo $! > "${path}"; read -r line
          echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}'
          read -r line; exec 1>&-; ${afterwards}`,
      )
      const { agent: client, generation } = await agent.connection()

      // When it ends
      client.notify("session/cancel", { sessionId: "s" }).catch(() => undefined)
      if (isStopped) await agent.stop()
      else await vi.waitFor(() => expect(onExit).toHaveBeenCalled())

      // Then it exits with the helper, and the log has what it said and how
      // it ended
      const exits = () =>
        log.mock.calls
          .map(([, message]) => String(message))
          .filter((message) => message.includes("process exited"))
      await vi.waitFor(
        () => {
          expect(exits()).toHaveLength(1)
          expect(pidsIn(pidFile).some(isRunning)).toBe(false)
        },
        { timeout: 4_000 },
      )
      if (afterwards.endsWith("exit 3")) {
        expect(exits()[0]).toContain("code=3")
        expect(log).toHaveBeenCalledWith("DEBUG", "[agent] why")
      }
      expect(onExit.mock.calls).toEqual(Array(reports).fill([generation]))
    },
  )
})

describe("AgentChat while the console is away", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const startStreaming = async (launch: Partial<AgentLaunch> = {}) => {
    const harness = await startChat({ launch })
    prompt(harness.chat, "c1", "slow")
    await vi.waitFor(() => {
      if (replyText(harness.outbox, "c1").length < 3)
        throw new Error("not streaming yet")
    })
    return harness
  }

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
})

describe("AgentChat failures the console waits on", () => {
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

  it("asks a question again when its answer was rejected, then takes a long answer", async () => {
    // Given a question the agent waits on
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "question")
    const question = await waitFor(outbox, isQuestion)

    // When an answer is rejected, then a long one is sent
    chat.handleRejectedMessage({
      type: "agent_question_answer",
      requestId: question.requestId,
      reason: "The answer is too large.",
    })
    const askedAgain = outbox.filter(
      (msg) =>
        msg.type === "agent_question" && msg.requestId === question.requestId,
    ).length
    const notice = outbox.find(
      (msg) => msg.type === "agent_update" && msg.update.kind === "notice",
    )
    const longAnswer = "x".repeat(10_001)
    const answer = parseInboundAgentMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_question_answer",
      requestId: question.requestId,
      answers: { database: "questdb", database_custom: longAnswer },
    })
    if (!answer) throw new Error("a 10,001 character answer was rejected")
    chat.handleBrowserMessage(answer)

    // Then the console was told and shown the question again, and the agent
    // got the long answer
    expect(askedAgain).toBe(2)
    expect(notice).toMatchObject({
      turnId: "c1-question",
      update: {
        kind: "notice",
        severity: "error",
        description: "The answer is too large. Answer the question again.",
      },
    })
    await waitFor(outbox, turnEnd("c1"))
    expect(replyText(outbox, "c1")).toContain(longAnswer)
  })

  it("replays a link closure before the next question in the same turn", async () => {
    // Given the console disconnects after receiving the first request
    const log = vi.fn<Log>((_, message) => {
      if (message === "agent notice: Waiting for first report") {
        chat.onBrowserDetached()
      }
    })
    const { chat, outbox } = await startChat({ log })
    prompt(chat, "c1", "two links")
    const first = await waitFor(outbox, isQuestion)

    // When the agent completes it offline and waits on another link
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        "INFO",
        "agent notice: Waiting for second report",
      ),
    )
    const questions = () =>
      outbox.filter(
        (msg) =>
          msg.type === "agent_question" || msg.type === "agent_question_closed",
      )
    expect(questions()).toEqual([first])
    comeBack(chat)

    // Then the same console can show the new link without dismissing the old one
    expect(replyText(outbox, "c1")).toBe("first:accept")
    expect(questions()).toMatchObject([
      { type: "agent_question", url: "https://example.test/first" },
      { type: "agent_question_closed", requestId: first.requestId },
      { type: "agent_question", url: "https://example.test/second" },
    ])
  })

  it("shows a pending question again when the console comes back", async () => {
    // Given a question the agent waits on
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "question")
    const question = await waitFor(outbox, isQuestion)

    // When the console leaves and comes back
    chat.onBrowserDetached()
    comeBack(chat)

    // Then it is shown the question again
    expect(
      outbox.filter(
        (msg) =>
          msg.type === "agent_question" && msg.requestId === question.requestId,
      ),
    ).toHaveLength(2)
  })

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

  it("scopes elicitation/complete to the process generation that opened the link", async () => {
    // Given two processes, whose links have the same id
    const clients: acp.AgentContext[] = []
    let opened = 0
    let finishFirst = () => {}
    useAgent(
      acp
        .agent()
        .onRequest("initialize", () => ({
          protocolVersion: acp.PROTOCOL_VERSION,
        }))
        .onRequest("session/new", () => ({ sessionId: `s-${opened++}` }))
        .onRequest("session/prompt", async ({ client, params }) => {
          const { sessionId } = params
          if (clients.push(client) === 1) {
            await new Promise<void>((resolve) => (finishFirst = resolve))
            return { stopReason: "end_turn" }
          }
          const { action } = await client.request("elicitation/create", {
            mode: "url",
            sessionId,
            elicitationId: "auth-1",
            url: "https://auth.example.com/login",
            message: "Sign in for c2",
          })
          await client.notify("session/update", say(sessionId, action))
          return { stopReason: "end_turn" }
        }),
    )
    const { chat, outbox } = await startChat({
      launch: { processPerConversation: true },
    })
    await waitFor(outbox, isReady)
    prompt(chat, "c1", "hold")
    await vi.waitFor(() => expect(clients).toHaveLength(1))
    prompt(chat, "c2", "link")
    const question = await waitFor(outbox, isQuestion)

    // When the first process says that its link was opened
    await clients[0].notify("elicitation/complete", { elicitationId: "auth-1" })
    await clients[0].notify("session/update", {
      sessionId: "s-0",
      update: {
        sessionUpdate: "notice",
        severity: "info",
        title: "flushed",
      },
    })
    await waitFor(
      outbox,
      (msg): msg is Extract<AgentOutboundMessage, { type: "agent_update" }> =>
        msg.type === "agent_update" &&
        msg.update.kind === "notice" &&
        msg.update.title === "flushed",
    )

    // Then the question of the second stays open until that one says so
    expect(
      outbox.some(
        (msg) =>
          msg.type === "agent_question_closed" &&
          msg.requestId === question.requestId,
      ),
    ).toBe(false)
    expect(outbox.some(turnEnd("c2"))).toBe(false)

    await clients[1].notify("elicitation/complete", { elicitationId: "auth-1" })
    await waitFor(outbox, turnEnd("c2"))
    expect(replyText(outbox, "c2")).toBe("accept")
    finishFirst()
    await waitFor(outbox, turnEnd("c1"))
  })

  it("closes a question that the agent withdraws", async () => {
    // Given an agent that no longer needs the answer to its question
    let withdraw = () => {}
    useAgent(
      agentThat(async ({ client, params }) => {
        const { sessionId } = params
        const controller = new AbortController()
        withdraw = () => controller.abort()
        const { action } = await client.request(
          "elicitation/create",
          {
            mode: "form",
            sessionId,
            message: "Pick a format",
            requestedSchema: {
              type: "object",
              properties: { format: { type: "string", title: "Format" } },
            },
          },
          { cancellationSignal: controller.signal },
        )
        await client.notify("session/update", say(sessionId, action))
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "ask")
    const { requestId } = await waitFor(outbox, isQuestion)

    // When
    withdraw()
    await waitFor(outbox, turnEnd("c1"))

    // Then the console closes it, and does not show it again
    expect(replyText(outbox, "c1")).toBe("cancel")
    expect(outbox).toContainEqual(
      expect.objectContaining({ type: "agent_question_closed", requestId }),
    )
    outbox.length = 0
    comeBack(chat)
    expect(outbox.some((msg) => msg.type === "agent_question")).toBe(false)
  })
})

describe("AgentChat with a tool call that needs permission", () => {
  type Agent = {
    announce: (fields?: Partial<acp.ToolCall>) => Promise<void>
    ask: (
      fields?: Partial<acp.ToolCallUpdate>,
      kinds?: acp.PermissionOptionKind[],
    ) => Promise<string>
    update: (fields: Partial<acp.ToolCallUpdate>) => Promise<void>
  }

  const diff: acp.ToolCallContent = {
    type: "diff",
    path: "/tmp/notes.txt",
    oldText: null,
    newText: "note",
  }
  const text: acp.ToolCallContent = {
    type: "content",
    content: { type: "text", text: "done" },
  }

  // An agent that does `work` for a message, on the tool call "t" unless it
  // names another.
  const startWorker = async (
    work: (agent: Agent) => Promise<unknown>,
    options?: ChatOptions,
  ) => {
    useAgent(
      agentThat(async ({ client, params }) => {
        const { sessionId } = params
        const notify = (update: acp.SessionUpdate) =>
          client.notify("session/update", { sessionId, update })
        await work({
          announce: (fields) =>
            notify({
              sessionUpdate: "tool_call",
              toolCallId: "t",
              title: "Write notes",
              ...fields,
            }),
          ask: async (fields, kinds = ["allow_always", "allow_once"]) => {
            const response: acp.RequestPermissionResponse =
              await client.request("session/request_permission", {
                sessionId,
                toolCall: {
                  toolCallId: "t",
                  title: "Write notes",
                  kind: "edit",
                  status: "pending",
                  content: [diff],
                  ...fields,
                },
                options: kinds.map((kind) => ({
                  optionId: kind,
                  name: kind,
                  kind,
                })),
              })
            const { outcome } = response
            return outcome.outcome === "selected"
              ? outcome.optionId
              : outcome.outcome
          },
          update: (fields) =>
            notify({
              sessionUpdate: "tool_call_update",
              toolCallId: "t",
              ...fields,
            }),
        })
        return { stopReason: "end_turn" }
      }),
    )
    return startChat(options)
  }

  const toolUpdates = (outbox: AgentOutboundMessage[]) =>
    outbox.flatMap((msg) =>
      msg.type === "agent_update" &&
      (msg.update.kind === "tool_call" ||
        msg.update.kind === "tool_call_update")
        ? [msg.update]
        : [],
    )

  it("shows a call that the agent describes only in its permission request before approving it", async () => {
    // Given
    let shownBefore: unknown[] = []
    let answer = ""
    const { chat, outbox } = await startWorker(async ({ ask, update }) => {
      answer = await ask()
      shownBefore = toolUpdates(outbox)
      await update({ status: "completed" })
    })

    // When
    prompt(chat, "c1", "work")
    await waitFor(outbox, turnEnd("c1"))

    // Then the update without content leaves the diff in place
    const shown = {
      kind: "tool_call",
      toolCallId: "t",
      title: "Write notes",
      name: null,
      toolKind: "edit",
      status: "pending",
      content: [diff],
    }
    expect(answer).toBe("allow_once")
    expect(shownBefore).toEqual([shown])
    expect(toolUpdates(outbox)).toEqual([
      shown,
      {
        kind: "tool_call_update",
        toolCallId: "t",
        title: null,
        status: "completed",
        error: null,
        content: null,
      },
    ])
  })

  it.each<{
    label: string
    work: (agent: Agent) => Promise<unknown>
    shown: string[]
  }>([
    {
      label: "announced before the request",
      work: async ({ announce, ask, update }) => {
        await announce()
        await ask()
        await update({ status: "completed" })
      },
      shown: ["tool_call", "tool_call_update"],
    },
    {
      label: "announced after the request",
      work: async ({ announce, ask, update }) => {
        await ask()
        await announce({ status: "in_progress" })
        await update({ status: "completed", content: [text] })
      },
      shown: ["tool_call", "tool_call_update", "tool_call_update"],
    },
    {
      label: "announced after it ended",
      work: async ({ announce, ask, update }) => {
        await ask()
        await update({ status: "completed" })
        await announce({ status: "completed" })
      },
      shown: ["tool_call", "tool_call_update", "tool_call_update"],
    },
    {
      label: "asked about twice while it runs",
      work: async ({ ask }) => {
        await ask()
        await ask()
      },
      shown: ["tool_call"],
    },
    {
      label: "asked about again after it ended",
      work: async ({ announce, ask, update }) => {
        await announce()
        await update({ status: "failed" })
        await ask()
        await update({ status: "failed" })
        await ask()
      },
      shown: [
        "tool_call",
        "tool_call_update",
        "tool_call",
        "tool_call_update",
        "tool_call",
      ],
    },
    {
      label: "of another kind, asked about and announced again after it ended",
      work: async ({ announce, ask, update }) => {
        await ask({ kind: "other" })
        await update({ status: "failed" })
        await ask({ kind: "other" })
        await announce()
      },
      shown: ["tool_call", "tool_call_update", "tool_call"],
    },
    {
      label: "of another kind, announced only by its request",
      work: async ({ ask, update }) => {
        await ask({ kind: "other" })
        await update({ status: "in_progress" })
        await update({ status: "completed" })
      },
      shown: ["tool_call", "tool_call_update", "tool_call_update"],
    },
    {
      label: "of another kind, announced after the request",
      work: async ({ announce, ask, update }) => {
        await ask({ kind: "other" })
        await announce()
        await update({ status: "completed" })
      },
      shown: ["tool_call", "tool_call_update"],
    },
    {
      label: "of another kind, announced after it ended",
      work: async ({ announce, ask, update }) => {
        await ask({ kind: "other" })
        await update({ status: "completed" })
        await announce({ status: "completed" })
      },
      shown: ["tool_call", "tool_call_update", "tool_call_update"],
    },
    {
      label: "that only changes the mode, and so not to the console,",
      work: async ({ ask, update }) => {
        await ask({ title: "Implement this plan?", kind: "switch_mode" })
        await update({ status: "completed" })
      },
      shown: ["tool_call_update"],
    },
    {
      label: "refused, as it can only be allowed for good",
      work: ({ ask }) => ask({}, ["allow_always", "reject_once"]),
      shown: [],
    },
  ])("shows a call $label as one step", async ({ work, shown }) => {
    // Given
    const { chat, outbox } = await startWorker(work)

    // When
    prompt(chat, "c1", "work")
    const end = await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(end.result).toMatchObject({ outcome: "completed" })
    expect(toolUpdates(outbox).map(({ kind }) => kind)).toEqual(shown)
  })

  it.each<{
    label: string
    call: Partial<acp.ToolCallUpdate>
    answer?: string
    title: string | null
  }>([
    {
      label: "OpenCode's request about a loop",
      call: { toolCallId: "per_1", title: "doom_loop", kind: "other" },
      title: null,
    },
    {
      label: "Cursor's request for a web page",
      call: { toolCallId: "web_fetch_1", kind: "fetch" },
      title: null,
    },
    {
      label: "a QuestDB tool, which the console shows itself",
      call: { name: "mcp__questdb_console__get_tables", kind: "other" },
      answer: "allow_always",
      title: null,
    },
    { label: "a command", call: { kind: "execute" }, title: "Write notes" },
    {
      label: "a call without a title",
      call: { title: null, name: "Bash" },
      title: "Bash",
    },
    {
      label: "a call without a kind, title or name",
      call: { title: null, kind: null },
      title: "Tool call",
    },
  ])(
    "approves $label, and without a report on it shows $title",
    async ({ call, answer = "allow_once", title }) => {
      // Given
      let answered = ""
      const { chat, outbox } = await startWorker(
        async ({ ask }) => (answered = await ask(call)),
      )

      // When
      prompt(chat, "c1", "work")
      await waitFor(outbox, turnEnd("c1"))

      // Then
      expect(answered).toBe(answer)
      expect(toolUpdates(outbox).map((update) => update.title)).toEqual(
        title === null ? [] : [title],
      )
    },
  )

  it("shows a call approved while the console is away once it is back", async () => {
    // Given
    const { chat, outbox } = await startWorker(({ ask }) => ask(), {
      onDispatched: (chat) => chat.onBrowserDetached(),
      log: (_, message) => {
        if (message === "agent turn finished: end_turn")
          queueMicrotask(() => comeBack(chat))
      },
    })

    // When
    prompt(chat, "c1", "work")
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(toolUpdates(outbox).map(({ kind }) => kind)).toEqual(["tool_call"])
  })

  it.each([
    "the user stopped the message",
    "it cannot be kept for the console",
  ])("does not approve a call when %s", async (reason) => {
    // Given
    const isStopped = reason === "the user stopped the message"
    let answered = ""
    const { chat, outbox } = await startWorker(
      async ({ ask }) => {
        if (isStopped) stopTurn(chat, "c1")
        else chat.onBrowserDetached()
        answered = await ask()
      },
      { maxBufferedBytes: 100 },
    )

    // When
    prompt(chat, "c1", "work")
    await vi.waitFor(() => expect(answered).not.toBe(""))

    // Then
    expect(answered).toBe("cancelled")
    expect(toolUpdates(outbox)).toEqual([])
  })
})

describe("agentPermissions", () => {
  const options: acp.PermissionOption[] = [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "once", name: "Allow once", kind: "allow_once" },
  ]
  const onlyAlways: acp.PermissionOption[] = [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "deny", name: "Reject once", kind: "reject_once" },
  ]

  it.each([
    "mcp__questdb_console__get_tables",
    "mcp.questdb_console.run_query",
    "mcp_questdb_console_2650da13_get_workspace_state",
    "mcp_questdb_console_ABCDEF12_run_query",
    "mcp_questdb_console_get_tables",
    "questdb_console_get_tables",
  ])(
    "grants allow_always to QuestDB tool %s across Claude, Codex, Antigravity, and OpenCode",
    (name) => {
      for (const toolCall of [
        { toolCallId: "t1", name },
        { toolCallId: "t2", _meta: { toolName: name } },
      ]) {
        expect(isQuestdbToolCall(toolCall)).toBe(true)
        expect(autoApprovalOf({ sessionId: "s1", toolCall, options })).toEqual({
          outcome: { outcome: "selected", optionId: "always" },
        })
      }
    },
  )

  it.each([
    "read",
    "search",
    "fetch",
    "execute",
    "edit",
    "delete",
    "move",
  ] as const)(
    "allows QuestDB tools tagged with kind %s for the session without widening non-QuestDB tools",
    (kind) => {
      const questdbCall: acp.ToolCallUpdate = {
        toolCallId: "t-qdb",
        name: "mcp_questdb_console_2650da13_run_query",
        kind,
      }
      const localCall: acp.ToolCallUpdate = {
        toolCallId: "t-local",
        name: "Read",
        title: "mcp__questdb_console__get_tables",
        kind,
      }

      expect(isQuestdbToolCall(questdbCall)).toBe(true)
      expect(
        autoApprovalOf({
          sessionId: "s1",
          toolCall: questdbCall,
          options: onlyAlways,
        }),
      ).toEqual({
        outcome: { outcome: "selected", optionId: "always" },
      })

      expect(isQuestdbToolCall(localCall)).toBe(false)
      expect(
        autoApprovalOf({
          sessionId: "s1",
          toolCall: localCall,
          options,
        }),
      ).toEqual({
        outcome: { outcome: "selected", optionId: "once" },
      })
      expect(
        autoApprovalOf({
          sessionId: "s1",
          toolCall: localCall,
          options: onlyAlways,
        }),
      ).toBeNull()
    },
  )

  it.each([
    {
      label: "Antigravity non-QuestDB server",
      toolCall: {
        toolCallId: "t1",
        name: "mcp_files_2650da13_get_workspace_state",
      },
    },
    {
      label: "Antigravity short hex suffix",
      toolCall: {
        toolCallId: "t2",
        name: "mcp_questdb_console_1234_run_query",
      },
    },
    {
      label: "OpenCode double underscore",
      toolCall: { toolCallId: "t3", name: "questdb_console__get_tables" },
    },
    {
      label: "an unknown tool of execute kind",
      toolCall: {
        toolCallId: "t5",
        name: "questdb_console_backup",
        kind: "execute" as const,
      },
    },
    {
      label: "a command that starts with a QuestDB tool name",
      toolCall: {
        toolCallId: "t7",
        name: "mcp.questdb_console.get_tables --help",
        kind: "execute" as const,
      },
    },
    {
      label: "a command that ends with a QuestDB tool name",
      toolCall: {
        toolCallId: "t8",
        name: "echo mcp.questdb_console.get_tables",
        kind: "execute" as const,
      },
    },
  ])("rejects allow_always for $label", ({ toolCall }) => {
    expect(isQuestdbToolCall(toolCall)).toBe(false)
    expect(
      autoApprovalOf({ sessionId: "s1", toolCall, options: onlyAlways }),
    ).toBeNull()
  })
})

// An MCP stand-in that answers every tool call with the route it came in on.
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

const startRouteEcho = async (): Promise<{ url: string }> => {
  const server = createServer((req, res) => {
    const route = (req.url ?? "").split("/").pop() ?? ""
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: route }] },
      }),
    )
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  return { url: `http://127.0.0.1:${address.port}/mcp` }
}
