import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, vi } from "vitest"
import type { AgentOutboundMessage } from "../../agentProtocol.js"
import type { Log } from "../../types.js"
import {
  autoApprovalOf,
  isQuestdbToolCall,
} from "../../agent/agentPermissions.js"
import {
  type ChatOptions,
  startChat,
  comeBack,
  useAgent,
  agentThat,
  stopTurn,
  prompt,
  waitFor,
  turnEnd,
  replyText,
} from "./harness.js"

describe("AgentChat", () => {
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
    "questdb_console__get_tables",
  ])(
    "grants allow_always to QuestDB tool %s across Claude, Codex, Antigravity, OpenCode, and Grok Build",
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
      label: "triple underscore separator",
      toolCall: { toolCallId: "t3", name: "questdb_console___get_tables" },
    },
    {
      label: "unknown double-underscore tool",
      toolCall: {
        toolCallId: "t4",
        name: "questdb_console__backup",
        kind: "execute" as const,
      },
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
