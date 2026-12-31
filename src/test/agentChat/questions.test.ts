import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, vi } from "vitest"
import type {
  AgentOutboundMessage,
  AgentQuestionMessage,
  AgentTurnEndMessage,
} from "../../agentProtocol.js"
import { redactUrlCredentials } from "../../consoleOrigin.js"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import type { Log } from "../../types.js"
import { parseInboundAgentMessage } from "../../agent/inboundMessages.js"
import { elicitationContentOf } from "../../agent/agentQuestions.js"
import {
  startChat,
  comeBack,
  useAgent,
  agentThat,
  say,
  stopTurn,
  answerQuestion,
  prompt,
  waitFor,
  turnEnd,
  isReady,
  isQuestion,
  endOfTurn,
  replyText,
} from "./harness.js"

describe("AgentChat", () => {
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

  it("normalizes non-canonical raw link URLs repeated in the elicitation message", async () => {
    // Given an agent that repeats a non-canonical URL in its elicitation message
    const rawUrl = "HTTPS://Auth.Example.COM:443?state=abc&code=secret"
    const canonicalUrl = "https://auth.example.com/?state=abc&code=secret"
    useAgent(
      agentThat(async ({ client, params }) => {
        await client.request("elicitation/create", {
          mode: "url",
          sessionId: params.sessionId,
          elicitationId: "raw-url-link",
          url: rawUrl,
          message: `Open ${rawUrl} to sign in.`,
        })
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()

    // When the elicitation is forwarded to the console
    prompt(chat, "c1", "sign in")
    const request = await waitFor(outbox, isQuestion)
    answerQuestion(chat, request.requestId, {})
    await waitFor(outbox, turnEnd("c1"))

    // Then both url and message carry the canonical URL
    expect(request.url).toBe(canonicalUrl)
    expect(request.message).toBe(`Open ${canonicalUrl} to sign in.`)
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
    // Given an agent that no longer needs the answer to its question, and
    // goes on with its reply
    let withdraw = () => {}
    let finish = () => {}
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
        await new Promise<void>((resolve) => (finish = resolve))
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat()
    prompt(chat, "c1", "ask")
    const { requestId } = await waitFor(outbox, isQuestion)

    // When
    withdraw()
    await vi.waitFor(() => expect(replyText(outbox, "c1")).toBe("cancel"))

    // Then the console closes it, and does not show it again
    expect(outbox).toContainEqual(
      expect.objectContaining({ type: "agent_question_closed", requestId }),
    )
    outbox.length = 0
    comeBack(chat)
    expect(outbox.some((msg) => msg.type === "agent_question")).toBe(false)
    finish()
    await waitFor(outbox, turnEnd("c1"))
  })
})
