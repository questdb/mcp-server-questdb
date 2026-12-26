import { request } from "node:http"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BUNDLED_FUNCTIONAL_TOOLS } from "../bundledTools.js"
import { BridgeSession } from "../bridgeSession.js"
import {
  AGENT_MODE_INSTRUCTIONS,
  AGENT_MODE_NOT_PAIRED_RECOVERY,
  type QuestdbMcpRoute,
  startQuestdbMcpHttpServer,
} from "../agent/questdbMcpHttpServer.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import type { AnyMessage, Log, ToolContent } from "../types.js"

const TOKEN = "mcp-test-token"
const ROUTE = "route-1"
const UNCLAIMED_ROUTE = "route-of-a-warm-session"

const servers: { stop: () => Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()))
})

const defaultRouteOf = (route: string): QuestdbMcpRoute | null =>
  route === ROUTE
    ? { conversationId: "conversation-1", toolsListed: false }
    : route === UNCLAIMED_ROUTE
      ? { conversationId: null, toolsListed: false }
      : null

const startServer = async (
  session = new BridgeSession({
    token: "browser-token",
    getPort: () => 1,
    consoleOrigin: "http://127.0.0.1:9000",
    getDeadlineMs: () => 1_000,
  }),
  log: Log = () => undefined,
  turnSignalFor: (conversationId: string) => AbortSignal | undefined = (id) =>
    id === "conversation-1" ? new AbortController().signal : undefined,
  routeOf: (route: string) => QuestdbMcpRoute | null = defaultRouteOf,
  onToolsListed?: () => void,
) => {
  session.attachAgentChannel({
    info: { id: "fake", label: "Fake Agent", cwd: "/tmp" },
    turnSignalFor,
    handleBrowserMessage: () => undefined,
    handleRejectedMessage: () => undefined,
    onBrowserAttached: () => undefined,
    onBrowserDetached: () => undefined,
    onPingSent: () => () => undefined,
  })
  const server = await startQuestdbMcpHttpServer({
    session,
    token: TOKEN,
    routeOf,
    onToolsListed,
    log,
  })
  servers.push(server)
  return server
}

const listTools = (
  url: string,
  headers: Record<string, string> = {},
  body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  }),
) =>
  fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...headers,
    },
    body,
  })

// The JSON-RPC answer, sent as JSON or as the only event of a stream.
const answerOf = async (response: Response): Promise<unknown> => {
  const body = await response.text()
  return JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body)
}

// fetch never sends a custom Host header, so a rebinding page is simulated
// with a raw request.
const statusWithHost = (url: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.once("error", reject)
    req.end()
  })

describe("questdb MCP HTTP server", () => {
  it("lists the console tools with review hints for the conversation's route", async () => {
    // Given
    const session = new BridgeSession({
      token: "browser-token",
      getPort: () => 1,
      consoleOrigin: "http://127.0.0.1:9000",
      getDeadlineMs: () => 1_000,
    })
    session.attachBrowser({
      send: () => true,
      close: () => undefined,
      terminate: () => undefined,
    })
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "browser-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: BUNDLED_FUNCTIONAL_TOOLS.map(
        ({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }),
      ),
      permissions: { grantSchemaAccess: true, read: true, write: false },
    })
    const onToolsListed = vi.fn()
    const server = await startServer(
      session,
      undefined,
      undefined,
      undefined,
      onToolsListed,
    )

    // When
    const response = await listTools(server.urlFor(ROUTE))

    // Then
    expect(response.status).toBe(200)
    expect(onToolsListed).toHaveBeenCalledOnce()
    const { result } = (await answerOf(response)) as {
      result: {
        tools: { name: string; annotations: Record<string, boolean> }[]
      }
    }
    const byName = new Map(
      result.tools.map((tool) => [tool.name, tool.annotations]),
    )
    expect(byName.size).toBe(BUNDLED_FUNCTIONAL_TOOLS.length)
    expect(byName.get("get_tables")).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    })
    expect(byName.get("run_query")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    })
    expect(byName.get("apply_notebook_state")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    })
    for (const tool of BUNDLED_FUNCTIONAL_TOOLS) {
      expect(byName.get(tool.name), tool.name).toEqual(tool.annotations)
    }
    expect(byName.get("get_cell_image")).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    })
    expect(byName.get("archive_tab")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    })
    expect(byName.get("delete_tab")).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    })
  })

  it("serves a warm session's route before a conversation claims it", async () => {
    // Given
    const server = await startServer()

    // When
    const response = await listTools(server.urlFor(UNCLAIMED_ROUTE))

    // Then discovery includes the chat-only tool the first Fix query needs.
    expect(response.status).toBe(200)
    const { result } = (await answerOf(response)) as {
      result: { tools: { name: string }[] }
    }
    expect(result.tools.map(({ name }) => name).sort()).toEqual(
      [
        ...BUNDLED_FUNCTIONAL_TOOLS.map(({ name }) => name),
        "suggest_query",
      ].sort(),
    )
    expect(
      BUNDLED_FUNCTIONAL_TOOLS.some((t) => t.name === "suggest_query"),
    ).toBe(false)
  })

  it("refuses an unknown route, a wrong token, a foreign host name and an oversized body", async () => {
    // Given
    const server = await startServer()
    const url = server.urlFor(ROUTE)

    // When
    const unknownRoute = await listTools(server.urlFor("someone-else"))
    const wrongToken = await listTools(url, { authorization: "Bearer nope" })
    const foreignHost = await statusWithHost(url, "evil.example")
    const oversized = await listTools(url, {}, "x".repeat(5 * 1024 * 1024))

    // Then
    expect(unknownRoute.status).toBe(404)
    expect(wrongToken.status).toBe(401)
    expect(foreignHost).toBe(403)
    expect(oversized.status).toBe(413)
  })

  it("authenticates before looking up /mcp/ routes while keeping non-/mcp/ paths 404", async () => {
    // Given
    const routeOf = vi.fn(defaultRouteOf)
    const server = await startServer(undefined, undefined, undefined, routeOf)
    const activeUrl = server.urlFor(ROUTE)
    const unknownUrl = server.urlFor("unknown-route")
    const outsideUrl = new URL(
      "/.well-known/oauth-protected-resource",
      activeUrl,
    ).href

    // When
    const missingAuthActive = await fetch(activeUrl, { method: "POST" })
    const missingAuthUnknown = await fetch(unknownUrl, { method: "POST" })
    const wrongAuthActive = await listTools(activeUrl, {
      authorization: "Bearer wrong-token",
    })
    const wrongAuthUnknown = await listTools(unknownUrl, {
      authorization: "Bearer wrong-token",
    })
    const outsidePrefix = await fetch(outsideUrl)

    // Then unauthenticated /mcp/ requests all fail with 401 before route lookup,
    // while requests outside /mcp/ still return 404.
    expect(missingAuthActive.status).toBe(401)
    expect(missingAuthUnknown.status).toBe(401)
    expect(wrongAuthActive.status).toBe(401)
    expect(wrongAuthUnknown.status).toBe(401)
    expect(outsidePrefix.status).toBe(404)
    expect(routeOf).not.toHaveBeenCalled()

    // And an authenticated unknown route still returns 404 after route lookup.
    const authedUnknown = await listTools(unknownUrl)
    expect(authedUnknown.status).toBe(404)
    expect(routeOf).toHaveBeenCalledTimes(1)
    expect(routeOf).toHaveBeenCalledWith("unknown-route")
  })

  it("returns 401 without logging an error when a non-ASCII bearer token matches UTF-16 length", async () => {
    // Given
    const errors: string[] = []
    const server = await startServer(undefined, (level, ...args) => {
      if (level === "ERROR") errors.push(args.join(" "))
    })
    const nonAsciiToken = "\u00e9".repeat(TOKEN.length)
    expect(nonAsciiToken.length).toBe(TOKEN.length)
    expect(Buffer.byteLength(nonAsciiToken, "utf8")).not.toBe(
      Buffer.byteLength(TOKEN, "utf8"),
    )

    // When
    const response = await listTools(server.urlFor(ROUTE), {
      authorization: `Bearer ${nonAsciiToken}`,
    })

    // Then
    expect(response.status).toBe(401)
    expect(errors).toEqual([])
  })

  it("names the conversation of its route on the tool calls it forwards", async () => {
    // Given a paired console
    const session = new BridgeSession({
      token: "browser-token",
      getPort: () => 1,
      consoleOrigin: "http://127.0.0.1:9000",
      getDeadlineMs: () => 5_000,
    })
    const sent: AnyMessage[] = []
    session.attachBrowser({
      send: (msg) => {
        sent.push(msg)
        if (msg.type === "tool_call") {
          setImmediate(() =>
            session.handleMessage({
              v: MCP_BRIDGE_VERSION,
              type: "tool_result",
              requestId: msg.requestId,
              content: [{ type: "text", text: "tables" }],
            }),
          )
        }
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    })
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "browser-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [
        {
          name: "get_tables",
          description: "x",
          inputSchema: { type: "object" },
        },
      ],
      permissions: { grantSchemaAccess: true, read: true, write: true },
    })
    const server = await startServer(session)

    // When the agent calls a tool on the conversation's route
    const response = await callTool(server.urlFor(ROUTE), "get_tables")

    // Then the console learns which conversation called it
    expect(await answerOf(response)).toMatchObject({
      result: { content: [{ type: "text", text: "tables" }], isError: false },
    })
    expect(sent.find((msg) => msg.type === "tool_call")).toMatchObject({
      name: "get_tables",
      conversationId: "conversation-1",
    })
  })

  it("returns a chart's picture to the agent and logs its size, not its base64", async () => {
    // Given a paired console that answers get_cell_image with a PNG
    const content: ToolContent[] = [
      { type: "text", text: "Chart image" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
    ]
    const session = new BridgeSession({
      token: "browser-token",
      getPort: () => 1,
      consoleOrigin: "http://127.0.0.1:9000",
      getDeadlineMs: () => 5_000,
    })
    const sent: AnyMessage[] = []
    session.attachBrowser({
      send: (msg) => {
        sent.push(msg)
        if (msg.type === "tool_call") {
          setImmediate(() =>
            session.handleMessage({
              v: MCP_BRIDGE_VERSION,
              type: "tool_result",
              requestId: msg.requestId,
              content,
            }),
          )
        }
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    })
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "browser-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [
        {
          name: "get_cell_image",
          description: "x",
          inputSchema: { type: "object" },
        },
      ],
      permissions: { grantSchemaAccess: true, read: true, write: true },
    })
    const lines: string[] = []
    const server = await startServer(session, (level, ...args) => {
      lines.push(`${level} ${args.join(" ")}`)
    })

    // When the agent asks for the picture on the conversation's route
    const response = await callTool(server.urlFor(ROUTE), "get_cell_image")

    // Then the agent gets the picture, and the log only its size
    expect(await answerOf(response)).toMatchObject({
      result: { content, isError: false },
    })
    expect(sent.find((msg) => msg.type === "tool_call")).toMatchObject({
      name: "get_cell_image",
      conversationId: "conversation-1",
    })
    expect(lines).toContain(
      `DEBUG   content: ${JSON.stringify([content[0], { type: "image", mimeType: "image/png", base64Chars: 12 }])}`,
    )
    expect(lines.join("\n")).not.toContain("iVBORw0KGgo=")
  })

  it("tells an agent to wait for the console, not to pair, while the console is away", async () => {
    // Given an agent mode session with no console
    const server = await startServer(
      new BridgeSession({
        token: "browser-token",
        getPort: () => 1,
        consoleOrigin: "http://127.0.0.1:9000",
        getDeadlineMs: () => 1_000,
        notPairedRecovery: AGENT_MODE_NOT_PAIRED_RECOVERY,
      }),
    )

    // When the agent lists the tools and calls one
    const listed = (await answerOf(await listTools(server.urlFor(ROUTE)))) as {
      result: { tools: { name: string }[] }
    }
    const called = (await answerOf(
      await callTool(server.urlFor(ROUTE), "get_tables"),
    )) as { result: { content: { text: string }[]; isError: boolean } }

    // Then the error names no tool the agent does not have
    const names = listed.result.tools.map((tool) => tool.name)
    const text = called.result.content[0].text
    expect(called.result.isError).toBe(true)
    expect(text).toMatch(/^BRIDGE_NOT_PAIRED: /)
    for (const tool of text.match(/`([a-z_]+)`/g) ?? []) {
      expect(names).toContain(tool.slice(1, -1))
    }
    expect(text).not.toMatch(/get_pairing_credentials|wait_for_pairing/)
  })

  it("rejects tools/call on unclaimed, idle or aborted routes without calling the browser while keeping tools/list working", async () => {
    // Given a paired console whose turn signal can be toggled
    const session = new BridgeSession({
      token: "browser-token",
      getPort: () => 1,
      consoleOrigin: "http://127.0.0.1:9000",
      getDeadlineMs: () => 5_000,
    })
    const sent: AnyMessage[] = []
    session.attachBrowser({
      send: (msg) => {
        sent.push(msg)
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    })
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "browser-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [
        {
          name: "delete_tab",
          description: "x",
          inputSchema: { type: "object" },
        },
      ],
      permissions: { grantSchemaAccess: true, read: true, write: true },
    })
    const callSpy = vi.spyOn(session, "callBrowserTool")
    let turnSignal: AbortSignal | undefined = undefined
    const server = await startServer(
      session,
      () => undefined,
      () => turnSignal,
    )

    // When tools/list and tools/call run on an unclaimed warm route, an idle route, and an aborted turn
    const listedWarm = await listTools(server.urlFor(UNCLAIMED_ROUTE))
    const warmCall = (await answerOf(
      await callTool(server.urlFor(UNCLAIMED_ROUTE), "delete_tab"),
    )) as { result: { content: { text: string }[]; isError: boolean } }
    const idleCall = (await answerOf(
      await callTool(server.urlFor(ROUTE), "delete_tab"),
    )) as { result: { content: { text: string }[]; isError: boolean } }
    turnSignal = AbortSignal.abort()
    const abortedCall = (await answerOf(
      await callTool(server.urlFor(ROUTE), "delete_tab"),
    )) as { result: { content: { text: string }[]; isError: boolean } }

    // Then tools/list still succeeds on the warm route, and every tools/call fails closed
    expect(listedWarm.status).toBe(200)
    expect(warmCall.result.isError).toBe(true)
    expect(idleCall.result.isError).toBe(true)
    expect(abortedCall.result.isError).toBe(true)
    expect(warmCall.result.content[0].text).toMatch(/^CANCELLED: /)
    expect(idleCall.result.content[0].text).toMatch(/^CANCELLED: /)
    expect(abortedCall.result.content[0].text).toMatch(/^CANCELLED: /)
    expect(callSpy).not.toHaveBeenCalled()
    expect(sent.some((msg) => msg.type === "tool_call")).toBe(false)
  })

  it.each([
    [
      "appended to error text",
      "run_query",
      [
        {
          type: "text" as const,
          text: "SQL error: column not found\n\n<since_last_check>\n  active_buffer: PRIVATE_NOTEBOOK\n  closed_tab: SECRET_BOARD\n</since_last_check>",
        },
      ],
      "SQL error: column not found",
    ],
    [
      "separate trailing content item",
      "update_cell",
      [
        { type: "text" as const, text: "STATE_NOT_FETCHED" },
        {
          type: "text" as const,
          text: "<since_last_check>\n  active_buffer: PRIVATE_NOTEBOOK\n  closed_tab: SECRET_BOARD\n</since_last_check>",
        },
      ],
      "STATE_NOT_FETCHED",
    ],
  ])(
    "strips <since_last_check> from WARN and DEBUG error logs while returning it to the agent (%s)",
    async (_case, toolName, content, expectedReason) => {
      // Given a paired console returning an error tool_result with <since_last_check>
      const session = new BridgeSession({
        token: "browser-token",
        getPort: () => 1,
        consoleOrigin: "http://127.0.0.1:9000",
        getDeadlineMs: () => 5_000,
      })
      session.attachBrowser({
        send: (msg) => {
          if (msg.type === "tool_call") {
            setImmediate(() =>
              session.handleMessage({
                v: MCP_BRIDGE_VERSION,
                type: "tool_result",
                requestId: msg.requestId,
                content,
                isError: true,
              }),
            )
          }
          return true
        },
        close: () => undefined,
        terminate: () => undefined,
      })
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "hello",
        token: "browser-token",
        userAgent: "test",
        expectedBridgeVersion: MCP_BRIDGE_VERSION,
        consoleOrigin: "http://127.0.0.1:9000",
        tools: [
          {
            name: toolName,
            description: "x",
            inputSchema: { type: "object" },
          },
        ],
        permissions: { grantSchemaAccess: true, read: true, write: true },
      })
      const entries: { level: string; message: string }[] = []
      const server = await startServer(session, (level, ...args) => {
        entries.push({ level, message: args.join(" ") })
      })

      // When the agent invokes the failing tool
      const response = await callTool(server.urlFor(ROUTE), toolName)

      // Then the HTTP response preserves the full content including <since_last_check>
      expect(await answerOf(response)).toMatchObject({
        result: { content, isError: true },
      })

      // And WARN logs record the tool error without <since_last_check> workspace metadata
      const warnLines = entries
        .filter((entry) => entry.level === "WARN")
        .map((entry) => entry.message)
      expect(warnLines).toHaveLength(1)
      expect(warnLines[0]).toContain(`agent tool_result: ${toolName}`)
      expect(warnLines[0]).toContain(`failed: ${expectedReason}`)
      for (const entry of entries) {
        expect(entry.message).not.toMatch(
          /<since_last_check>|PRIVATE_NOTEBOOK|SECRET_BOARD/,
        )
      }
    },
  )

  it("instructs agents to save reply images inside the workspace or $TMPDIR", async () => {
    // Given an initialized agent MCP server
    const server = await startServer()

    // When the agent initializes the MCP session
    const response = await listTools(
      server.urlFor(ROUTE),
      {},
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test-agent", version: "1.0.0" },
        },
      }),
    )

    // Then the instructions tell the agent to save images inside workspace (cwd) or $TMPDIR
    expect(response.status).toBe(200)
    const { result } = (await answerOf(response)) as {
      result: { instructions: string }
    }
    expect(result.instructions).toBe(AGENT_MODE_INSTRUCTIONS)
    expect(AGENT_MODE_INSTRUCTIONS).toContain("![Price chart](price-chart.png)")
    expect(AGENT_MODE_INSTRUCTIONS).toContain("workspace (cwd)")
    expect(AGENT_MODE_INSTRUCTIONS).toContain("$TMPDIR")
    expect(AGENT_MODE_INSTRUCTIONS).toMatch(
      /Only\s+images inside your workspace or the system temp directory can be\s+displayed/,
    )
    expect(AGENT_MODE_INSTRUCTIONS).not.toContain("/tmp/price-chart.png")
  })
})

const callTool = (
  url: string,
  name: string,
  headers: Record<string, string> = {},
) =>
  listTools(
    url,
    headers,
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: {} },
    }),
  )

describe("a tool call that takes long", () => {
  const ROUTES = ["route-a", "route-b"]

  // A paired console that answers only when the test tells it to.
  const startConsole = async () => {
    const session = new BridgeSession({
      token: "browser-token",
      getPort: () => 1,
      consoleOrigin: "http://127.0.0.1:9000",
      getDeadlineMs: () => 300_000,
    })
    const sent: AnyMessage[] = []
    const conn = {
      send: (msg: AnyMessage) => {
        sent.push(msg)
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    }
    session.attachBrowser(conn)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "browser-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [
        {
          name: "run_query",
          description: "x",
          inputSchema: { type: "object" },
        },
      ],
      permissions: { grantSchemaAccess: true, read: true, write: true },
    })
    const turn = new AbortController()
    const server = await startServer(
      session,
      undefined,
      () => turn.signal,
      (route) =>
        ROUTES.includes(route)
          ? { conversationId: route, toolsListed: false }
          : null,
    )
    servers.push({
      stop: () => Promise.resolve(session.handleSocketClose(conn)),
    })
    const calls = () => sent.filter((msg) => msg.type === "tool_call")
    return {
      server,
      calls,
      cancelled: () =>
        sent.flatMap((msg) => (msg.type === "cancel" ? [msg.requestId] : [])),
      waitForCalls: (count: number) =>
        vi.waitFor(() => expect(calls()).toHaveLength(count)),
      answer: (index: number, text: string) =>
        session.handleMessage({
          v: MCP_BRIDGE_VERSION,
          type: "tool_result",
          requestId: calls()[index].requestId,
          content: [{ type: "text", text }],
        }),
    }
  }

  const connectAgent = async (url: string) => {
    const client = new Client({ name: "agent", version: "1" })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
      }),
    )
    servers.push({ stop: () => client.close() })
    return client
  }

  const runQuery = (
    client: Client,
    options: Parameters<Client["callTool"]>[2] = {},
  ) =>
    client
      .callTool({ name: "run_query", arguments: {} }, undefined, options)
      .then(
        ({ content }) => (content as { text: string }[])[0].text,
        (err: Error) => `error: ${err.message}`,
      )

  const post = (url: string, message: object, signal?: AbortSignal) =>
    fetch(url, {
      method: "POST",
      signal,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(message),
    })
  const callMessage = (id: number | string) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "run_query", arguments: {} },
  })
  const cancelMessage = (requestId: number | string) => ({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId },
  })

  it("starts its answer before the console has the result", async () => {
    // Given
    const { server, waitForCalls, answer } = await startConsole()

    // When the console has not answered yet
    const response = await callTool(server.urlFor("route-a"), "run_query")

    // Then the agent already sees that the answer started
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    await waitForCalls(1)
    answer(0, "rows")
    expect(await answerOf(response)).toMatchObject({
      result: { content: [{ type: "text", text: "rows" }] },
    })
  })

  it.each(["application/json", "*/*"])(
    "answers with JSON when the client accepts %s",
    async (accept) => {
      // Given
      const { server, waitForCalls, answer } = await startConsole()

      // When
      const pending = callTool(server.urlFor("route-a"), "run_query", {
        accept,
      })
      await waitForCalls(1)
      answer(0, "rows")

      // Then
      const response = await pending
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("application/json")
      expect(await response.json()).toMatchObject({
        result: { content: [{ type: "text", text: "rows" }] },
      })
    },
  )

  it("tells the agent that the call still runs, and stops when it ends", async () => {
    // Given an agent that waits longer while a call reports progress
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      const { server, waitForCalls, answer } = await startConsole()
      const client = await connectAgent(server.urlFor("route-a"))
      const timersBefore = vi.getTimerCount()
      const progress: object[] = []
      const onprogress = (update: object) => progress.push(update)
      const result = runQuery(client, { onprogress })
      await waitForCalls(1)

      // When
      vi.advanceTimersByTime(20_000)
      await vi.waitFor(() => expect(progress).toHaveLength(1))
      vi.advanceTimersByTime(20_000)
      await vi.waitFor(() => expect(progress).toHaveLength(2))
      answer(0, "rows")

      // Then
      expect(await result).toBe("rows")
      // Pi shows the message as the output of the call, and shows a text of its
      // own when there is no message.
      expect(progress).toEqual([
        { progress: 1, message: "" },
        { progress: 2, message: "" },
      ])
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(timersBefore))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ["is stopped by its agent", {}],
    ["runs into the time limit of its agent", { timeout: 200 }],
  ])("stops only the call that %s", async (_case, options) => {
    // Given two conversations whose agents number their requests alike
    const { server, calls, cancelled, waitForCalls, answer } =
      await startConsole()
    const agentA = await connectAgent(server.urlFor("route-a"))
    const agentB = await connectAgent(server.urlFor("route-b"))
    const caller = new AbortController()
    const results = [runQuery(agentA, { signal: caller.signal, ...options })]
    await waitForCalls(1)
    results.push(runQuery(agentB))
    await waitForCalls(2)
    results.push(runQuery(agentA))
    await waitForCalls(3)

    // When
    if (!("timeout" in options)) caller.abort("stopped")

    // Then the console stops that statement, and the others get their results
    expect(await results[0]).toMatch(/^error: /)
    await vi.waitFor(() => expect(cancelled()).toHaveLength(1))
    answer(1, "rows of b")
    answer(2, "more rows of a")
    expect(await results[1]).toBe("rows of b")
    expect(await results[2]).toBe("more rows of a")
    expect(cancelled()).toEqual([calls()[0].requestId])
  })

  it.each([
    ["its agent closes the connection", "connection"],
    ["the server stops", "server"],
  ])("is stopped when %s", async (_case, closed) => {
    // Given
    const { server, calls, cancelled, waitForCalls } = await startConsole()
    const connection = new AbortController()
    const response = await post(
      server.urlFor("route-a"),
      callMessage(1),
      connection.signal,
    )
    const body = response.text().catch(() => "closed")
    await waitForCalls(1)

    // When
    if (closed === "connection") connection.abort()
    else await server.stop()

    // Then
    expect(await body).toBe("closed")
    await vi.waitFor(() => expect(cancelled()).toEqual([calls()[0].requestId]))
  })

  it("goes on when its agent only reconnects its own event stream", async () => {
    // Given
    const { server, cancelled, waitForCalls, answer } = await startConsole()
    const url = server.urlFor("route-a")
    const response = await post(url, callMessage(1))
    await waitForCalls(1)

    // When
    const stream = await fetch(url, {
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: "text/event-stream",
        "last-event-id": "1",
      },
    })

    // Then
    expect(stream.status).toBe(405)
    answer(0, "rows")
    expect(await answerOf(response)).toMatchObject({
      result: { content: [{ type: "text", text: "rows" }] },
    })
    expect(cancelled()).toEqual([])
  })

  it("goes on when a cancellation does not say which call it means", async () => {
    // Given two clients of one conversation that use the same request ID
    const { server, calls, cancelled, waitForCalls, answer } =
      await startConsole()
    const url = server.urlFor("route-a")
    const responses = [await post(url, callMessage(0))]
    await waitForCalls(1)
    responses.push(await post(url, callMessage(0)))
    await waitForCalls(2)

    // When the ID names both calls, no call, or a call by another type of ID
    for (const requestId of [0, 7, "0"])
      expect((await post(url, cancelMessage(requestId))).status).toBe(202)

    // Then both go on, and once one has ended, the ID names the other
    answer(0, "rows")
    expect(await answerOf(responses[0])).toMatchObject({
      result: { content: [{ type: "text", text: "rows" }] },
    })
    expect(cancelled()).toEqual([])
    await post(url, cancelMessage(0))
    await vi.waitFor(() => expect(cancelled()).toEqual([calls()[1].requestId]))
    expect(await answerOf(responses[1])).toMatchObject({
      result: { isError: true },
    })
  })
})
