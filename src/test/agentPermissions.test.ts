import { describe, expect, it } from "vitest"
import {
  autoApprovalOf,
  canChangeMachine,
  isQuestdbToolCall,
} from "../agent/agentPermissions.js"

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

  it.each([
    {
      label: "unprefixed unknown questdb_console_ tool with read kind",
      toolCall: { name: "questdb_console_backup", kind: "read" as const },
      isQuestdb: false,
      optionId: "once",
      changesMachine: false,
    },
    {
      label: "unprefixed unknown questdb_console_ tool with other kind",
      toolCall: { name: "questdb_console_backup", kind: "other" as const },
      isQuestdb: false,
      optionId: "once",
      changesMachine: false,
    },
    {
      label: "unprefixed unknown questdb_console_ tool without kind",
      toolCall: { name: "questdb_console_backup" },
      isQuestdb: false,
      optionId: "once",
      changesMachine: true,
    },
    {
      label: "explicit MCP-prefixed unknown tool without kind",
      toolCall: { name: "mcp__questdb_console__custom" },
      isQuestdb: false,
      optionId: "once",
      changesMachine: true,
    },
    {
      label: "explicit MCP-prefixed unknown tool with explicit read kind",
      toolCall: {
        name: "mcp__questdb_console__custom",
        kind: "read" as const,
      },
      isQuestdb: true,
      optionId: "always",
      changesMachine: false,
    },
    {
      label: "known unprefixed OpenCode QuestDB tool without kind",
      toolCall: { name: "questdb_console_get_tables" },
      isQuestdb: true,
      optionId: "always",
      changesMachine: false,
    },
    {
      label: "known unprefixed OpenCode QuestDB tool with execute kind",
      toolCall: {
        name: "questdb_console_get_tables",
        kind: "execute" as const,
      },
      isQuestdb: true,
      optionId: "always",
      changesMachine: false,
    },
    {
      label: "known unprefixed Grok Build QuestDB tool without kind",
      toolCall: { name: "questdb_console__get_tables" },
      isQuestdb: true,
      optionId: "always",
      changesMachine: false,
    },
    {
      label: "unknown unprefixed Grok Build double-underscore tool",
      toolCall: { name: "questdb_console__backup", kind: "read" as const },
      isQuestdb: false,
      optionId: "once",
      changesMachine: false,
    },
    {
      label: "non-QuestDB primary name with conflicting QuestDB _meta.toolName",
      toolCall: {
        name: "Bash",
        kind: "execute" as const,
        _meta: { toolName: "mcp__questdb_console__get_tables" },
      },
      isQuestdb: false,
      optionId: "once",
      changesMachine: true,
    },
    {
      label: "blank primary name falling back to QuestDB _meta.toolName",
      toolCall: {
        name: "   ",
        kind: "read" as const,
        _meta: { toolName: "mcp__questdb_console__get_tables" },
      },
      isQuestdb: true,
      optionId: "always",
      changesMachine: false,
    },
  ])(
    "classifies $label fail-closed",
    ({ toolCall, isQuestdb, optionId, changesMachine }) => {
      // Given a permission request for the tool call
      const call = { toolCallId: "t1", ...toolCall }

      // When checking QuestDB identity, auto-approval, and machine-change risk
      const recognized = isQuestdbToolCall(call)
      const approved = autoApprovalOf(request(toolCall))
      const mutates = canChangeMachine(call)

      // Then unprefixed unknown names and omitted kinds never get allow_always
      expect(recognized).toBe(isQuestdb)
      expect(approved).toEqual({
        outcome: { outcome: "selected", optionId },
      })
      expect(mutates).toBe(changesMachine)
    },
  )
})
