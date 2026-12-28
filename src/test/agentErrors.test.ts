import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it } from "vitest"
import {
  AgentUnusable,
  describeAgentError,
  needsFreshProcess,
  toolsFailureIn,
} from "../agent/agentErrors.js"

describe("agent errors", () => {
  const launch = (id: string, label: string) => ({
    id,
    label,
    command: "agent",
    args: [],
    env: {},
  })

  it("tells the user how to sign in to each agent, and when the account may not use it", () => {
    // When
    const gemini = describeAgentError(
      Object.assign(new Error("Gemini API key is missing or not configured."), {
        code: -32000,
      }),
      launch("gemini", "Gemini CLI"),
    )
    const copilot = describeAgentError(
      new Error(
        '403 "unauthorized: not authorized to use this Copilot feature"',
      ),
      launch("copilot", "GitHub Copilot"),
    )

    // Then
    expect(gemini).toBe(
      "Open Gemini CLI in your terminal and sign in, then try again.",
    )
    expect(copilot).toMatch(/cannot use Copilot CLI/)
  })

  it("tells Antigravity users how to recover for their chosen sign-in method", () => {
    // Given
    const agent = launch("antigravity", "Antigravity")
    const error = Object.assign(new Error("Authentication required"), {
      code: -32000,
    })

    // When
    const signedOut = describeAgentError(error, agent)
    const keyRejected = describeAgentError(error, {
      ...agent,
      authMethodId: "gemini-api-key",
    })

    // Then
    expect(signedOut).toContain("Sign in with agy")
    expect(keyRejected).toContain(
      "Check your Google AI Studio API key in GEMINI_API_KEY",
    )
  })

  // What an ACP SDK sends for a thrown exception, and what the adapters add.
  const internalError = (data: unknown, message = "Internal error") =>
    new acp.RequestError(-32603, message, data)

  it.each([
    ["text", "The model is not available."],
    ["an object with details", { details: "The model is not available." }],
    ["an object with a message", { message: "The model is not available." }],
    [
      "an API error",
      { error: { code: 404, message: "The model is not available." } },
    ],
    [
      "a list of errors",
      [{ error: { message: "The model is not available." } }],
    ],
    [
      "a message beside its category",
      { error: "Bad Request", message: "The model is not available." },
    ],
    [
      "a description beside its category",
      {
        error: "invalid_request",
        error_description: "The model is not available.",
      },
    ],
    [
      "a nested protocol error",
      {
        error: {
          message: "Internal error",
          data: { details: "The model is not available." },
        },
      },
    ],
    [
      "JSON in text",
      { details: '{"error":{"message":"The model is not available."}}' },
    ],
  ])(
    "shows the reason that an internal error carries as %s",
    (_shape, data) => {
      // When
      const message = describeAgentError(
        internalError(data),
        launch("claude", "Claude Code"),
      )

      // Then
      expect(message).toBe("The model is not available.")
    },
  )

  it.each([
    ["has no reason", internalError(undefined), "Internal error"],
    [
      "has only a category",
      internalError({ errorKind: "rate_limit" }),
      "Internal error",
    ],
    [
      "already says why",
      internalError({ details: "raw" }, "Internal error: The session ended."),
      "Internal error: The session ended.",
    ],
    [
      "is JSON with a category",
      new Error('{"error":"Bad Request","message":"Pick another model."}'),
      "Pick another model.",
    ],
    ["is empty", new Error(""), "Pi failed without an error message."],
  ])("keeps an error's own message when it %s", (_case, error, expected) => {
    // When
    const message = describeAgentError(error, launch("pi", "Pi"))

    // Then
    expect(message).toBe(expected)
  })

  it.each([
    "Not logged in. Please log in.",
    "workspace routing discovery unauthorized (401)",
    "Please log out and sign in again.\n\nYou have been logged out. Please try again.",
  ])("recognizes the sign-in failure %j in an internal error", (reason) => {
    // Given
    const error = internalError({ details: reason })

    // When
    const message = describeAgentError(error, launch("codex", "Codex"))

    // Then
    expect(message).toBe(
      "Open Codex in your terminal and sign in, then try again.",
    )
    expect(needsFreshProcess(error)).toBe(true)
  })

  it.each([
    [
      "Proxy http://user:pass@proxy.test:8080/ refused the connection",
      "Proxy http://[redacted]@proxy.test:8080/ refused the connection",
    ],
    [
      "Invalid proxy http://user:pa/ss@proxy.test, https://a.test/?to=http://u:p@b.test/@c/d",
      "Invalid proxy http://[redacted]@proxy.test, https://a.test/?to=http://[redacted]@b.test/@c/d",
    ],
    [
      "GET https://api.test/v1?key=abc123&alt=sse failed",
      "GET https://api.test/v1?key=[redacted]&alt=sse failed",
    ],
    [
      "Incorrect API key provided: sk-proj-abcdefghijklmnop1234",
      "Incorrect API key provided: [redacted]",
    ],
    [
      "Rejected header Authorization: Bearer abcdef123456",
      "Rejected header Authorization: Bearer [redacted]",
    ],
    [
      "Rejected header Authorization: Basic dXNlcjpwYXNz",
      "Rejected header Authorization: Basic [redacted]",
    ],
    [
      'config.toml:3: experimental_bearer_token = "abc" is not allowed',
      'config.toml:3: experimental_bearer_token = "[redacted]" is not allowed',
    ],
    [
      'Rejected {"api_key":"abcdef123456","password": "hunter"}',
      'Rejected {"api_key":"[redacted]","password": "[redacted]"}',
    ],
    ["AWS_SECRET_ACCESS_KEY=a/b+c", "AWS_SECRET_ACCESS_KEY=[redacted]"],
    [
      "Cannot read x\n    at open (node:fs:1:2)\n    at new Promise (<anonymous>)\n    at async file:///a/b.js:3:4\nTry again.",
      "Cannot read x\nTry again.",
    ],
    ["x".repeat(5_000), `${"x".repeat(1_000)}…`],
  ])("shows no secret, stack trace or endless text: %#", (reason, expected) => {
    // When
    const messages = [
      internalError({ details: reason }),
      new Error(reason),
      new AgentUnusable(reason),
    ].map((error) => describeAgentError(error, launch("claude", "Claude Code")))
    const startupTool = toolsFailureIn({
      sessionUpdate: "tool_call",
      toolCallId: "startup-1",
      title: "mcp__questdb_console__startup",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: reason } }],
    })
    const startupNotice = toolsFailureIn({
      sessionUpdate: "notice",
      severity: "error",
      title: "MCP server questdb_console failed to start",
      description: reason,
    })
    const prefixed = `MCP server questdb_console failed to start: ${expected}`
    const expectedNotice =
      prefixed.length > 1_000 ? `${prefixed.slice(0, 1_000)}…` : prefixed

    // Then
    expect(messages).toEqual([expected, expected, expected])
    expect(startupTool).toBe(expected)
    expect(startupNotice).toBe(expectedNotice)
  })

  it.each([
    "Install it from https://www.npmjs.com/package/@anthropic-ai/claude-code",
    "Cannot find module 'file:///opt/lib/node_modules/@google/gemini-cli/x.js'",
    "GET https://registry.test:4873/@scope%2fpkg 404",
    "Read https://docs.test/setup?lang=en, then run claude again",
    "Tried http://localhost:4873,http://localhost:4874/@scope/pkg",
    "Mirrors: https://a.test:443;https://b.test/@x/y",
    "Could not read settings.json:\n  at line 3, column 5: expected ,\n  at settings.json:3:5\nFix the file.",
    "max_token = 4096 is below thinking budget 8192",
    "Unexpected token = in JSON at position 4",
    "Unexpected token: }",
    "API key: check your settings",
    "The basic claude-3-haiku tier is not available",
  ])("shows a reason without secrets as it is: %j", (reason) => {
    // When
    const message = describeAgentError(
      new Error(reason),
      launch("claude", "Claude Code"),
    )

    // Then
    expect(message).toBe(reason)
  })

  it("shows the innermost message of an API error passed on as JSON", () => {
    // Given
    const apiError = JSON.stringify({
      error: {
        message: JSON.stringify({
          error: { code: 400, message: "API key not valid." },
        }),
      },
    })

    // When
    const message = describeAgentError(
      new Error(apiError),
      launch("gemini", "Gemini CLI"),
    )

    // Then
    expect(message).toBe("API key not valid.")
  })
})
