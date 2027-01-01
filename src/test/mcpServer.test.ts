import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BridgeSession } from "../bridgeSession.js"
import { dispatchToolCall, startMcpServer } from "../mcpServer.js"
import {
  safePairingCredentialsSummary,
  scopedToolContent,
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
  it("keeps paired/consoleOrigin/permissions but drops token, wsUrl, deepLink and userMessage", () => {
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
          userMessage: `Address: ${wsUrl}, Key: ${token}`,
        }),
      },
    ]

    const summary = safePairingCredentialsSummary(content)

    expect(summary).not.toBeNull()
    // The whole point: secrets must never appear in the loggable summary.
    expect(summary).not.toContain(token)
    expect(summary).not.toContain(wsUrl)
    expect(summary).not.toContain("deepLink")
    expect(summary).not.toContain("userMessage")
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

  it("redacts sensitive variable arguments and values in DEBUG logs without mutating forwarded calls or responses", async () => {
    // Given an apply_global_variables call and a get_notebook_state response with sensitive variable values
    const log = vi.fn<Log>()
    const applyArgs = {
      expected_revision: 1,
      time_range: null,
      variables: [
        { name: "sym", kind: "text", value: "'SECRET_WRITE'", selected: null },
        {
          name: "region",
          kind: "list",
          value: null,
          selected: [{ value: "'SECRET_PICK'", label: "Secret" }],
        },
      ],
    }
    const statePayload = JSON.stringify({
      buffer_id: 1,
      current_variable_values: { sym: "'SECRET_LOCAL'" },
      current_global_variable_values: { region: "'SECRET_GLOBAL'" },
      variable_values: [{ name: "region", count: 4, fetched_at: 1_700_000_000 }],
    })
    const callBrowserTool = vi
      .fn<
        (
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal,
        ) => Promise<ToolResultPayload>
      >()
      .mockResolvedValueOnce(okText('{"applied":true,"revision":2}'))
      .mockResolvedValueOnce(okText(statePayload))

    // When both tools are dispatched with debugEnabled
    await dispatchToolCall(
      {
        session: { callBrowserTool },
        pairing: pairingThatReturns(okText("")),
        log,
        debugEnabled: true,
      },
      "apply_global_variables",
      applyArgs,
    )
    const stateResult = await dispatchToolCall(
      {
        session: { callBrowserTool },
        pairing: pairingThatReturns(okText("")),
        log,
        debugEnabled: true,
      },
      "get_notebook_state",
      { buffer_id: 1 },
    )

    // Then the browser received unredacted args, the caller received unredacted content, and DEBUG logs redacted both
    expect(callBrowserTool).toHaveBeenNthCalledWith(
      1,
      "apply_global_variables",
      applyArgs,
      undefined,
    )
    expect(stateResult.content).toEqual([{ type: "text", text: statePayload }])
    const debugText = log.mock.calls
      .filter(([level]) => level === "DEBUG")
      .map(([, msg]) => String(msg))
      .join("\n")
    expect(debugText).not.toMatch(
      /SECRET_WRITE|SECRET_PICK|SECRET_LOCAL|SECRET_GLOBAL/,
    )
    expect(debugText).toContain('"value":"[redacted]"')
    expect(debugText).toContain('"selected":"[redacted]"')
    expect(debugText).toContain('\\"current_variable_values\\":\\"[redacted]\\"')
    expect(debugText).toContain(
      '\\"current_global_variable_values\\":\\"[redacted]\\"',
    )
    expect(debugText).toContain('\\"count\\":4')
  })
})

describe("startMcpServer — ChatGPT plugin operational log minimization", () => {
  const sqlError = "SQL_ERROR: Invalid column: secret_col in orders"

  it.each([
    [
      "omits tool arguments and failed tool payloads under QUESTDB_CHATGPT_PLUGIN=1",
      "1",
      ["INFO tool_call: run_query", "WARN tool_result: run_query (ms) failed"],
    ],
    [
      "logs them in normal mode",
      undefined,
      [
        "INFO tool_call: run_query",
        'DEBUG   args: {"sql":"select secret_col from orders"}',
        `WARN tool_result: run_query (ms) failed: ${sqlError}`,
        `DEBUG   content: [{"type":"text","text":"${sqlError}"}]`,
      ],
    ],
  ])("%s", async (_case, plugin, logged) => {
    // Given an MCP server with debug logs, and a query that fails
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", plugin)
    const log = vi.fn<Log>()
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

      // When the client runs it
      const result = await client.callTool({
        name: "run_query",
        arguments: { sql: "select secret_col from orders" },
      })

      // Then the client gets the error, and the log what its mode allows
      expect(result.isError).toBe(true)
      expect(result.content).toEqual([{ type: "text", text: sqlError }])
      expect(
        log.mock.calls.map((call) =>
          call.join(" ").replace(/\(\d+ms\)/, "(ms)"),
        ),
      ).toEqual(logged)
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
