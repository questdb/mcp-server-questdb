import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BridgeSession } from "../bridgeSession.js"
import { dispatchToolCall, startMcpServer } from "../mcpServer.js"
import {
  safePairingCredentialsSummary,
  scopedToolContent,
  toolResultLogContent,
  withoutQueryRows,
} from "../toolResults.js"
import type { Log, ToolResultPayload } from "../types.js"

const okText = (text: string): ToolResultPayload => ({
  content: [{ type: "text", text }],
})

const pairingThatReturns = (
  credentials: ToolResultPayload,
  waitResult: ToolResultPayload = okText("{}"),
) => ({
  handleConnectWebConsole: () => Promise.resolve(credentials),
  handleWaitForPairing: () => Promise.resolve(waitResult),
})

describe("safePairingCredentialsSummary — token/credential redaction", () => {
  it("keeps paired/consoleOrigin/permissions but drops token, wsUrl and deepLink", () => {
    const token = "SUPER_SECRET_TOKEN_abc123"
    const wsUrl = "ws://127.0.0.1:57123"
    const content = [
      {
        type: "text" as const,
        text: JSON.stringify({
          paired: false,
          deepLink: `http://127.0.0.1:9000/?mcp-token=${token}`,
          wsUrl,
          token,
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          nextStep: "wait_for_pairing",
        }),
      },
    ]

    const summary = safePairingCredentialsSummary(content)

    expect(summary).not.toBeNull()
    // The whole point: secrets must never appear in the loggable summary.
    expect(summary).not.toContain(token)
    expect(summary).not.toContain(wsUrl)
    expect(summary).not.toContain("deepLink")
    const parsed = JSON.parse(summary as string) as Record<string, unknown>
    expect(parsed).toHaveProperty("paired", false)
    expect(parsed).toHaveProperty("consoleOrigin", "http://127.0.0.1:9000")
    expect(parsed).toHaveProperty("permissions")
  })

  it("returns null for non-JSON or empty content so the caller logs nothing", () => {
    expect(
      safePairingCredentialsSummary([{ type: "text", text: "not json" }]),
    ).toBeNull()
    expect(safePairingCredentialsSummary([])).toBeNull()
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("dispatchToolCall — request handler", () => {
  it("forwards a functional tool through the session and mirrors its result", async () => {
    // Given a session that returns a successful payload
    const session = {
      callBrowserTool: vi.fn(() => Promise.resolve(okText("rows"))),
    }

    // When a functional tool is dispatched
    const out = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("creds")) },
      "list_cells",
      { a: 1 },
    )

    // Then the session is called with the args and the result is mirrored
    expect(session.callBrowserTool).toHaveBeenCalledWith(
      "list_cells",
      { a: 1 },
      undefined,
    )
    expect(out).toEqual({
      content: [{ type: "text", text: "rows" }],
      isError: false,
    })
  })

  it("mirrors an error payload from the session as isError:true", async () => {
    // Given a session that returns an error payload
    const session = {
      callBrowserTool: (): Promise<ToolResultPayload> =>
        Promise.resolve({
          content: [{ type: "text", text: "BRIDGE_NOT_PAIRED: ..." }],
          isError: true,
        }),
    }

    // When dispatched
    const out = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("creds")) },
      "list_cells",
      {},
    )

    // Then the error flag is preserved
    expect(out.isError).toBe(true)
  })

  it("converts a thrown error into INTERNAL_ERROR instead of escaping the handler", async () => {
    // Given a session whose callBrowserTool rejects (e.g. send failure)
    const session = {
      callBrowserTool: (): Promise<ToolResultPayload> =>
        Promise.reject(new Error("socket dead")),
    }

    // When dispatched
    const out = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("creds")) },
      "list_cells",
      {},
    )

    // Then the caller gets a machine-recognizable INTERNAL_ERROR, not a crash
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/^INTERNAL_ERROR:/)
  })

  it("routes pairing tools to the pairing handlers, not the session", async () => {
    // Given a session that must never be called for a pairing tool
    const session = {
      callBrowserTool: vi.fn(() => Promise.resolve(okText("nope"))),
    }

    // When get_pairing_credentials and wait_for_pairing are dispatched
    const creds = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("CREDS"), okText("WAIT")) },
      "get_pairing_credentials",
      {},
    )
    const wait = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("CREDS"), okText("WAIT")) },
      "wait_for_pairing",
      {},
    )

    // Then the pairing handlers answer and the session is untouched
    expect(creds.content[0].text).toBe("CREDS")
    expect(wait.content[0].text).toBe("WAIT")
    expect(session.callBrowserTool).not.toHaveBeenCalled()
  })

  it("redacts realistic pairing credentials from the DEBUG log but logs functional content verbatim", async () => {
    // Given a log spy and a real-shaped credentials payload with secrets in
    // multiple fields, including the pre-rendered message shown to the user.
    const lines: string[] = []
    const log: Log = (_level, ...args) => {
      lines.push(args.join(" "))
    }
    const token = "SUPER_SECRET_TOKEN_xyz"
    const wsUrl = "ws://127.0.0.1:57123"
    const deepLink = `http://127.0.0.1:9000/?mcp-pair=1&mcp-token=${token}`
    const userMessage =
      `To connect to the QuestDB Web Console:\n\n` +
      `  Option 1 — open this link and accept the connection: ${deepLink}\n\n` +
      `  Option 2 — enter these manually:\n` +
      `    Address: ${wsUrl}\n` +
      `    Key:     ${token}\n`
    const credentials = okText(
      JSON.stringify({
        paired: false,
        deepLink,
        wsUrl,
        token,
        browserOpened:
          "Browser automatically opened with the pairing deep link — the user may already see the pairing dialog.",
        consoleOrigin: "http://127.0.0.1:9000",
        permissions: { grantSchemaAccess: true, read: true, write: false },
        nextStep: "wait_for_pairing",
        userMessage,
        assistantNextActions: [
          "Write a message to the user containing the `userMessage` text above.",
          "Then, in the SAME turn, call wait_for_pairing.",
        ],
      }),
    )

    // When get_pairing_credentials is dispatched (with debug logging)
    await dispatchToolCall(
      {
        session: { callBrowserTool: () => Promise.resolve(okText("x")) },
        pairing: pairingThatReturns(credentials),
        debugEnabled: true,
        log,
      },
      "get_pairing_credentials",
      {},
    )

    const pairingLog = lines.join("\n")
    expect(pairingLog).not.toContain(token)
    expect(pairingLog).not.toContain(wsUrl)
    expect(pairingLog).not.toContain(deepLink)
    expect(pairingLog).not.toContain(userMessage)
    expect(pairingLog).not.toContain("assistantNextActions")
    expect(pairingLog).toContain("browserOpened")

    // And a functional tool's content is logged verbatim
    lines.length = 0
    await dispatchToolCall(
      {
        session: {
          callBrowserTool: () => Promise.resolve(okText("VISIBLE_CONTENT")),
        },
        pairing: pairingThatReturns(credentials),
        debugEnabled: true,
        log,
      },
      "list_cells",
      {},
    )
    expect(lines.some((l) => l.includes("VISIBLE_CONTENT"))).toBe(true)
  })

  it.each([false, true])(
    "returns pairing details to the caller and only logs the summary at DEBUG (%s)",
    async (debugEnabled) => {
      // Given a pairing response with a caller-only field
      const log = vi.fn()
      const credentials = okText(
        JSON.stringify({ paired: false, token: "fixture-token" }),
      )

      // When pairing is requested
      const result = await dispatchToolCall(
        {
          session: { callBrowserTool: vi.fn() },
          pairing: pairingThatReturns(credentials),
          log,
          debugEnabled,
        },
        "get_pairing_credentials",
        { auto_open_browser: false },
      )

      // Then the caller gets the response and the log only gets safe metadata
      expect(result.content).toEqual(credentials.content)
      expect(log.mock.calls.filter(([level]) => level === "DEBUG")).toEqual(
        debugEnabled
          ? [
              ["DEBUG", '  args: {"auto_open_browser":false}'],
              ["DEBUG", '  content: {"paired":false}'],
            ]
          : [],
      )
    },
  )

  it.each([false, true])(
    "returns the PNG without logging base64 (trailing workspace digest: %s)",
    async (hasDigest) => {
      // Given the mixed tool response sent by the console
      const content: ToolResultPayload["content"] = [
        { type: "text", text: "Chart image" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]
      const browserContent = hasDigest
        ? [
            ...content,
            {
              type: "text" as const,
              text: "<since_last_check>\n  active_buffer: preview\n</since_last_check>",
            },
          ]
        : content
      const log = vi.fn()

      // When the bridge forwards the image
      const result = await dispatchToolCall(
        {
          session: {
            callBrowserTool: () => Promise.resolve({ content: browserContent }),
          },
          pairing: pairingThatReturns(okText("")),
          log,
          debugEnabled: true,
        },
        "get_cell_image",
        {},
      )

      // Then the image remains in the response and the log records its size
      expect(result.content).toEqual(content)
      expect(log.mock.calls.filter(([level]) => level === "DEBUG")).toEqual([
        ["DEBUG", "  args: {}"],
        [
          "DEBUG",
          `  content: ${JSON.stringify([content[0], { type: "image", mimeType: "image/png", base64Chars: 12 }])}`,
        ],
      ])
    },
  )

  it("omits only the rows field from the run_query debug payload", async () => {
    const sql = "select symbol from trades"
    const metadata = {
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      truncated: true,
      returned_count: 1,
      total_count: 8,
      duration_ms: 14,
    }
    const body = JSON.stringify({ ...metadata, rows: [["PRIVATE_SYMBOL"]] })
    const notice =
      "[Permissions updated since last call: read=true, write=false. Operations not covered will be refused with PERMISSION_DENIED.]"
    const digest =
      "<since_last_check>\n  active_buffer: PRIVATE_NOTEBOOK\n</since_last_check>"
    const log = vi.fn()
    const session = {
      callBrowserTool: () =>
        Promise.resolve(okText(`${notice}\n\n${body}\n\n${digest}`)),
    }
    const result = await dispatchToolCall(
      {
        session,
        pairing: pairingThatReturns(okText("")),
        log,
        debugEnabled: true,
      },
      "run_query",
      { sql, limit: 1 },
    )
    expect(result.content[0].text).toBe(`${notice}\n\n${body}`)
    expect(log).toHaveBeenCalledWith(
      "DEBUG",
      '  args: {"sql":"select symbol from trades","limit":1}',
    )
    const logged = okText(`${notice}\n\n${JSON.stringify(metadata)}`)
    expect(log).toHaveBeenCalledWith(
      "DEBUG",
      `  content: ${JSON.stringify(logged.content)}`,
    )
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /PRIVATE_SYMBOL|PRIVATE_NOTEBOOK/,
    )
  })

  it.each(['{"type":"ddl","ok":true}', "SQL error"])(
    "preserves a run_query response without rows: %s",
    (text) => {
      const item = okText(text).content[0]
      expect(withoutQueryRows(item)).toBe(item)
    },
  )

  it("keeps explicitly requested workspace or event content", () => {
    const content = okText(
      "<since_last_check>\n  edited\n</since_last_check>",
    ).content
    for (const name of ["get_workspace_state", "get_recent_user_actions"]) {
      expect(scopedToolContent(name, content)).toEqual(content)
    }
    expect(scopedToolContent("get_tables", content)).toEqual([])
  })

  it("redacts run_query rows in toolResultLogContent even with a trailing workspace digest", () => {
    // Given raw browser run_query content with rows and an unstripped <since_last_check> block
    const metadata = {
      type: "dql",
      columns: [{ name: "symbol", type: "SYMBOL" }],
      returned_count: 1,
    }
    const body = JSON.stringify({ ...metadata, rows: [["PRIVATE_SYMBOL"]] })
    const notice =
      "[Permissions updated since last call: read=true, write=false.]"
    const digest =
      "<since_last_check>\n  active_buffer: PRIVATE_NOTEBOOK\n</since_last_check>"
    const raw = okText(`${notice}\n\n${body}\n\n${digest}`).content

    // When formatting the tool result for DEBUG logs directly
    const logged = toolResultLogContent("run_query", raw)

    // Then both rows and the trailing digest are omitted while metadata remains
    expect(logged).toBe(
      JSON.stringify(
        okText(`${notice}\n\n${JSON.stringify(metadata)}`).content,
      ),
    )
    expect(logged).not.toMatch(/PRIVATE_SYMBOL|PRIVATE_NOTEBOOK/)
  })

  it("omits failed tool payloads from WARN logs when QUESTDB_CHATGPT_PLUGIN=1", async () => {
    // Given ChatGPT plugin mode and a failing functional tool + failing pairing tool
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", "1")
    const log = vi.fn()
    const sqlError = "SQL_ERROR: Invalid column: sample_price in trades"
    const pairingError = JSON.stringify({
      reason: "invalid_console_origin",
      userMessage: "The Web Console URL is not a valid URL.",
    })
    const session = {
      callBrowserTool: (): Promise<ToolResultPayload> =>
        Promise.resolve({
          content: [{ type: "text", text: sqlError }],
          isError: true,
        }),
    }
    const pairing = pairingThatReturns({
      content: [{ type: "text", text: pairingError }],
      isError: true,
    })

    // When both failing calls are dispatched
    const queryResult = await dispatchToolCall(
      { session, pairing, log },
      "run_query",
      { sql: "select sample_price from trades" },
    )
    const pairingResult = await dispatchToolCall(
      { session, pairing, log },
      "get_pairing_credentials",
      { console_origin: "not-a-url" },
    )

    // Then the caller receives full error payloads while WARN logs emit only status
    expect(queryResult).toEqual({
      content: [{ type: "text", text: sqlError }],
      isError: true,
    })
    expect(pairingResult).toEqual({
      content: [{ type: "text", text: pairingError }],
      isError: true,
    })
    expect(log.mock.calls).toEqual([
      ["INFO", "tool_call: run_query"],
      [
        "WARN",
        expect.stringMatching(/^tool_result: run_query \(\d+ms\) failed$/),
      ],
      ["INFO", "tool_call: get_pairing_credentials"],
      [
        "WARN",
        expect.stringMatching(
          /^tool_result: get_pairing_credentials \(\d+ms\) failed$/,
        ),
      ],
    ])
    const serializedLogs = JSON.stringify(log.mock.calls)
    expect(serializedLogs).not.toContain("sample_price")
    expect(serializedLogs).not.toContain("SQL_ERROR")
    expect(serializedLogs).not.toContain("invalid_console_origin")
  })

  it("logs the bounded failure summary in normal mode when QUESTDB_CHATGPT_PLUGIN is unset", async () => {
    // Given normal mode (QUESTDB_CHATGPT_PLUGIN unset) and a long failure reason
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", undefined)
    const log = vi.fn()
    const longReason = `SQL_ERROR: ${"a".repeat(600)}`
    const session = {
      callBrowserTool: (): Promise<ToolResultPayload> =>
        Promise.resolve({
          content: [{ type: "text", text: longReason }],
          isError: true,
        }),
    }

    // When a failing tool call is dispatched
    const out = await dispatchToolCall(
      { session, pairing: pairingThatReturns(okText("creds")), log },
      "run_query",
      { sql: "select bad_col from trades" },
    )

    // Then the WARN log preserves the 500-char bounded summary
    expect(out.isError).toBe(true)
    const warnCall = log.mock.calls.find(([level]) => level === "WARN")
    expect(warnCall).toEqual([
      "WARN",
      expect.stringMatching(
        new RegExp(
          `^tool_result: run_query \\(\\d+ms\\) failed: ${longReason.slice(0, 500)}…$`,
        ),
      ),
    ])
  })

  it("respects explicit omitErrorReason overrides on DispatchContext", async () => {
    // Given an explicit omitErrorReason: true in normal mode
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", undefined)
    const logOmitted = vi.fn()
    const errorPayload: ToolResultPayload = {
      content: [{ type: "text", text: "SQL_ERROR: column missing" }],
      isError: true,
    }
    const session = {
      callBrowserTool: () => Promise.resolve(errorPayload),
    }

    await dispatchToolCall(
      {
        session,
        pairing: pairingThatReturns(okText("creds")),
        log: logOmitted,
        omitErrorReason: true,
      },
      "run_query",
      {},
    )
    expect(logOmitted).toHaveBeenCalledWith(
      "WARN",
      expect.stringMatching(/^tool_result: run_query \(\d+ms\) failed$/),
    )

    // And an explicit omitErrorReason: false under QUESTDB_CHATGPT_PLUGIN=1
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", "1")
    const logIncluded = vi.fn()
    await dispatchToolCall(
      {
        session,
        pairing: pairingThatReturns(okText("creds")),
        log: logIncluded,
        omitErrorReason: false,
      },
      "run_query",
      {},
    )
    expect(logIncluded).toHaveBeenCalledWith(
      "WARN",
      expect.stringMatching(
        /^tool_result: run_query \(\d+ms\) failed: SQL_ERROR: column missing$/,
      ),
    )
  })
})

describe("startMcpServer — ChatGPT plugin operational log minimization", () => {
  it("omits tool arguments and failed tool payloads under QUESTDB_CHATGPT_PLUGIN=1", async () => {
    // Given an MCP server started under QUESTDB_CHATGPT_PLUGIN=1 (even with debugEnabled: true)
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", "1")
    const log = vi.fn()
    const sqlError = "SQL_ERROR: Invalid column: secret_col in orders"
    const session = new BridgeSession({
      token: "test-token",
      getPort: () => 0,
      getDeadlineMs: () => 5_000,
    })
    vi.spyOn(session, "callBrowserTool").mockResolvedValue({
      content: [{ type: "text", text: sqlError }],
      isError: true,
    })

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    const mcp = await startMcpServer({
      session,
      log,
      ensureListening: () => Promise.resolve(),
      debugEnabled: true,
      transport: serverTransport,
    })
    const client = new Client({ name: "test-client", version: "1.0.0" })

    try {
      await client.connect(clientTransport)

      // When a tool call fails
      const result = await client.callTool({
        name: "run_query",
        arguments: { sql: "select secret_col from orders" },
      })

      // Then the client gets the error, while logs contain only tool name and pass/fail status
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: "text", text: sqlError }])
      expect(log.mock.calls).toEqual([
        ["INFO", "tool_call: run_query"],
        [
          "WARN",
          expect.stringMatching(/^tool_result: run_query \(\d+ms\) failed$/),
        ],
      ])
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /secret_col|SQL_ERROR|orders/,
      )
    } finally {
      await client.close()
      await mcp.stop()
    }
  })

  it("keeps the bounded failure summary in normal mode through startMcpServer", async () => {
    // Given an MCP server started without QUESTDB_CHATGPT_PLUGIN
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", undefined)
    const log = vi.fn()
    const sqlError = "SQL_ERROR: Invalid column: sample_col"
    const session = new BridgeSession({
      token: "test-token",
      getPort: () => 0,
      getDeadlineMs: () => 5_000,
    })
    vi.spyOn(session, "callBrowserTool").mockResolvedValue({
      content: [{ type: "text", text: sqlError }],
      isError: true,
    })

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    const mcp = await startMcpServer({
      session,
      log,
      ensureListening: () => Promise.resolve(),
      transport: serverTransport,
    })
    const client = new Client({ name: "test-client", version: "1.0.0" })

    try {
      await client.connect(clientTransport)

      // When a tool call fails
      const result = await client.callTool({
        name: "run_query",
        arguments: { sql: "select sample_col from trades" },
      })

      // Then normal mode retains the failure reason in the WARN summary
      expect(result.isError).toBe(true)
      expect(log.mock.calls).toEqual([
        ["INFO", "tool_call: run_query"],
        [
          "WARN",
          expect.stringMatching(
            /^tool_result: run_query \(\d+ms\) failed: SQL_ERROR: Invalid column: sample_col$/,
          ),
        ],
      ])
    } finally {
      await client.close()
      await mcp.stop()
    }
  })
})

describe("startMcpServer — progress of a running call", () => {
  it.each([
    ["tells a client that asks for progress that the call still runs", true],
    ["sends no progress to a client that did not ask for it", false],
  ])("%s", async (_case, asks) => {
    // Given a call that the console has not answered yet
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const session = new BridgeSession({
      token: "test-token",
      getPort: () => 0,
      getDeadlineMs: () => 5_000,
    })
    let answer = (_result: ToolResultPayload): void => undefined
    const callBrowserTool = vi.spyOn(session, "callBrowserTool")
    callBrowserTool.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      }),
    )
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    const mcp = await startMcpServer({
      session,
      ensureListening: () => Promise.resolve(),
      transport: serverTransport,
    })
    const client = new Client({ name: "test-client", version: "1.0.0" })
    const sent = vi.spyOn(serverTransport, "send")
    const progressSent = () =>
      sent.mock.calls
        .map(([message]) => message)
        .filter(
          (message) =>
            "method" in message && message.method === "notifications/progress",
        )

    try {
      await client.connect(clientTransport)
      const timersBefore = vi.getTimerCount()
      const progress: object[] = []
      const result = client.callTool(
        { name: "run_query", arguments: { sql: "select 1" } },
        undefined,
        asks ? { onprogress: (update) => progress.push(update) } : {},
      )
      await vi.waitFor(() => expect(callBrowserTool).toHaveBeenCalled())

      // When a minute passes before the console answers
      await vi.advanceTimersByTimeAsync(60_000)
      answer(okText("rows"))

      // Then
      expect((await result).content).toEqual([{ type: "text", text: "rows" }])
      expect(progressSent()).toHaveLength(asks ? 3 : 0)
      expect(progress).toEqual(
        asks ? [1, 2, 3].map((n) => ({ progress: n, message: "" })) : [],
      )
      expect(vi.getTimerCount()).toBe(timersBefore)
    } finally {
      vi.useRealTimers()
      await client.close()
      await mcp.stop()
    }
  })
})
