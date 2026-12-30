import type * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it } from "vitest"
import {
  MAX_DIFF_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  toAgentUpdate,
} from "../agent/agentUpdates.js"

describe("agent tool call updates", () => {
  it("passes on what a failed tool call reported", () => {
    // Given
    const update = {
      sessionUpdate: "tool_call_update" as const,
      toolCallId: "call-1",
      status: "failed" as const,
      content: [
        {
          type: "content" as const,
          content: { type: "text" as const, text: "yarn: command not found" },
        },
      ],
    }

    // When
    const result = toAgentUpdate(update)

    // Then
    expect(result).toEqual({
      kind: "tool_call_update",
      toolCallId: "call-1",
      title: null,
      status: "failed",
      error: "yarn: command not found",
      content: [{ type: "text", text: "yarn: command not found" }],
    })
  })

  it("falls back to the raw output, and reports nothing for calls that did not fail", () => {
    // When
    const failed = toAgentUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-2",
      status: "failed",
      rawOutput: { exitCode: 1 },
    })
    const completed = toAgentUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-3",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "All good" } },
      ],
    })

    // Then
    expect(failed).toMatchObject({ error: '{"exitCode":1}' })
    expect(completed).toMatchObject({ error: null })
  })
})

describe("what a reply and a notice show", () => {
  it("turns a file in the reply into markdown, and passes on a notice", () => {
    expect(
      toAgentUpdate({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: {
          type: "resource_link",
          name: "notes.txt",
          uri: "file:///tmp/notes.txt",
        },
      }),
    ).toEqual({
      kind: "message_chunk",
      messageId: "m1",
      text: " `/tmp/notes.txt` ",
    })
    const notice = { severity: "warning", title: "Slow", description: "Wait." }
    expect(toAgentUpdate({ sessionUpdate: "notice", ...notice })).toEqual({
      kind: "notice",
      ...notice,
    })
  })

  it.each<{
    label: string
    update: Extract<acp.SessionUpdate, { sessionUpdate: "notice" }>
    expected: ReturnType<typeof toAgentUpdate>
  }>([
    {
      label: "redacts credentials, keys, auth headers and stack frames",
      update: {
        sessionUpdate: "notice",
        severity: "warning",
        title:
          "Proxy http://alice:placeholder@proxy.test:8080/ failed\n    at open (node:fs:1:2)\n",
        description:
          "Authorization: Bearer abcdef123456 with sk-proj-abcdefghijklmnop1234 and api_key=placeholder123",
      },
      expected: {
        kind: "notice",
        severity: "warning",
        title: "Proxy http://[redacted]@proxy.test:8080/ failed",
        description:
          "Authorization: Bearer [redacted] with [redacted] and api_key=[redacted]",
      },
    },
    {
      label: "caps oversized title and description at 1,000 characters",
      update: {
        sessionUpdate: "notice",
        severity: "error",
        title: "t".repeat(1_500),
        description: "d".repeat(1_500),
      },
      expected: {
        kind: "notice",
        severity: "error",
        title: `${"t".repeat(1_000)}…`,
        description: `${"d".repeat(1_000)}…`,
      },
    },
    {
      label:
        "normalizes unknown severity and falls back when title is blank after redaction",
      update: {
        sessionUpdate: "notice",
        severity: "unknown",
        title: "   \n    at open (node:fs:1:2)\n",
        description: "Retry with http://alice:placeholder@proxy.test/",
      },
      expected: {
        kind: "notice",
        severity: "info",
        title: "Agent notice",
        description: "Retry with http://[redacted]@proxy.test/",
      },
    },
    {
      label:
        "drops a notice whose title and description are empty after redaction",
      update: {
        sessionUpdate: "notice",
        severity: "warning",
        title: "    at open (node:fs:1:2)\n",
        description: "   ",
      },
      expected: null,
    },
  ])("sanitizes a notice: $label", ({ update, expected }) => {
    // When
    const result = toAgentUpdate(update)

    // Then
    expect(result).toEqual(expected)
  })

  it("scrubs known bridge tokens at notice and failed tool error/output boundaries", () => {
    // Given a digit-free active token
    const token = "alphaonly"
    const secrets = [token]

    // When a notice, a failed tool call, a failed tool update, and a completed
    // tool update carry that token
    const notice = toAgentUpdate(
      {
        sessionUpdate: "notice",
        severity: "warning",
        title: `Header rejected for ${token}`,
        description: `Bearer ${token}`,
      },
      "codex",
      secrets,
    )
    const failedCall = toAgentUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call-0",
        title: `Request with ${token}`,
        status: "failed",
        content: [
          {
            type: "content",
            content: { type: "text", text: `Authorization: Bearer ${token}` },
          },
        ],
      },
      "codex",
      secrets,
    )
    const failedTool = toAgentUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        title: `Retry ${token}`,
        status: "failed",
        rawOutput: `Unauthorized: ${token}`,
        content: [
          {
            type: "content",
            content: { type: "text", text: `Bridge rejected ${token}` },
          },
          {
            type: "diff",
            path: `/tmp/${token}.txt`,
            oldText: `old ${token}`,
            newText: `new ${token}`,
          },
        ],
      },
      "codex",
      secrets,
    )
    const completedTool = toAgentUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-2",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: `Output mentions ${token}` },
          },
        ],
      },
      "codex",
      secrets,
    )

    // Then notice and failed tool error/output boundaries scrub the token,
    // while completed tool output is left untouched
    expect(notice).toEqual({
      kind: "notice",
      severity: "warning",
      title: "Header rejected for [redacted]",
      description: "Bearer [redacted]",
    })
    expect(failedCall).toMatchObject({
      title: "Request with [redacted]",
      content: [{ type: "text", text: "Authorization: Bearer [redacted]" }],
    })
    expect(failedTool).toMatchObject({
      title: "Retry [redacted]",
      error: "Bridge rejected [redacted]",
      content: [
        { type: "text", text: "Bridge rejected [redacted]" },
        {
          type: "diff",
          path: "/tmp/[redacted].txt",
          oldText: "old [redacted]",
          newText: "new [redacted]",
        },
      ],
    })
    expect(completedTool).toMatchObject({
      content: [{ type: "text", text: `Output mentions ${token}` }],
    })
  })
})

describe("what a tool call shows", () => {
  it("passes on its text output and the files it changed, and leaves out its terminal", () => {
    // When
    const result = toAgentUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      title: "Edit notes.txt",
      kind: "edit",
      content: [
        {
          type: "content",
          content: { type: "text", text: "  Replaced 1 block.\n" },
        },
        {
          type: "diff",
          path: "/tmp/notes.txt",
          oldText: "alpha\nbeta\n",
          newText: "alpha\ngamma\n",
        },
        { type: "diff", path: "/tmp/new.sql", newText: "select 1" },
        { type: "terminal", terminalId: "exec-1" },
      ],
    })

    // Then
    expect(result).toMatchObject({
      kind: "tool_call",
      content: [
        { type: "text", text: "Replaced 1 block." },
        {
          type: "diff",
          path: "/tmp/notes.txt",
          oldText: "alpha\nbeta\n",
          newText: "alpha\ngamma\n",
        },
        {
          type: "diff",
          path: "/tmp/new.sql",
          oldText: null,
          newText: "select 1",
        },
      ],
    })
  })

  it("cuts long output, names a diff too large to show, and leaves the content alone when an update has none", () => {
    // When
    const result = toAgentUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "x".repeat(MAX_TOOL_OUTPUT_CHARS + 5),
          },
        },
        {
          type: "diff",
          path: "/tmp/big.csv",
          oldText: null,
          newText: "y".repeat(MAX_DIFF_CHARS + 1),
        },
      ],
    })
    const statusOnly = toAgentUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "completed",
    })

    // Then
    expect(result).toMatchObject({
      content: [
        { type: "text", text: `${"x".repeat(MAX_TOOL_OUTPUT_CHARS)}\n…` },
        { type: "diff", path: "/tmp/big.csv", newText: "", truncated: true },
      ],
    })
    expect(statusOnly).toMatchObject({ content: null })
  })

  it.each<{ label: string; content: acp.ToolCallContent[] }>([
    {
      label: "whitespace-only text",
      content: [{ type: "content", content: { type: "text", text: " \n\t " } }],
    },
    {
      label: "empty fenced text",
      content: [
        { type: "content", content: { type: "text", text: "```sh\n   \n```" } },
      ],
    },
    {
      label: "non-displayable items",
      content: [
        { type: "terminal", terminalId: "exec-1" },
        {
          type: "content",
          content: { type: "image", data: "AA==", mimeType: "image/png" },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            name: "doc",
            uri: "file:///tmp/doc",
          },
        },
        { type: "session", sessionId: "session-1" },
      ],
    },
  ])(
    "returns null content when a tool update carries only $label",
    ({ content }) => {
      // Given
      const update: acp.SessionUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
        content,
      }

      // When
      const result = toAgentUpdate(update)

      // Then
      expect(result).toEqual({
        kind: "tool_call_update",
        toolCallId: "call-1",
        title: null,
        status: "completed",
        error: null,
        content: null,
      })
    },
  )
})

describe("a command's output", () => {
  it.each<{ label: string; input: string; expected: string }>([
    {
      label: "the code fence an agent wraps a command's output in",
      input: "```sh\nSELECT 2\n```\n",
      expected: "SELECT 2",
    },
    {
      label: "a 4-backtick outer wrapper around nested 3-backtick blocks",
      input:
        "````md\n```sql\nSELECT 1;\n```\nOutput:\n```json\n[1]\n```\n````\n",
      expected: "```sql\nSELECT 1;\n```\nOutput:\n```json\n[1]\n```",
    },
    {
      label: "a single block closed by a longer closing fence",
      input: "```sql\nSELECT 1;\n````",
      expected: "SELECT 1;",
    },
    {
      label: "a single block with CRLF line endings and a complex info string",
      input: '```c++ title="query"\r\nSELECT 1;\r\n```',
      expected: "SELECT 1;",
    },
    {
      label: "a single block containing a 4-space indented backtick line",
      input: "```md\n    ```\nstill inside\n```",
      expected: "    ```\nstill inside",
    },
  ])("unwraps $label", ({ input, expected }) => {
    // Given
    const update: acp.SessionUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      content: [{ type: "content", content: { type: "text", text: input } }],
    }

    // When
    const result = toAgentUpdate(update)

    // Then
    expect(result).toMatchObject({
      content: [{ type: "text", text: expected }],
    })
  })

  it.each<{ label: string; input: string }>([
    {
      label: "two 3-backtick blocks",
      input: "```sql\nSELECT 1;\n```\nOutput:\n```json\n[1]\n```",
    },
    {
      label: "an unclosed fence whose last line ends with trailing backticks",
      input: "```sh\necho ```",
    },
    {
      label: "an opening line whose info string contains a backtick",
      input: "```foo`bar\nSELECT 1;\n```",
    },
  ])("leaves $label intact", ({ input }) => {
    // When
    const result = toAgentUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      content: [{ type: "content", content: { type: "text", text: input } }],
    })

    // Then
    expect(result).toMatchObject({ content: [{ type: "text", text: input }] })
  })
})

describe("context usage", () => {
  it("passes on how full the agent's context is, and not what it says it cost", () => {
    expect(
      toAgentUpdate({
        sessionUpdate: "usage_update",
        used: 20_100,
        size: 1_000_000,
        cost: { amount: 0.1, currency: "USD" },
      }),
    ).toEqual({ kind: "usage", used: 20_100, size: 1_000_000 })
  })
})
