import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it } from "vitest"
import {
  startChat,
  useAgent,
  agentThat,
  newFolder,
  answerQuestion,
  prompt,
  waitFor,
  turnEnd,
  isQuestion,
  replyText,
} from "./harness.js"

describe("AgentChat", () => {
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

  it("deduplicates repeated messages and preserves extended messages when trailing characters match a token prefix", async () => {
    // Given secrets whose first characters collide with trailing characters of repeated/extended messages
    const finding =
      "Review comment:\n\n- [P1] Close the string literal in trades.sql:3"
    useAgent(
      agentThat(async ({ client, params }) => {
        const send = (messageId: string | undefined, text: string) =>
          client.notify("session/update", {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              ...(messageId ? { messageId } : {}),
              content: { type: "text", text },
            },
          })
        await send(undefined, finding)
        await send("msg-2", finding)
        await send("msg-2", "\n\nNo other issues.")
        await send("msg-3", `${finding}0`)
        await send("msg-3", " (missing quote)")
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat({
      secrets: ["3AbCdEfGhIjKlMnOpQrStU", "0AbCdEfGhIjKlMnOpQrStU"],
    })

    // When the turn runs
    prompt(chat, "c1", "/review")
    await waitFor(outbox, turnEnd("c1"))

    // Then msg-2 drops the exact duplicate without repeating it, and msg-3 keeps its full text intact
    const byMessage = new Map<string | null, string>()
    for (const msg of outbox) {
      if (msg.type === "agent_update" && msg.update.kind === "message_chunk") {
        const id = msg.update.messageId
        byMessage.set(id, (byMessage.get(id) ?? "") + msg.update.text)
      }
    }
    expect(byMessage.get(null)).toBe(finding)
    expect(byMessage.get("msg-2")).toBe("\n\nNo other issues.")
    expect(byMessage.get("msg-3")).toBe(`${finding}0 (missing quote)`)
  })

  it("flushes held redactor prefixes before plan and notice without closing open code fences", async () => {
    // Given secrets colliding with trailing characters before plan and notice updates
    useAgent(
      agentThat(async ({ client, params }) => {
        const send = (update: acp.SessionUpdate) =>
          client.notify("session/update", {
            sessionId: params.sessionId,
            update,
          })
        await send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Checking trades" },
        })
        await send(plan)
        await send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Now running query." },
        })
        await send(notice)
        return { stopReason: "end_turn" }
      }),
    )
    const { chat, outbox } = await startChat({
      secrets: ["sAbCdEfGhIjKlMnOpQrStU", "xAbCdEfGhIjKlMnOpQrStU"],
    })

    // When the turn runs
    prompt(chat, "c1", "check trades")
    await waitFor(outbox, turnEnd("c1"))

    // Then "Checking trades" flushes completely before plan, not split across the plan update
    const timeline: string[] = []
    for (const msg of outbox) {
      if (msg.type !== "agent_update") continue
      if (msg.update.kind === "message_chunk") {
        if (timeline.at(-1)?.startsWith("msg:")) {
          timeline[timeline.length - 1] += msg.update.text
        } else {
          timeline.push(`msg:${msg.update.text}`)
        }
      } else if (msg.update.kind === "plan" || msg.update.kind === "notice") {
        timeline.push(msg.update.kind)
      }
    }
    expect(timeline).toEqual([
      "msg:Checking trades",
      "plan",
      "msg:Now running query.",
      "notice",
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
})
