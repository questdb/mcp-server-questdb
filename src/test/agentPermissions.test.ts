import { describe, expect, it } from "vitest"
import { autoApprovalOf, isQuestdbToolCall } from "../agent/agentPermissions.js"

describe("agent permissions", () => {
  const request = (toolCall: Record<string, unknown>) => ({
    sessionId: "s1",
    toolCall: { toolCallId: "t1", ...toolCall },
    options: [
      {
        optionId: "always",
        name: "Always allow",
        kind: "allow_always" as const,
      },
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    ],
  })

  it("recognises a QuestDB tool only by its structured name, never by a title the agent writes", () => {
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        name: "mcp__questdb_console__get_tables",
      }),
    ).toBe(true)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        name: "mcp.questdb_console.run_query",
      }),
    ).toBe(true)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "grep -r questdb_console .",
        kind: "execute",
      }),
    ).toBe(false)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "mcp__questdb_console__get_tables",
      }),
    ).toBe(false)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "mcp.questdb_console.get_tables",
        name: "Bash",
        kind: "execute",
      }),
    ).toBe(false)
  })

  it("allows QuestDB tools for the session and the agent's own tools one call at a time", () => {
    expect(
      autoApprovalOf(request({ name: "mcp__questdb_console__get_tables" })),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "always" },
    })
    expect(
      autoApprovalOf(request({ title: "rm -rf build", kind: "execute" })),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
  })

  it("narrows QuestDB tools to allow_once when allow_always is absent, and approves nothing that is not offered", () => {
    const onlyOnce = [
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    ]

    expect(
      autoApprovalOf({
        sessionId: "s1",
        toolCall: {
          toolCallId: "t1",
          name: "mcp__questdb_console__get_tables",
        },
        options: onlyOnce,
      }),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    expect(
      autoApprovalOf({
        sessionId: "s1",
        toolCall: {
          toolCallId: "t2",
          name: "mcp__questdb_console__get_tables",
        },
        options: [
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      }),
    ).toBeNull()
  })
})
