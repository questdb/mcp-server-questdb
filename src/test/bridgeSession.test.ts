import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BridgeSession,
  mcpClientNameOf,
  type BrowserConn,
  type BridgeSessionConfig,
} from "../bridgeSession.js"
import type {
  AgentPromptMessage,
  AgentResume,
  AgentState,
  AgentStatusMessage,
} from "../agentProtocol.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import {
  CONSOLE_AGENT_CHAT_WAIT_MS,
  watchConsoleAgentChat,
} from "../agent/connect.js"
import { describeAgentError } from "../agent/agentErrors.js"
import type { AgentToolsState, LastMessage } from "../agent/agentChat.js"
import { WebSocket } from "ws"
import { createBrowserConn } from "../wsServer.js"
import {
  BUNDLED_CHAT_TOOLS,
  BUNDLED_FUNCTIONAL_TOOLS,
} from "../bundledTools.js"
import { toolDeadlineMs } from "../toolDeadlines.js"
import {
  WS_CLOSE_CODES,
  type AnyMessage,
  type MCPPermissions,
  type ToolSchema,
} from "../types.js"

const grantedPermissions: MCPPermissions = {
  grantSchemaAccess: true,
  read: true,
  write: true,
}

const helloTools: ToolSchema[] = [
  { name: "list_cells", description: "x", inputSchema: { type: "object" } },
  { name: "add_cell", description: "x", inputSchema: { type: "object" } },
]

const makeFakeBrowser = () => {
  const sent: AnyMessage[] = []
  let closed: { code: number; reason: string } | null = null
  let terminated = false
  const conn: BrowserConn = {
    send: (msg) => {
      sent.push(msg)
      return true
    },
    close: (code, reason) => {
      closed = { code, reason }
    },
    terminate: () => {
      terminated = true
    },
  }
  return {
    conn,
    sent,
    get closed() {
      return closed
    },
    get terminated() {
      return terminated
    },
  }
}

const makeSession = (
  override: Partial<BridgeSessionConfig> = {},
): { session: BridgeSession } => {
  const session = new BridgeSession({
    token: "the-token",
    getPort: () => 57123,
    consoleOrigin: "http://127.0.0.1:9000",
    getDeadlineMs: (n) => (n === "run_cell" ? 300_000 : 15_000),
    ...override,
  })
  return { session }
}

const sendHello = (
  session: BridgeSession,
  token = "the-token",
  tools = helloTools,
  permissions: MCPPermissions = grantedPermissions,
  expectedBridgeVersion: string = MCP_BRIDGE_VERSION,
  agentResume?: AgentResume,
) => {
  session.handleMessage({
    v: expectedBridgeVersion,
    type: "hello",
    token,
    userAgent: "test",
    expectedBridgeVersion,
    consoleOrigin: "http://127.0.0.1:9000",
    tools,
    permissions,
    agentResume,
  })
}

const getSessionId = (session: BridgeSession): string => {
  const snap = session.getPairingSnapshot()
  if (!snap.paired) throw new Error("expected paired")
  return snap.sessionId
}

afterEach(() => {
  vi.useRealTimers()
})

describe("BridgeSession — pairing handshake", () => {
  it("accepts hello with valid token and transitions to S1", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    expect(session.attachBrowser(browser.conn)).toBe("accepted")
    sendHello(session)
    expect(session.getState()).toBe("S1")
    const ack = browser.sent[0]
    expect(ack.type).toBe("hello_ack")
    if (ack.type === "hello_ack") {
      expect(ack.seenToolCount).toBe(2)
    }
  })

  it("mirrors hello.permissions into the pairing snapshot for relay to the MCP client", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", helloTools, {
      grantSchemaAccess: true,
      read: true,
      write: false,
    })
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    expect(snap.permissions).toEqual({
      grantSchemaAccess: true,
      read: true,
      write: false,
    })
  })

  it("updates the mirrored permissions when a fresh hello arrives on a new session", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions)
    expect(session.getPairingSnapshot()).toMatchObject({
      permissions: grantedPermissions,
    })

    session.handleSocketClose(a.conn)
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn)
    sendHello(session, "the-token", helloTools, {
      grantSchemaAccess: false,
      read: false,
      write: false,
    })
    expect(session.getPairingSnapshot()).toMatchObject({
      permissions: { grantSchemaAccess: false, read: false, write: false },
    })
  })

  it("denies all permissions when hello.permissions is missing", () => {
    // Given a session awaiting a hello
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)

    // When the hello omits permissions entirely
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "the-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: helloTools,
    } as unknown as Parameters<BridgeSession["handleMessage"]>[0])

    // Then it pairs but grants nothing
    expect(session.getState()).toBe("S1")
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    expect(snap.permissions).toEqual({
      grantSchemaAccess: false,
      read: false,
      write: false,
    })
  })

  it("denies all permissions when hello.permissions is ill-typed", () => {
    // Given a session awaiting a hello
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)

    // When the hello carries non-boolean permissions
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "the-token",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: helloTools,
      permissions: { grantSchemaAccess: 1, read: "yes", write: 1 },
    } as unknown as Parameters<BridgeSession["handleMessage"]>[0])

    // Then it grants nothing
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    expect(snap.permissions).toEqual({
      grantSchemaAccess: false,
      read: false,
      write: false,
    })
  })

  it("rejects hello with wrong token via 4002 close", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "wrong-token")
    expect(browser.closed).toEqual({
      code: WS_CLOSE_CODES.token_invalid,
      reason: "token_mismatch",
    })
  })

  it("ignores a pipelined good-token hello after a bad-token close (no auth retry on the same conn)", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "wrong-token")
    expect(browser.closed?.code).toBe(WS_CLOSE_CODES.token_invalid)
    sendHello(session)
    expect(session.getState()).toBe("S0")
    expect(session.getPairingSnapshot().paired).toBe(false)
    session.handleSocketClose(browser.conn)
    expect(session.getState()).toBe("S0")
  })

  it("rejects a duplicate hello while in S1 with protocol_violation", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    expect(session.getState()).toBe("S1")
    sendHello(session)
    expect(browser.closed?.code).toBe(WS_CLOSE_CODES.protocol_violation)
    expect(browser.closed?.reason).toBe("duplicate_hello")
  })

  it("rejects a second browser while paired with 'superseded'", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const b = makeFakeBrowser()
    expect(session.attachBrowser(b.conn)).toBe("superseded")
  })

  it("supersedes a second browser that presents a wrong or absent sessionId", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const b = makeFakeBrowser()
    expect(session.attachBrowser(b.conn, "not-the-session")).toBe("superseded")
    expect(session.attachBrowser(b.conn, undefined)).toBe("superseded")
    expect(a.terminated).toBe(false)
  })

  it("lets a reconnect with the issued sessionId take over the slot before the stale socket closes", async () => {
    const { session } = makeSession({ getDeadlineMs: () => null })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    const sessionId = snap.sessionId

    const result = session.callBrowserTool("list_cells", {})
    const call = a.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }

    // The stale socket is dead but its close has not fired yet — the reconnect
    // arrives while `this.browser` still points at it.
    const b = makeFakeBrowser()
    expect(session.attachBrowser(b.conn, sessionId)).toBe("accepted")
    expect(a.terminated).toBe(true)

    sendHello(session)
    expect(session.getState()).toBe("S1")
    expect(b.sent.some((m) => m.type === "hello_ack")).toBe(true)
    const after = session.getPairingSnapshot()
    if (!after.paired) throw new Error("expected paired after takeover")
    expect(after.sessionId).toBe(sessionId)

    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("ok")
  })

  it("rejects malformed hello.tools without crashing", () => {
    for (const badTools of [
      null,
      "not-an-array",
      [null],
      [{ description: "missing name" }],
      [{ name: 42 }],
    ] as unknown[]) {
      const { session } = makeSession()
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      expect(() =>
        session.handleMessage({
          v: MCP_BRIDGE_VERSION,
          type: "hello",
          token: "the-token",
          userAgent: "test",
          expectedBridgeVersion: MCP_BRIDGE_VERSION,
          consoleOrigin: "http://127.0.0.1:9000",
          tools: badTools,
          permissions: { read: true, write: true },
        } as unknown as Parameters<typeof session.handleMessage>[0]),
      ).not.toThrow()
      expect(browser.closed?.code).toBe(WS_CLOSE_CODES.protocol_violation)
      expect(browser.closed?.reason).toBe("malformed_hello_tools")
      expect(session.getState()).toBe("S0")
    }
  })

  it("times out hello and closes with 4005 protocol_violation", () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    vi.advanceTimersByTime(11_000)
    expect(browser.closed?.code).toBe(WS_CLOSE_CODES.protocol_violation)
    expect(browser.closed?.reason).toBe("hello_timeout")
  })

  it("ignores a late hello buffered behind the hello-timeout close", () => {
    // Given an attached browser whose hello-timeout close has fired
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    vi.advanceTimersByTime(11_000)
    expect(browser.closed?.reason).toBe("hello_timeout")

    // When a hello arrives buffered behind that close (connClosing must gate it)
    sendHello(session)

    // Then it does not pair the connection we already decided to drop
    expect(session.getState()).toBe("S0")
    expect(browser.sent.find((m) => m.type === "hello_ack")).toBeUndefined()
  })

  it("rejects a second browser that arrives BEFORE the first sent hello (single-owner)", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    expect(session.attachBrowser(a.conn)).toBe("accepted")
    const b = makeFakeBrowser()
    expect(session.attachBrowser(b.conn)).toBe("superseded")
  })

  it("hard-rejects a hello whose expectedBridgeVersion is a different major", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    expect(browser.closed?.code).toBe(WS_CLOSE_CODES.major_version_mismatch)
    expect(browser.closed?.reason).toBe("major_version_mismatch")
    expect(session.getState()).toBe("S0")
  })

  it.each([
    "0.4",
    " 0.4.0",
    "0.4.0 ",
    "0.4.0/../../attacker",
    "0.4.0-01",
    "0.4.0-rc.1",
    "0.4.0+build.1",
  ])(
    "rejects malformed expectedBridgeVersion %j at the protocol boundary",
    (expectedBridgeVersion) => {
      const { session } = makeSession()
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      sendHello(
        session,
        "the-token",
        helloTools,
        grantedPermissions,
        expectedBridgeVersion,
      )
      expect(browser.closed).toEqual({
        code: WS_CLOSE_CODES.protocol_violation,
        reason: "malformed_expected_bridge_version",
      })
      expect(session.getState()).toBe("S0")
      expect(session.getPairingSnapshot()).toEqual({ paired: false })
    },
  )

  it("remembers a refused major-mismatch console so the pairing tools can surface an upgrade notice", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    const snap = session.getPairingSnapshot()
    expect(snap.paired).toBe(false)
    if (snap.paired) throw new Error("expected unpaired")
    expect(snap.incompatible).toEqual({
      bridgeVersion: MCP_BRIDGE_VERSION,
      expectedBridgeVersion: "999.0.0",
    })
    // waitForPair resolves immediately instead of blocking the full timeout.
    const waited = await session.waitForPair(50_000)
    expect(waited.paired).toBe(false)
    if (waited.paired || "rateLimited" in waited) {
      throw new Error("expected incompatible result")
    }
    expect(waited.incompatible?.expectedBridgeVersion).toBe("999.0.0")
  })

  it("resolves an already-parked waiter with incompatible when a refused console connects", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    // Park a waiter first — this is the common flow: the agent calls
    // wait_for_pairing and blocks, THEN the user opens an incompatible console.
    const pending = session.waitForPair(50_000)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    const waited = await pending
    expect(waited.paired).toBe(false)
    if (waited.paired || "rateLimited" in waited) {
      throw new Error("expected incompatible result")
    }
    expect(waited.incompatible?.expectedBridgeVersion).toBe("999.0.0")
  })

  it("accepts a same-major drift and records the mismatch in the snapshot", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(
      session,
      "the-token",
      helloTools,
      grantedPermissions,
      `${parseInt(MCP_BRIDGE_VERSION.split(".")[0], 10)}.9999.99`,
    )
    expect(session.getState()).toBe("S1")
    expect(browser.closed).toBeNull()
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    expect(snap.versionMismatch).not.toBeNull()
    expect(snap.versionMismatch?.bridgeVersion).toBe(MCP_BRIDGE_VERSION)
    expect(snap.versionMismatch?.expectedBridgeVersion).toMatch(/\.9999\.99$/)
  })

  it("records no mismatch when bridge and UI agree exactly on the version", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    expect(session.getState()).toBe("S1")
    const snap = session.getPairingSnapshot()
    if (!snap.paired) throw new Error("expected paired")
    expect(snap.versionMismatch).toBeNull()
  })
})

describe("BridgeSession — heartbeat", () => {
  it("terminates the browser when no pong arrives (force-RST, not graceful close)", () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    vi.advanceTimersByTime(5_000)
    const ping = browser.sent.find((m) => m.type === "ping")
    expect(ping).toBeTruthy()
    vi.advanceTimersByTime(10_000)
    expect(browser.terminated).toBe(true)
    expect(browser.closed).toBeNull()
  })

  it("stays alive while the console answers each ping with a matching pong", () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    // Five heartbeat rounds (25s), each answered — must never terminate.
    for (let round = 0; round < 5; round++) {
      vi.advanceTimersByTime(5_000)
      const ping = [...browser.sent].reverse().find((m) => m.type === "ping")
      if (ping?.type !== "ping") throw new Error("expected a ping")
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "pong",
        nonce: ping.nonce,
      })
    }
    expect(browser.terminated).toBe(false)
  })

  it("waits the full pong timeout (not one heartbeat interval) before terminating", () => {
    // Guards the fix: the 5s interval must NOT collapse the 10s pong tolerance.
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    vi.advanceTimersByTime(5_000) // ping sent at t=5s
    vi.advanceTimersByTime(9_999) // a second interval elapses; must NOT terminate yet
    expect(browser.terminated).toBe(false)
    vi.advanceTimersByTime(1) // t=15s → 10s after the ping → terminate
    expect(browser.terminated).toBe(true)
  })

  it("ignores a pong with a stale nonce and still times out the unanswered ping", () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    vi.advanceTimersByTime(5_000)
    expect(browser.sent.find((m) => m.type === "ping")).toBeTruthy()
    // A pong for the wrong nonce must not clear the outstanding ping.
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "pong",
      nonce: "not-the-live-nonce",
    })
    vi.advanceTimersByTime(10_000)
    expect(browser.terminated).toBe(true)
  })

  it("answers an inbound ping with a pong echoing the nonce", () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "ping",
      nonce: "abc123",
    })
    const pong = browser.sent.find((m) => m.type === "pong")
    expect(pong?.type).toBe("pong")
    if (pong?.type === "pong") expect(pong.nonce).toBe("abc123")
  })
})

describe("BridgeSession — tool calls", () => {
  it("forwards tool_call when paired and resolves on tool_result", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeTruthy()
    if (call?.type !== "tool_call") throw new Error("no tool_call")
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("ok")
  })

  it("times out tool_call after deadline and sends cancel", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({
      getDeadlineMs: () => 100,
    })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("instant_thing", {})
    vi.advanceTimersByTime(200)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/timeout/)
    const cancel = browser.sent.find((m) => m.type === "cancel")
    expect(cancel).toBeTruthy()
  })

  it("settles once and leaks no timer on deadline, dropping a late result", async () => {
    // Given a paired session with one in-flight call carrying a deadline
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => 100 })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const baselineTimers = vi.getTimerCount()
    const result = session.callBrowserTool("instant_thing", {})
    const call = browser.sent.find((m) => m.type === "tool_call")
    if (call?.type !== "tool_call") throw new Error("no tool_call")
    expect(vi.getTimerCount()).toBe(baselineTimers + 1)

    // When the deadline fires and the console flushes a late result afterwards
    vi.advanceTimersByTime(200)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/timeout/)

    // Then the late result is dropped, the promise does not re-settle, and the
    // deadline timer is gone (no leak)
    expect(vi.getTimerCount()).toBe(baselineTimers)
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "late" }],
        isError: false,
      }),
    ).not.toThrow()
  })

  it("removes the abort listener when a call settles via deadline", async () => {
    // Given an in-flight call with both a deadline and a caller signal
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => 100 })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ac = new AbortController()
    const result = session.callBrowserTool("instant_thing", {}, ac.signal)

    // When the deadline settles the call, then the caller aborts afterwards
    vi.advanceTimersByTime(200)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/timeout/)
    const cancelsAfterTimeout = browser.sent.filter(
      (m) => m.type === "cancel",
    ).length
    ac.abort()

    // Then the abort handler does not fire again (listener was removed) — no
    // second cancel is emitted
    expect(browser.sent.filter((m) => m.type === "cancel").length).toBe(
      cancelsAfterTimeout,
    )
  })

  it("timeout result carries do-not-retry guidance for data-modifying calls", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => 100 })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("run_cell", {})
    vi.advanceTimersByTime(200)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/timeout/)
    expect(out.content[0].text).toMatch(/may have completed/)
    expect(out.content[0].text).toMatch(/do NOT retry/)
  })

  it("returns BRIDGE_NOT_PAIRED when no browser and a tool is called", async () => {
    const { session } = makeSession()
    const out = await session.callBrowserTool("list_cells", {})
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/BRIDGE_NOT_PAIRED/)
    expect(out.content[0].text).toMatch(/get_pairing_credentials/)
  })

  it("aborts in-flight tool_call when caller signal fires, sends cancel to browser", async () => {
    const { session } = makeSession({ getDeadlineMs: () => null })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ac = new AbortController()
    const result = session.callBrowserTool("list_cells", {}, ac.signal)
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeTruthy()
    ac.abort()
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/cancelled/)
    const cancel = browser.sent.find((m) => m.type === "cancel")
    expect(cancel).toBeTruthy()
  })

  it("short-circuits to cancelled when caller signal is already aborted", async () => {
    const { session } = makeSession({ getDeadlineMs: () => null })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ac = new AbortController()
    ac.abort()
    const out = await session.callBrowserTool("list_cells", {}, ac.signal)
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/cancelled/)
    expect(browser.sent.find((m) => m.type === "tool_call")).toBeUndefined()
  })

  it("does not fire abort handler after tool_result resolves the call", async () => {
    const { session } = makeSession({ getDeadlineMs: () => null })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ac = new AbortController()
    const result = session.callBrowserTool("list_cells", {}, ac.signal)
    const call = browser.sent.find((m) => m.type === "tool_call")
    if (call?.type !== "tool_call") throw new Error("no tool_call")
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "done" }],
      isError: false,
    })
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("done")
    ac.abort()
    // No "cancel" message — call already finished.
    expect(browser.sent.find((m) => m.type === "cancel")).toBeUndefined()
  })

  it("silently drops tool_result for unknown requestId", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: "nonexistent",
        content: [{ type: "text", text: "stale" }],
        isError: false,
      }),
    ).not.toThrow()
  })
})

describe("BridgeSession — disconnect", () => {
  it("falls straight to S0 on socket close", () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    session.handleSocketClose(browser.conn)
    expect(session.getState()).toBe("S0")
  })

  it("keeps in-flight calls alive across a disconnect and resolves them from a reconnect flush", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({
      getDeadlineMs: () => null,
    })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const sessionId = getSessionId(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = a.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    session.handleSocketClose(a.conn)

    vi.advanceTimersByTime(3_000)
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn, sessionId)
    sendHello(session)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })

    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("ok")
  })

  it("clears the grace timer on reconnect so a long call survives past the grace window", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => null })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const sessionId = getSessionId(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = a.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    // Drop, then the same console reconnects well within the grace window.
    session.handleSocketClose(a.conn)
    vi.advanceTimersByTime(3_000)
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn, sessionId)
    sendHello(session)
    // Now let MORE than a full grace window elapse since the original drop. The
    // reconnected console is still executing and only flushes its result now —
    // without clearing grace on reconnect, the call would already be failed.
    vi.advanceTimersByTime(40_000)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "ok" }],
      isError: false,
    })
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("ok")
  })

  it("re-arms a fresh grace window on a second disconnect after reconnect", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => null })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const sessionId1 = getSessionId(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = a.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    // Drop #1 at t=0 → grace would fire at t=30s.
    session.handleSocketClose(a.conn)
    vi.advanceTimersByTime(5_000) // t=5s
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn, sessionId1)
    sendHello(session) // reconnect #1 clears grace
    const sessionId2 = getSessionId(session)
    vi.advanceTimersByTime(5_000) // t=10s
    // Drop #2: a fresh 30s grace must start now (→ t=40s), not stay anchored to
    // drop #1's t=30s.
    session.handleSocketClose(b.conn)
    vi.advanceTimersByTime(25_000) // t=35s: past drop #1's window, before drop #2's
    const c = makeFakeBrowser()
    session.attachBrowser(c.conn, sessionId2)
    sendHello(session)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "late-but-ok" }],
      isError: false,
    })
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content[0].text).toBe("late-but-ok")
  })

  it("settles once and clears both timers when the deadline fires inside the grace window", async () => {
    // Given a paired call carrying a 5s deadline that then loses its browser,
    // the deadline timer AND the 30s grace timer are armed against the same
    // promise at once — the subtlest double-settle hazard in the session.
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => 5_000 })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("run_cell", {})
    const call = browser.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    // Drop the browser: heartbeat stops, grace is scheduled, so the only
    // pending timers are the deadline (5s) and the grace (30s).
    session.handleSocketClose(browser.conn)
    expect(vi.getTimerCount()).toBe(2)

    // When the deadline fires before the grace window expires
    vi.advanceTimersByTime(5_000)
    const out = await result

    // Then the call settles exactly once as a timeout, and clearInflight
    // disarms BOTH timers — no leaked grace timer, and a late flush is dropped
    // rather than re-settling the promise.
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/timeout/)
    expect(vi.getTimerCount()).toBe(0)
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "late" }],
        isError: false,
      }),
    ).not.toThrow()
  })

  it("settles once and clears both timers when grace fires before a long deadline", async () => {
    // The inverse race: a 60s deadline outlives the 30s grace window, so grace
    // is the timer that fires while the deadline timer is still pending.
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => 60_000 })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("run_cell", {})
    const call = browser.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    session.handleSocketClose(browser.conn)
    expect(vi.getTimerCount()).toBe(2)

    // When the grace window expires before the deadline
    vi.advanceTimersByTime(30_000)
    const out = await result

    // Then the call settles once with the unverified-disconnect warning and the
    // still-pending deadline timer is cleared too — no leak, no second settle.
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/browser_disconnected/)
    expect(vi.getTimerCount()).toBe(0)
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "late" }],
        isError: false,
      }),
    ).not.toThrow()
  })

  it("fails a disconnect-spanning call after the grace window with an unverified-completion warning", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({
      getDeadlineMs: () => null,
    })
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})
    session.handleSocketClose(browser.conn)

    vi.advanceTimersByTime(30_000)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/browser_disconnected/)
    expect(out.content[0].text).toMatch(/may have completed/)
    expect(out.content[0].text).toMatch(/do NOT retry/)
  })

  it("keeps the orphaned call's grace running when a different console pairs during the window", async () => {
    // Given a paired console with an in-flight call, with grace as the only
    // settler (null deadline) so a wrongly-cancelled grace would leak forever
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => null })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})

    // When it drops and a different console pairs within the window (a new tab,
    // so no echoed sessionId)
    session.handleSocketClose(a.conn)
    vi.advanceTimersByTime(5_000)
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn)
    sendHello(session)
    expect(session.getState()).toBe("S1")

    // Then the orphaned call still fails at the grace deadline, not stranded
    vi.advanceTimersByTime(25_000)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/browser_disconnected/)
    expect(out.content[0].text).toMatch(/do NOT retry/)
  })

  it("keeps the orphaned call's grace running when a reconnect echoes a wrong sessionId", async () => {
    // Given a paired console with an in-flight call and a null deadline
    vi.useFakeTimers()
    const { session } = makeSession({ getDeadlineMs: () => null })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})

    // When it drops and a socket reconnects presenting a non-matching sessionId
    session.handleSocketClose(a.conn)
    vi.advanceTimersByTime(5_000)
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn, "s-not-the-session")
    sendHello(session)

    // Then grace stands and the call fails at the deadline
    vi.advanceTimersByTime(25_000)
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0].text).toMatch(/browser_disconnected/)
  })

  it("a result flushed after grace expiry is dropped, not double-resolved", async () => {
    vi.useFakeTimers()
    const { session } = makeSession({
      getDeadlineMs: () => null,
    })
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = a.sent.find((m) => m.type === "tool_call") as {
      requestId: string
    }
    session.handleSocketClose(a.conn)
    vi.advanceTimersByTime(30_000)
    const out = await result
    expect(out.isError).toBe(true)

    const b = makeFakeBrowser()
    session.attachBrowser(b.conn)
    sendHello(session)
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "late" }],
        isError: false,
      }),
    ).not.toThrow()
  })

  it("a fresh browser after disconnect re-establishes via new hello", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session)
    session.handleSocketClose(a.conn)
    expect(session.getState()).toBe("S0")
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn)
    sendHello(session)
    expect(session.getState()).toBe("S1")
  })

  it("keeps a refused console's incompatible flag after disconnect, and a compatible console clears it", async () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    // While the refused socket is attached, the snapshot reports incompatible.
    const before = session.getPairingSnapshot()
    if (before.paired) throw new Error("expected unpaired")
    expect(before.incompatible).toBeTruthy()
    // A major mismatch closes the socket, which lands back in transitionToS0.
    // The incompatible fact must SURVIVE that self-requested close, or the
    // pairing tools surface a bare timeout instead of the upgrade message.
    session.handleSocketClose(a.conn)
    const after = session.getPairingSnapshot()
    if (after.paired) throw new Error("expected unpaired")
    expect(after.incompatible).toBeTruthy()
    // wait_for_pairing now short-circuits to the actionable incompatible result
    // instead of parking for the full timeout.
    const refused = await session.waitForPair(50_000)
    if (refused.paired || "rateLimited" in refused)
      throw new Error("expected incompatible")
    expect(refused.incompatible).toBeTruthy()
    // A compatible console then pairs; the successful hello clears the flag.
    const b = makeFakeBrowser()
    session.attachBrowser(b.conn)
    sendHello(session)
    const res = await session.waitForPair(50_000)
    expect(res.paired).toBe(true)
  })

  it("clears a cached incompatibility when credentials start a fresh attempt", () => {
    const { session } = makeSession()
    const rejected = makeFakeBrowser()
    session.attachBrowser(rejected.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    session.handleSocketClose(rejected.conn)
    const before = session.getPairingSnapshot()
    if (before.paired) throw new Error("expected unpaired")
    expect(before.incompatible).toBeTruthy()

    session.beginPairingAttempt()

    const after = session.getPairingSnapshot()
    if (after.paired) throw new Error("expected unpaired")
    expect(after.incompatible).toBeUndefined()
  })

  it("clears a cached incompatibility as soon as a fresh browser is accepted", () => {
    const { session } = makeSession()
    const rejected = makeFakeBrowser()
    session.attachBrowser(rejected.conn)
    sendHello(session, "the-token", helloTools, grantedPermissions, "999.0.0")
    session.handleSocketClose(rejected.conn)

    const fresh = makeFakeBrowser()
    expect(session.attachBrowser(fresh.conn)).toBe("accepted")

    const duringHello = session.getPairingSnapshot()
    if (duringHello.paired) throw new Error("expected unpaired handshake")
    expect(duringHello.incompatible).toBeUndefined()
  })

  it("ignores a stale close from a previously-replaced browser", () => {
    const { session } = makeSession()
    const a = makeFakeBrowser()
    session.attachBrowser(a.conn)
    sendHello(session, "wrong-token")
    expect(session.getState()).toBe("S0")
    session.handleSocketClose(a.conn)
    expect(session.getState()).toBe("S0")
    const b = makeFakeBrowser()
    expect(session.attachBrowser(b.conn)).toBe("accepted")
    sendHello(session)
    expect(session.getState()).toBe("S1")
    session.handleSocketClose(a.conn)
    expect(session.getState()).toBe("S1")
    expect(session.getPairingSnapshot().paired).toBe(true)
  })
})

describe("BridgeSession — wait_for_pairing", () => {
  it("resolves immediately when already paired", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = await session.waitForPair(1_000)
    expect(result.paired).toBe(true)
    if (result.paired) {
      expect(result.consoleOrigin).toBe("http://127.0.0.1:9000")
    }
  })

  it("resolves on the next S1 entry", async () => {
    const { session } = makeSession()
    const promise = session.waitForPair(60_000)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = await promise
    expect(result.paired).toBe(true)
  })

  it("resolves with paired:false on timeout", async () => {
    vi.useFakeTimers()
    const { session } = makeSession()
    const promise = session.waitForPair(1_000)
    vi.advanceTimersByTime(2_000)
    const result = await promise
    expect(result.paired).toBe(false)
    vi.useRealTimers()
  })

  it("at the cap, rejects the new arrival rather than evicting the oldest", async () => {
    const { session } = makeSession()
    const existing: Array<{
      resolved: boolean
      promise: Promise<unknown>
    }> = []
    for (let i = 0; i < 32; i++) {
      const p = session.waitForPair(60_000)
      const tracker = { resolved: false, promise: p }
      void p.then(() => {
        tracker.resolved = true
      })
      existing.push(tracker)
    }
    const overflow = await session.waitForPair(60_000)
    expect(overflow.paired).toBe(false)
    expect("rateLimited" in overflow && overflow.rateLimited).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(existing.every((t) => !t.resolved)).toBe(true)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const results = await Promise.all(existing.map((t) => t.promise))
    expect(results.every((r) => (r as { paired: boolean }).paired)).toBe(true)
  })
})

describe("BridgeSession — getPairingSnapshot", () => {
  it("snapshot is paired:false before hello, paired:true after", () => {
    const { session } = makeSession()
    expect(session.getPairingSnapshot().paired).toBe(false)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const snap = session.getPairingSnapshot()
    expect(snap.paired).toBe(true)
    if (snap.paired) {
      expect(snap.consoleOrigin).toBe("http://127.0.0.1:9000")
      expect(snap.permissions).toEqual(grantedPermissions)
      expect(snap.versionMismatch).toBeNull()
    }
  })
})

describe("BridgeSession — deep link", () => {
  it("uses the configured origin and rejects a conflicting request", () => {
    const { session } = makeSession()
    expect(session.beginPairingAttempt()).toBeUndefined()
    const conflict = session.beginPairingAttempt("https://other.example")
    expect(conflict?.reason).toBe("console_origin_conflict")
    expect(conflict?.userMessage).toContain("MCP server")
    expect(conflict?.userMessage).not.toMatch(/\bpair|bridge|WebSocket/i)
    expect(new URL(session.buildDeepLink()).origin).toBe(
      "http://127.0.0.1:9000",
    )
  })

  it("reuses the first valid user URL for the link and listener", () => {
    const { session } = makeSession({ consoleOrigin: undefined })
    expect(session.beginPairingAttempt("file:///bad")?.reason).toBe(
      "invalid_console_origin",
    )
    expect(session.getAllowedOrigins()).toEqual([])
    expect(
      session.beginPairingAttempt("https://db.example/console/?tab=1#editor"),
    ).toBeUndefined()
    const conflict = session.beginPairingAttempt("https://other.example")
    expect(conflict?.reason).toBe("console_origin_conflict")
    expect(conflict?.userMessage).toContain("MCP server")
    expect(conflict?.userMessage).toContain("connect")
    expect(conflict?.userMessage).not.toMatch(/\bpair|bridge|WebSocket/i)
    expect(session.beginPairingAttempt()).toBeUndefined()
    expect(session.getAllowedOrigins()).toEqual(["https://db.example"])
    const url = new URL(session.buildDeepLink())
    expect(url.pathname).toBe("/console/")
    expect(url.hash).toBe("")
    expect(url.searchParams.has("tab")).toBe(false)
  })

  it("buildDeepLink combines CONSOLE_ORIGIN + port + token", () => {
    const { session } = makeSession()
    const link = session.buildDeepLink()
    expect(link).toContain("http://127.0.0.1:9000")
    expect(link).toContain("mcp-pair=1")
    expect(link).toContain("ws%3A%2F%2F127.0.0.1%3A57123")
    expect(link).toContain("the-token")
  })

  it("throws rather than mint ws://127.0.0.1:0 before the port is bound", () => {
    // port 0 = "not listening yet"; a deep link built now would be dead.
    const { session } = makeSession({ getPort: () => 0 })
    expect(() => session.buildDeepLink()).toThrow(/not listening/)
    expect(() => session.getCredentials()).toThrow(/not listening/)
  })
})

describe("BridgeSession — MCP client name", () => {
  it("names the MCP client in the pairing link and the hello_ack", () => {
    // Given a session whose MCP client said who it is
    const { session } = makeSession()
    session.setMcpClient("claude-code")
    const browser = makeFakeBrowser()

    // When a console pairs
    const link = new URL(session.buildDeepLink())
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ack = browser.sent.find((m) => m.type === "hello_ack")

    // Then
    expect(link.searchParams.get("mcp-client")).toBe("claude-code")
    expect(link.searchParams.get("mcp-agent")).toBeNull()
    expect(ack).toMatchObject({ mcpClient: { name: "claude-code" } })
    expect(ack).not.toHaveProperty("agent")
  })

  it("leaves the name out when the client sent none", () => {
    // Given
    const { session } = makeSession()
    session.setMcpClient(undefined)
    const browser = makeFakeBrowser()

    // When
    const link = new URL(session.buildDeepLink())
    session.attachBrowser(browser.conn)
    sendHello(session)
    const ack = browser.sent.find((m) => m.type === "hello_ack")

    // Then
    expect(link.searchParams.has("mcp-client")).toBe(false)
    expect(ack).not.toHaveProperty("mcpClient")
  })

  it("cleans the name: no control characters, at most 64 characters", () => {
    expect(mcpClientNameOf("  codex-mcp-client\n")).toBe("codex-mcp-client")
    expect(mcpClientNameOf("a\u0000b\u001bc")).toBe("abc")
    expect(mcpClientNameOf("x".repeat(100))).toBe("x".repeat(64))
    expect(mcpClientNameOf("  ")).toBeNull()
    expect(mcpClientNameOf(42)).toBeNull()
  })
})

describe("BridgeSession — tool argument validation", () => {
  const strictTools: ToolSchema[] = [
    {
      name: "update_cell",
      description: "x",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          buffer_id: { type: "number" },
          cell_id: { type: "string" },
          value: { type: "string" },
        },
        required: ["buffer_id", "cell_id", "value"],
      },
    },
  ]

  const resolvePending = (
    session: BridgeSession,
    call: AnyMessage | undefined,
  ) => {
    if (call && call.type === "tool_call") {
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "{}" }],
        isError: false,
      })
    }
  }

  describe("with an older Console", () => {
    type Shape = {
      required?: string[]
      properties: Record<string, Shape>
      items: Shape
      anyOf: Shape[]
    }
    const bundled = (name: string) => {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((t) => t.name === name)
      if (!tool) throw new Error(`${name} missing`)
      return tool
    }
    // The schema of a Console from before the field was added.
    const without = (schema: object, field: string) =>
      JSON.parse(JSON.stringify(schema), (key, value: unknown) => {
        if (key === "required")
          return (value as string[]).filter((name) => name !== field)
        if (key === "properties")
          delete (value as Record<string, unknown>)[field]
        return value
      }) as Record<string, unknown>
    // An agent that sends every field, with `value` at `path`, or without it.
    const argsWith = (tool: string, path: string, value?: unknown) => {
      const blank = (schema: Shape) =>
        Object.fromEntries((schema.required ?? []).map((key) => [key, null]))
      const root = bundled(tool).inputSchema as unknown as Shape
      const cell = root.properties.cells?.items
      const chart = cell?.properties.chart_config ?? root
      const query = {
        ...blank(chart.properties.queries.items.anyOf[0]),
        type: "candlestick",
        y_columns: ["close"],
      }
      const config = { ...blank(chart), queries: [query] }
      const args: Record<string, unknown> = cell
        ? {
            ...blank(root),
            buffer_id: 1,
            variables: [{ name: "v" }],
            cells: [
              {
                ...blank(cell),
                id: "c",
                preserve_value: true,
                chart_config: config,
              },
            ],
          }
        : { ...config, buffer_id: 1, cell_id: "c" }
      const keys = path.replaceAll("[]", ".0").split(".")
      const field = keys.pop()!
      const parent = keys.reduce(
        (at, key) => at[key] as Record<string, unknown>,
        args,
      )
      if (value === undefined) delete parent[field]
      else parent[field] = value
      return args
    }
    const expandSchema = (
      root: Record<string, unknown>,
    ): Record<string, unknown> => {
      const resolve = (ref: string): unknown =>
        ref
          .slice(2)
          .split("/")
          .reduce<unknown>(
            (at, segment) =>
              (at as Record<string, unknown>)[
                segment.replaceAll("~1", "/").replaceAll("~0", "~")
              ],
            root,
          )
      const expand = (node: unknown, seen: Set<string>): unknown => {
        if (Array.isArray(node)) return node.map((item) => expand(item, seen))
        if (typeof node !== "object" || node === null) return node
        const obj = node as Record<string, unknown>
        if (typeof obj.$ref === "string" && obj.$ref.startsWith("#/")) {
          if (seen.has(obj.$ref)) return obj
          const next = new Set(seen)
          next.add(obj.$ref)
          const target = expand(resolve(obj.$ref), next)
          const { $ref: _, ...rest } = obj
          if (Object.keys(rest).length === 0) return target
          return {
            ...(target as Record<string, unknown>),
            ...Object.fromEntries(
              Object.entries(rest).map(([k, v]) => [k, expand(v, next)]),
            ),
          }
        }
        return Object.fromEntries(
          Object.entries(obj).map(([k, v]) => [k, expand(v, seen)]),
        )
      }
      return expand(root, new Set()) as Record<string, unknown>
    }
    const pairWith = (tools: ToolSchema[]) => {
      const { session } = makeSession()
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      sendHello(
        session,
        "the-token",
        tools.map((tool) => ({
          ...tool,
          inputSchema: expandSchema(tool.inputSchema),
        })),
      )
      return async (name: string, args: Record<string, unknown>) => {
        const sentBefore = browser.sent.length
        const pending = session.callBrowserTool(name, args)
        const call = browser.sent[sentBefore]
        if (call?.type !== "tool_call") {
          const res = await pending
          expect(res.isError).toBe(true)
          return { refused: res.content[0]?.text }
        }
        resolvePending(session, call)
        const res = await pending
        expect(res.isError).toBe(false)
        return { relayed: call.arguments }
      }
    }

    const range = { from: "now-1h", to: "now" }
    const axis = { name: null, min: 0, max: 10 }
    it.each([
      ["set_cell_chart_config", "left_axis", axis],
      ["set_cell_chart_config", "queries[].volume", "volume"],
      ["apply_notebook_state", "time_range", range],
      ["apply_notebook_state", "variables[].kind", "text"],
      ["apply_notebook_state", "variables[].selected", "all"],
      ["apply_notebook_state", "cells[].time_range", range],
      ["apply_notebook_state", "cells[].time_shift", "-1d"],
      ["apply_notebook_state", "cells[].chart_config.left_axis", axis],
      [
        "apply_notebook_state",
        "cells[].chart_config.queries[].volume",
        "volume",
      ],
    ])("%s leaves out a null %s and refuses a value", async (name, path, value) => {
      // Given a Console that has the field and one that does not
      const tool = bundled(name)
      const field = path.split(".").at(-1)!
      const current = pairWith([tool])
      const older = pairWith([
        { ...tool, inputSchema: without(tool.inputSchema, field) },
      ])

      // When the field is null, missing or set
      const none = argsWith(name, path)
      const empty = argsWith(name, path, null)
      const set = argsWith(name, path, value)

      // Then the older Console gets no null, and a value is refused by name
      expect(await older(name, empty)).toStrictEqual({ relayed: none })
      expect(await older(name, none)).toStrictEqual({ relayed: none })
      expect(await older(name, set)).toStrictEqual({
        refused:
          "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
          `these arguments: ${path}. Omit them or pair with a newer Console.`,
      })
      // And a Console of the same version gets the arguments as they are
      expect(await current(name, empty)).toStrictEqual({ relayed: empty })
      expect(await current(name, set)).toStrictEqual({ relayed: set })
    })

    it("refuses falsy non-null unsupported values instead of dropping them", async () => {
      // Given older Consoles lacking boolean, string, and numeric fields
      const notebook = bundled("apply_notebook_state")
      const currentNotebook = pairWith([notebook])
      const notebookCases: Array<[string, unknown]> = [
        ["variables[].multi", false],
        ["variables[].label", ""],
      ]

      for (const [path, value] of notebookCases) {
        const field = path.split(".").at(-1)!
        const older = pairWith([
          { ...notebook, inputSchema: without(notebook.inputSchema, field) },
        ])
        const none = argsWith(notebook.name, path)
        const empty = argsWith(notebook.name, path, null)
        const set = argsWith(notebook.name, path, value)

        // When the field is null vs a falsy non-null value
        // Then the older Console strips null but refuses the falsy value
        expect(await older(notebook.name, empty)).toStrictEqual({
          relayed: none,
        })
        expect(await older(notebook.name, set)).toStrictEqual({
          refused:
            "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
            `these arguments: ${path}. Omit them or pair with a newer Console.`,
        })
        expect(await currentNotebook(notebook.name, set)).toStrictEqual({
          relayed: set,
        })
      }

      const chart = bundled("set_cell_chart_config")
      const currentChart = pairWith([chart])
      const olderChart = pairWith([
        { ...chart, inputSchema: without(chart.inputSchema, "min") },
      ])
      const noneMin = argsWith(chart.name, "left_axis", { name: null, max: 10 })
      const nullMin = argsWith(chart.name, "left_axis", {
        name: null,
        min: null,
        max: 10,
      })
      const zeroMin = argsWith(chart.name, "left_axis", {
        name: null,
        min: 0,
        max: 10,
      })

      expect(await olderChart(chart.name, nullMin)).toStrictEqual({
        relayed: noneMin,
      })
      expect(await olderChart(chart.name, zeroMin)).toStrictEqual({
        refused:
          "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
          "these arguments: left_axis.min. Omit them or pair with a newer Console.",
      })
      expect(await currentChart(chart.name, zeroMin)).toStrictEqual({
        relayed: zeroMin,
      })
    })

    it("resolves bundled $ref targets for nested chart query objects", async () => {
      // Given a current expanded Console and an older one lacking queries[].ohlc.close
      const tool = bundled("set_cell_chart_config")
      const current = pairWith([tool])
      const older = pairWith([
        { ...tool, inputSchema: without(tool.inputSchema, "close") },
      ])
      const ohlc = { open: "o", high: "h", low: "l", close: "c" }
      const withoutClose = { open: "o", high: "h", low: "l" }

      // When sending valid and misspelled keys inside queries[].ohlc to the current Console
      const valid = argsWith(tool.name, "queries[].ohlc", ohlc)
      expect(await current(tool.name, valid)).toStrictEqual({ relayed: valid })
      for (const typoValue of [null, "x"]) {
        const misspelled = argsWith(tool.name, "queries[].ohlc", {
          ...ohlc,
          typo: typoValue,
        })
        const { refused } = await current(tool.name, misspelled)
        expect(refused).toContain("must NOT have additional properties")
      }

      // And when sending null vs non-null removed nested key to the older Console
      const nullClose = argsWith(tool.name, "queries[].ohlc", {
        ...withoutClose,
        close: null,
      })
      const stripped = argsWith(tool.name, "queries[].ohlc", withoutClose)
      expect(await older(tool.name, nullClose)).toStrictEqual({
        relayed: stripped,
      })
      expect(await older(tool.name, valid)).toStrictEqual({
        refused:
          "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
          "these arguments: queries[].ohlc.close. Omit them or pair with a newer Console.",
      })
    })

    it("filters mixed-type anyOf branches when adapting variables[].selected[]", async () => {
      // Given a current Console and an older one omitting selected[].label
      const tool = bundled("apply_notebook_state")
      const current = pairWith([tool])
      const older = pairWith([
        { ...tool, inputSchema: without(tool.inputSchema, "label") },
      ])

      // When variables[].selected is an array of option objects
      const withoutLabel = argsWith(tool.name, "variables[].selected", [
        { value: "'a'" },
      ])
      const withNullLabel = argsWith(tool.name, "variables[].selected", [
        { value: "'a'", label: null },
      ])
      const withLabel = argsWith(tool.name, "variables[].selected", [
        { value: "'a'", label: "A" },
      ])

      // Then the older Console strips null label and refuses a non-null label
      expect(await older(tool.name, withNullLabel)).toStrictEqual({
        relayed: withoutLabel,
      })
      expect(await older(tool.name, withLabel)).toStrictEqual({
        refused:
          "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
          "these arguments: variables[].selected[].label. Omit them or pair with a newer Console.",
      })
      expect(await current(tool.name, withNullLabel)).toStrictEqual({
        relayed: withNullLabel,
      })
      expect(await current(tool.name, withLabel)).toStrictEqual({
        relayed: withLabel,
      })
    })

    it("adapts fields from secondary anyOf branches such as queries[].events", async () => {
      // Given an older Console whose queries.items only has the first anyOf branch
      const tool = bundled("set_cell_chart_config")
      const current = pairWith([tool])
      const olderSchema = JSON.parse(JSON.stringify(tool.inputSchema)) as Shape
      olderSchema.properties.queries.items =
        olderSchema.properties.queries.items.anyOf[0]
      const older = pairWith([{ ...tool, inputSchema: olderSchema }])

      // When queries[].events is absent, null, or populated
      const events = { time: "ts", end: null, label: null, tone: null }
      const none = argsWith(tool.name, "queries[].events")
      const empty = argsWith(tool.name, "queries[].events", null)
      const set = argsWith(tool.name, "queries[].events", events)

      // Then the older Console strips null events and refuses a value
      expect(await older(tool.name, empty)).toStrictEqual({ relayed: none })
      expect(await older(tool.name, set)).toStrictEqual({
        refused:
          "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
          "these arguments: queries[].events. Omit them or pair with a newer Console.",
      })
      expect(await current(tool.name, empty)).toStrictEqual({ relayed: empty })
      expect(await current(tool.name, set)).toStrictEqual({ relayed: set })
    })

    it("names every unsupported argument once", async () => {
      const tool = bundled("apply_notebook_state")
      const inputSchema = without(without(tool.inputSchema, "kind"), "label")
      const variable = { name: "v", value: "1", kind: "text", label: "V" }
      const args = argsWith(tool.name, "variables", [variable, variable])

      const { refused } = await pairWith([{ ...tool, inputSchema }])(
        tool.name,
        args,
      )

      expect(refused).toContain(": variables[].kind, variables[].label. Omit")
    })

    it("leaves a misspelled argument to the Console's schema", async () => {
      const tool = bundled("apply_notebook_state")
      const call = pairWith([tool])
      for (const value of [null, 1]) {
        const args = argsWith(tool.name, "cells[].time_rang", value)

        const { refused } = await call(tool.name, args)

        expect(refused).toContain("must NOT have additional properties")
      }
    })

    it("keeps what an open schema or a missing tool does not name", async () => {
      const call = pairWith([
        { ...bundled("apply_notebook_state"), inputSchema: { type: "object" } },
      ])
      const args = argsWith("apply_notebook_state", "time_range", range)
      expect(await call("apply_notebook_state", args)).toStrictEqual({
        relayed: args,
      })

      // The Console answers that it does not know the tool
      const cell = { buffer_id: 1, cell_id: "c", time_range: null }
      expect(await call("set_cell_time_range", cell)).toStrictEqual({
        relayed: cell,
      })
    })

    it("keeps arguments unchanged across multiple open anyOf branches", async () => {
      // Given a Console advertising multiple open branches for a bundled tool
      const call = pairWith([
        {
          ...bundled("set_cell_time_range"),
          inputSchema: {
            anyOf: [
              {
                type: "object",
                properties: {
                  time_range: {
                    type: "object",
                    additionalProperties: false,
                    properties: { from: { type: "string" } },
                  },
                },
              },
              { type: "object", properties: { buffer_id: { type: "number" } } },
              { type: "object", properties: { cell_id: { type: "string" } } },
            ],
          },
        },
      ])

      // When called with nested and optional fields
      const args = {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-1h", to: "now" },
        time_shift: null,
      }

      // Then open branches deduplicate cleanly and relay args untouched
      expect(await call("set_cell_time_range", args)).toStrictEqual({
        relayed: args,
      })
    })

    it("skips adaptation and lets Ajv judge when a peer schema exceeds the branch or depth cap", async () => {
      // Given benign peer schemas exceeding the branch cap (33) and depth cap (18)
      const baseBranch = {
        type: "object",
        additionalProperties: false,
        properties: {
          buffer_id: { type: "number" },
          cell_id: { type: "string" },
        },
        required: ["buffer_id", "cell_id"],
      }
      const wideSchema = {
        anyOf: Array.from({ length: 33 }, () => ({ ...baseBranch })),
      }
      let deepSchema: Record<string, unknown> = { ...baseBranch }
      for (let i = 0; i < 18; i++) deepSchema = { anyOf: [deepSchema] }

      for (const inputSchema of [wideSchema, deepSchema]) {
        const call = pairWith([
          { ...bundled("set_cell_time_range"), inputSchema },
        ])

        // When called with a valid payload and one carrying an extra null field
        const valid = { buffer_id: 1, cell_id: "c" }
        const withNull = { buffer_id: 1, cell_id: "c", time_range: null }

        // Then adaptation bails out untouched and Ajv judges both calls
        expect(await call("set_cell_time_range", valid)).toStrictEqual({
          relayed: valid,
        })
        const { refused } = await call("set_cell_time_range", withNull)
        expect(refused).toContain("must NOT have additional properties")
      }
    })

    it("settles as VALIDATION_ERROR when argument adaptation throws unexpectedly", async () => {
      // Given a paired session whose peer tool schema throws during inspection
      const { session } = makeSession()
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      const throwingSchema: Record<string, unknown> = {}
      Object.defineProperty(throwingSchema, "anyOf", {
        enumerable: true,
        get: () => {
          throw new Error("schema read failed")
        },
      })
      sendHello(session, "the-token", [
        {
          ...bundled("set_cell_time_range"),
          inputSchema: throwingSchema,
        },
      ])

      // When the tool is called
      const res = await session.callBrowserTool("set_cell_time_range", {
        buffer_id: 1,
        cell_id: "c",
        time_range: null,
        time_shift: null,
      })

      // Then the promise settles as VALIDATION_ERROR without relaying
      expect(res.isError).toBe(true)
      expect(res.content[0]?.text).toMatch(/VALIDATION_ERROR/)
      expect(res.content[0]?.text).toMatch(/schema read failed/)
      expect(browser.sent.some((m) => m.type === "tool_call")).toBe(false)
    })
  })

  it("rejects args that violate the tool's input schema without relaying", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", strictTools)

    const res = await session.callBrowserTool("update_cell", {
      buffer_id: 1,
      cell_id: "c",
      value: 123, // not a string
    })

    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toMatch(/VALIDATION_ERROR/)
    // nothing relayed to the browser (only the hello_ack was sent)
    expect(browser.sent.some((m) => m.type === "tool_call")).toBe(false)
  })

  it("relays well-typed args to the browser", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", strictTools)

    const pending = session.callBrowserTool("update_cell", {
      buffer_id: 1,
      cell_id: "c",
      value: "SELECT 1",
    })
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeDefined()
    resolvePending(session, call)
    expect((await pending).isError).toBe(false)
  })

  it("does not over-reject a tool advertised with a permissive schema", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session) // default helloTools use { type: "object" }

    const pending = session.callBrowserTool("list_cells", { anything: 1 })
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeDefined()
    resolvePending(session, call)
    expect((await pending).isError).toBe(false)
  })

  it("strips a catastrophic-backtracking pattern (no ReDoS) but keeps type validation", async () => {
    const redosTools: ToolSchema[] = [
      {
        name: "run_query",
        description: "x",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { query: { type: "string", pattern: "^(a+)+$" } },
          required: ["query"],
        },
      },
    ]
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", redosTools)

    // A string that would hang an unguarded ^(a+)+$ matcher. With the pattern
    // stripped, validation returns immediately and accepts it (type is fine).
    const evil = "a".repeat(40) + "!"
    const pending = session.callBrowserTool("run_query", { query: evil })
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeDefined()
    resolvePending(session, call)
    expect((await pending).isError).toBe(false)

    // Validation is not disabled wholesale — a type mismatch is still rejected.
    const bad = await session.callBrowserTool("run_query", { query: 123 })
    expect(bad.isError).toBe(true)
    expect(bad.content[0]?.text).toMatch(/VALIDATION_ERROR/)
  })

  it("rejects arguments over the byte limit without relaying", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session) // permissive { type: "object" } schema

    const oversized = "x".repeat(5 * 1024 * 1024) // 5MB ASCII > 4MB
    const out = await session.callBrowserTool("list_cells", { blob: oversized })

    expect(out.isError).toBe(true)
    expect(out.content[0]?.text).toMatch(/VALIDATION_ERROR/)
    expect(out.content[0]?.text).toMatch(/byte limit/)
    expect(browser.sent.some((m) => m.type === "tool_call")).toBe(false)
  })

  it("measures argument size in UTF-8 bytes, not UTF-16 code units", async () => {
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)

    // ~2M CJK chars: ~2M UTF-16 code units (would pass a naive .length check)
    // but ~6MB of UTF-8 (3 bytes each) — must be rejected by the byte cap.
    const multibyte = "中".repeat(2 * 1024 * 1024)
    const out = await session.callBrowserTool("list_cells", { blob: multibyte })

    expect(out.isError).toBe(true)
    expect(out.content[0]?.text).toMatch(/byte limit/)
    expect(browser.sent.some((m) => m.type === "tool_call")).toBe(false)
  })

  it("does not let two tools sharing an $id reuse one validator", async () => {
    const collidingTools: ToolSchema[] = [
      {
        name: "loose_tool",
        description: "x",
        inputSchema: {
          $id: "shared-id",
          type: "object",
          additionalProperties: true,
        },
      },
      {
        name: "strict_tool",
        description: "x",
        inputSchema: {
          $id: "shared-id",
          type: "object",
          additionalProperties: false,
          properties: { n: { type: "number" } },
          required: ["n"],
        },
      },
    ]
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", collidingTools)

    // strict_tool must validate against ITS OWN schema, not loose_tool's (which
    // would happen if the shared validator reused the cached $id entry).
    const res = await session.callBrowserTool("strict_tool", { n: "nope" })
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toMatch(/VALIDATION_ERROR/)

    // loose_tool still accepts arbitrary args.
    const pending = session.callBrowserTool("loose_tool", { whatever: 1 })
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toBeDefined()
    resolvePending(session, call)
    expect((await pending).isError).toBe(false)
  })
})

describe("BridgeSession — malformed tool_result", () => {
  const malformed: Array<{ label: string; content: unknown }> = [
    { label: "null", content: null },
    { label: "an image without data", content: [{ type: "image" }] },
    {
      label: "an image that is not base64 PNG",
      content: [{ type: "image", mimeType: "image/png", data: "<svg/>" }],
    },
    {
      label: "an image of another type",
      content: [{ type: "image", mimeType: "image/svg+xml", data: "AAAA" }],
    },
    { label: "an unknown item", content: [{ type: "audio", data: "AAAA" }] },
    { label: "a text item missing its text", content: [{ type: "text" }] },
  ]

  for (const { label, content } of malformed) {
    it(`resolves BROWSER_PROTOCOL_ERROR when content is ${label}`, async () => {
      // Given a paired session with an in-flight call
      const { session } = makeSession()
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      sendHello(session)
      const result = session.callBrowserTool("list_cells", {})
      const call = browser.sent.find((m) => m.type === "tool_call")
      if (call?.type !== "tool_call") throw new Error("no tool_call")

      // When the browser returns a malformed tool_result.content
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content,
        isError: false,
      } as unknown as AnyMessage)

      // Then the call resolves as a protocol error rather than crashing
      const out = await result
      expect(out.isError).toBe(true)
      expect(out.content[0]?.text).toMatch(/BROWSER_PROTOCOL_ERROR/)
    })
  }
})

describe("BridgeSession — pictures", () => {
  it("passes a PNG picture through with its text", async () => {
    // Given a paired session with an in-flight call
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const result = session.callBrowserTool("list_cells", {})
    const call = browser.sent.find((m) => m.type === "tool_call")
    if (call?.type !== "tool_call") throw new Error("no tool_call")

    // When the browser returns text and a picture (get_cell_image)
    const content = [
      { type: "text", text: '{"picture":true}' },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
    ]
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content,
      isError: false,
    } as unknown as AnyMessage)

    // Then both reach the agent
    const out = await result
    expect(out.isError).toBe(false)
    expect(out.content).toEqual(content)
  })
})

describe("BridgeSession — send failure", () => {
  it("rejects the call and leaks no timer when browser.send throws", async () => {
    // Given a paired session whose socket throws on a tool_call frame
    vi.useFakeTimers()
    const { session } = makeSession()
    const conn: BrowserConn = {
      send: (msg) => {
        if (msg.type === "tool_call") throw new Error("socket dead")
        return true
      },
      close: () => {},
      terminate: () => {},
    }
    session.attachBrowser(conn)
    sendHello(session)
    const baselineTimers = vi.getTimerCount()

    // When a tool is dispatched
    const result = session.callBrowserTool("list_cells", {})

    // Then the promise rejects and the deadline timer is cleaned up
    await expect(result).rejects.toThrow(/socket dead/)
    expect(vi.getTimerCount()).toBe(baselineTimers)
  })
})

describe("BridgeSession — unvalidatable schema (fail-open)", () => {
  it("relays a tool whose schema cannot compile while still validating the others", async () => {
    // Given a hello advertising one uncompilable schema and one valid tool
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", [
      {
        name: "bad_tool",
        description: "x",
        inputSchema: { type: "object", properties: { x: { type: "banana" } } },
      },
      {
        name: "strict_tool",
        description: "x",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { n: { type: "number" } },
          required: ["n"],
        },
      },
    ])

    // When the unvalidatable tool is called, then the valid one with bad args
    const relayed = session.callBrowserTool("bad_tool", { anything: "goes" })
    const relayedCall = browser.sent.find((m) => m.type === "tool_call")
    const rejected = await session.callBrowserTool("strict_tool", { n: "nope" })

    // Then the unvalidatable tool relays unvalidated; the valid one still validates
    expect(relayedCall).toBeDefined()
    expect(rejected.isError).toBe(true)
    expect(rejected.content[0]?.text).toMatch(/VALIDATION_ERROR/)

    if (relayedCall?.type === "tool_call") {
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: relayedCall.requestId,
        content: [{ type: "text", text: "{}" }],
        isError: false,
      })
    }
    expect((await relayed).isError).toBe(false)
  })

  it("fails closed when a compiled validator throws at call time (recursive $ref)", async () => {
    // Given a paired session whose tool advertises a self-recursive $ref schema
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session, "the-token", [
      {
        name: "recursive_tool",
        description: "x",
        inputSchema: {
          $defs: {
            Node: {
              type: "object",
              properties: { child: { $ref: "#/$defs/Node" } },
            },
          },
          $ref: "#/$defs/Node",
        },
      },
    ])

    // When called with args deep enough to overflow the validator's stack
    let arg: Record<string, unknown> = { x: 1 }
    for (let i = 0; i < 50_000; i++) arg = { child: arg }
    const res = await session.callBrowserTool("recursive_tool", arg)

    // Then it is rejected, not relayed to the browser
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toMatch(/VALIDATION_ERROR/)
    expect(browser.sent.find((m) => m.type === "tool_call")).toBeUndefined()
  })
})

describe("BridgeSession — timer lifecycle", () => {
  it("settles a call once and leaks no timer on abort, dropping a late result", async () => {
    // Given a paired session with one in-flight call
    vi.useFakeTimers()
    const { session } = makeSession()
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    const baselineTimers = vi.getTimerCount()
    const ac = new AbortController()
    const result = session.callBrowserTool("list_cells", {}, ac.signal)
    const call = browser.sent.find((m) => m.type === "tool_call")
    if (call?.type !== "tool_call") throw new Error("no tool_call")
    expect(vi.getTimerCount()).toBe(baselineTimers + 1)

    // When the caller aborts and a late tool_result arrives for the same call
    ac.abort()
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: call.requestId,
      content: [{ type: "text", text: "late" }],
      isError: false,
    })

    // Then it settles once as cancelled, drops the late result, and leaks no timer
    const out = await result
    expect(out.isError).toBe(true)
    expect(out.content[0]?.text).toMatch(/cancelled/)
    expect(vi.getTimerCount()).toBe(baselineTimers)
  })
})

describe("BridgeSession — agent channel", () => {
  const agentInfo = { id: "claude", label: "Claude Code", cwd: "/work" }

  const makeAgentChannel = () => ({
    info: agentInfo,
    turnSignalFor: vi.fn(),
    handleBrowserMessage: vi.fn(),
    handleRejectedMessage: vi.fn(),
    onBrowserAttached: vi.fn(),
    onBrowserDetached: vi.fn(),
    onPingSent: vi.fn(),
  })

  const agentPrompt: AgentPromptMessage = {
    v: MCP_BRIDGE_VERSION,
    type: "agent_prompt",
    conversationId: "c1",
    turnId: "t1",
    prompt: [{ type: "text", text: "hi" }],
  }

  it("names the agent in the pairing link and the hello_ack, and tells the agent when the console pairs and leaves", () => {
    // Given a session with an agent channel
    const { session } = makeSession()
    const channel = makeAgentChannel()
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()

    // When a console pairs, then its socket closes
    const link = new URL(session.buildDeepLink())
    session.attachBrowser(browser.conn)
    const attachedBeforeHello = channel.onBrowserAttached.mock.calls.length
    sendHello(session)
    const ack = browser.sent.find((m) => m.type === "hello_ack")
    const detachedWhilePaired = channel.onBrowserDetached.mock.calls.length
    session.handleSocketClose(browser.conn)

    // Then
    expect(link.searchParams.get("mcp-agent")).toBe("Claude Code")
    expect(link.searchParams.get("mcp-agent-cwd")).toBe("/work")
    expect(ack).toMatchObject({ type: "hello_ack", agent: agentInfo })
    expect(attachedBeforeHello).toBe(0)
    expect(channel.onBrowserAttached).toHaveBeenCalledTimes(1)
    expect(detachedWhilePaired).toBe(0)
    expect(channel.onBrowserDetached).toHaveBeenCalledTimes(1)
  })

  it("passes on agent frames only from a paired console, and only well formed ones", () => {
    // Given a session with an agent channel and a connected console
    const log = vi.fn()
    const { session } = makeSession({ log })
    const channel = makeAgentChannel()
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)

    const agentCancel = {
      v: MCP_BRIDGE_VERSION,
      type: "agent_cancel" as const,
      conversationId: "c1",
      turnId: "t1",
    }

    // When the console sends a prompt before its hello, then a malformed one,
    // a well formed one and a Stop after it
    session.handleMessage(agentPrompt)
    sendHello(session)
    session.handleMessage({ ...agentPrompt, conversationId: "" })
    session.handleMessage(agentPrompt)
    session.handleMessage(agentCancel)

    // Then only the well formed frames from the paired console reach the agent,
    // with all they say
    expect(channel.handleBrowserMessage.mock.calls).toEqual([
      [agentPrompt],
      [agentCancel],
    ])
    expect(log).toHaveBeenCalledWith("WARN", "agent frame rejected: malformed")
  })

  it("sends agent frames only to a paired console, and names the conversation of a tool call", async () => {
    // Given a session with an agent channel and a live turn on c1
    const { session } = makeSession()
    const channel = makeAgentChannel()
    const activeTurn = new AbortController()
    channel.turnSignalFor.mockImplementation((conversationId) =>
      conversationId === "c1" ? activeTurn.signal : undefined,
    )
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()
    const status: AgentStatusMessage = {
      v: MCP_BRIDGE_VERSION,
      type: "agent_status",
      state: "ready",
      config: null,
      error: null,
      commands: [],
      acceptsImages: false,
    }

    // When the agent sends before a console connects, while it connects, and
    // once it has paired, then calls a tool
    const sentUnconnected = session.sendToBrowser(status)
    session.attachBrowser(browser.conn)
    const sentBeforeHello = session.sendToBrowser(status)
    sendHello(session)
    const sentPaired = session.sendToBrowser(status)
    const ac = new AbortController()
    const call = session.callBrowserTool("list_cells", {}, ac.signal, "c1")
    ac.abort()
    await call

    // Then only the paired console gets the frame, and the call names "c1"
    expect(sentUnconnected).toBe(false)
    expect(sentBeforeHello).toBe(false)
    expect(sentPaired).toBe(true)
    expect(browser.sent.filter((m) => m.type === "agent_status")).toHaveLength(
      1,
    )
    expect(browser.sent.find((m) => m.type === "tool_call")).toMatchObject({
      name: "list_cells",
      conversationId: "c1",
    })
  })

  it.each([
    {
      label: "conversationId is omitted",
      conversationId: undefined,
      turnSignal: () => new AbortController().signal,
    },
    {
      label: "no turn is active",
      conversationId: "c1",
      turnSignal: () => undefined,
    },
    {
      label: "the turn was stopped",
      conversationId: "c1",
      turnSignal: () => AbortSignal.abort(),
    },
  ])(
    "rejects a chat-mode tool call when $label",
    async ({ conversationId, turnSignal }) => {
      // Given a paired session in chat mode
      const { session } = makeSession()
      const channel = makeAgentChannel()
      channel.turnSignalFor.mockImplementation(turnSignal)
      session.attachAgentChannel(channel)
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      sendHello(session)

      // When a tool is called without a live non-aborted turn
      const result = await session.callBrowserTool(
        "list_cells",
        {},
        undefined,
        conversationId,
      )

      // Then it fails closed without dispatching to the browser
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toMatch(/^CANCELLED: /)
      expect(browser.sent.some((m) => m.type === "tool_call")).toBe(false)
    },
  )

  it("opens a console served under a path at that path", () => {
    // Given
    const { session } = makeSession({
      consoleOrigin: "https://questdb.acme.io/questdb/",
    })

    // When
    const link = new URL(session.buildDeepLink())

    // Then
    expect(`${link.origin}${link.pathname}`).toBe(
      "https://questdb.acme.io/questdb/",
    )
    expect(link.searchParams.get("mcp-pair")).toBe("1")
  })

  it("tells the agent whether the console that pairs is the one that left", () => {
    // Given a session with an agent channel and a paired console
    const { session } = makeSession()
    const channel = makeAgentChannel()
    session.attachAgentChannel(channel)
    const first = makeFakeBrowser()
    session.attachBrowser(first.conn)
    sendHello(session)
    const issued = getSessionId(session)

    // When the same console takes over its stale socket, then leaves and
    // comes back, then a reloaded page pairs without the session it had
    const takeover = makeFakeBrowser()
    session.attachBrowser(takeover.conn, issued)
    sendHello(session)
    session.handleSocketClose(takeover.conn)
    const back = makeFakeBrowser()
    session.attachBrowser(back.conn, issued)
    sendHello(session)
    session.handleSocketClose(back.conn)
    const reloaded = makeFakeBrowser()
    session.attachBrowser(reloaded.conn)
    sendHello(session)
    session.handleSocketClose(reloaded.conn)
    const stranger = makeFakeBrowser()
    session.attachBrowser(stranger.conn, "some-other-session")
    sendHello(session)

    // Then
    expect(
      channel.onBrowserAttached.mock.calls.map((args): unknown => args[0]),
    ).toEqual([false, true, true, false, false])
  })

  it.each(
    ["its hello", "the answer to its hello"].flatMap((lost) => [
      { lost, isNoticed: true },
      { lost, isNoticed: false },
    ]),
  )(
    "takes back a console whose first reconnect lost $lost (the server noticed the loss: $isNoticed)",
    async ({ lost, isNoticed }) => {
      // Given a tool call of a console whose connection was cut
      vi.useFakeTimers()
      const { session } = makeSession({ getDeadlineMs: () => null })
      const channel = makeAgentChannel()
      channel.turnSignalFor.mockReturnValue(new AbortController().signal)
      session.attachAgentChannel(channel)
      const first = makeFakeBrowser()
      session.attachBrowser(first.conn)
      sendHello(session)
      const issued = getSessionId(session)
      const result = session.callBrowserTool("list_cells", {}, undefined, "c1")
      const call = first.sent.find((m) => m.type === "tool_call") as {
        requestId: string
      }
      session.handleSocketClose(first.conn)

      // When its first reconnect dies, so that it still has the ID it was
      // issued, and it tries again
      const retry = makeFakeBrowser()
      session.attachBrowser(retry.conn, issued)
      if (lost !== "its hello") sendHello(session)
      if (isNoticed) session.handleSocketClose(retry.conn)
      const back = makeFakeBrowser()
      const accepted = session.attachBrowser(back.conn, issued)
      sendHello(session)
      session.handleSocketClose(retry.conn)

      // Then it is the same console, which can still answer the call
      expect(accepted).toBe("accepted")
      expect(back.sent.find((m) => m.type === "hello_ack")).toMatchObject({
        resumed: true,
        sessionId: issued,
      })
      expect(channel.onBrowserAttached.mock.lastCall?.[0]).toBe(true)
      vi.advanceTimersByTime(9_000)
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: "ok" }],
      })
      expect((await result).content[0].text).toBe("ok")
    },
  )

  it("does not let a console that comes back replace another one that is connecting", () => {
    // Given a console that left, and a new page that has not said hello yet
    const { session } = makeSession()
    const first = makeFakeBrowser()
    session.attachBrowser(first.conn)
    sendHello(session)
    const issued = getSessionId(session)
    session.handleSocketClose(first.conn)
    session.attachBrowser(makeFakeBrowser().conn)

    // When
    const accepted = session.attachBrowser(makeFakeBrowser().conn, issued)

    // Then
    expect(accepted).toBe("superseded")
  })

  const resume = {
    lastSeq: 7,
    turns: [
      { conversationId: "c1", turnId: "t1", cancelled: true as const },
      { conversationId: "c1", turnId: "t2" },
    ],
  }

  it.each<{ sent: string; agentResume: unknown; passedOn?: AgentResume }>([
    { sent: "what it has", agentResume: resume, passedOn: resume },
    { sent: "nothing on it", agentResume: undefined },
    { sent: "a wrong number", agentResume: { ...resume, lastSeq: -1 } },
  ])(
    "pairs a returning console that sends $sent, and passes on only what is well formed",
    ({ agentResume, passedOn }) => {
      // Given a console that was paired
      const log = vi.fn()
      const { session } = makeSession({ log })
      const channel = makeAgentChannel()
      session.attachAgentChannel(channel)
      const first = makeFakeBrowser()
      session.attachBrowser(first.conn)
      sendHello(session)
      const issued = getSessionId(session)
      session.handleSocketClose(first.conn)

      // When
      const back = makeFakeBrowser()
      session.attachBrowser(back.conn, issued)
      sendHello(
        session,
        undefined,
        undefined,
        undefined,
        undefined,
        agentResume as AgentResume,
      )

      // Then
      expect(back.sent.find((m) => m.type === "hello_ack")).toMatchObject({
        resumed: true,
      })
      expect(channel.onBrowserAttached.mock.lastCall).toEqual([true, passedOn])
      expect(log.mock.calls.filter(([level]) => level === "WARN")).toHaveLength(
        passedOn || agentResume === undefined ? 0 : 1,
      )
    },
  )

  it("tells the agent once the console answered a ping", () => {
    // Given a paired console and a ping
    vi.useFakeTimers()
    const { session } = makeSession()
    const channel = makeAgentChannel()
    const onAnswered = vi.fn()
    channel.onPingSent.mockReturnValue(onAnswered)
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    vi.advanceTimersByTime(5_000)
    const ping = browser.sent.find((m) => m.type === "ping")!
    const pong = { ...ping, type: "pong" as const }

    // When it answers another one, then this one, twice
    session.handleMessage({ ...pong, nonce: "other" })
    const answeredTooEarly = onAnswered.mock.calls.length
    session.handleMessage(pong)
    session.handleMessage(pong)

    // Then
    expect(answeredTooEarly).toBe(0)
    expect(onAnswered).toHaveBeenCalledTimes(1)
  })

  it("passes a rejected prompt or answer on to the agent channel, so the console gets an answer", () => {
    // Given a session with an agent channel and a paired console
    const { session } = makeSession()
    const channel = makeAgentChannel()
    session.attachAgentChannel(channel)
    session.attachBrowser(makeFakeBrowser().conn)
    sendHello(session)

    // When the console sends frames that fail validation
    session.handleMessage({
      ...agentPrompt,
      prompt: [{ type: "text", text: "x".repeat(1_000_001) }],
    })
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_question_answer",
      requestId: "r1",
      answers: Object.fromEntries(
        Array.from({ length: 51 }, (_, i) => [`f${i}`, "a"]),
      ),
    })
    session.handleMessage({ ...agentPrompt, turnId: "" })

    // Then the prompt and the answer are rejected by id; a frame without one
    // is only dropped
    expect(channel.handleBrowserMessage).not.toHaveBeenCalled()
    expect(channel.handleRejectedMessage.mock.calls).toEqual([
      [
        expect.objectContaining({
          type: "agent_prompt",
          conversationId: "c1",
          turnId: "t1",
          reason: expect.stringContaining("could not be sent") as string,
        }),
      ],
      [
        expect.objectContaining({
          type: "agent_question_answer",
          requestId: "r1",
          reason: expect.stringContaining("could not be sent") as string,
        }),
      ],
    ])
  })

  it.each<{
    agent: string
    answers: boolean
    statuses: [AgentState, AgentToolsState, LastMessage, string?][]
    printed: RegExp[]
  }>([
    {
      agent: "ready agent in a console without agent chat",
      answers: false,
      statuses: [["ready", "listed", null]],
      printed: [/does not work in the AI Assistant yet.*Update QuestDB/],
    },
    {
      agent: "ready agent that answers a message",
      answers: true,
      statuses: [
        ["ready", "listed", null],
        ["ready", "listed", "answered"],
      ],
      printed: [/is ready in the Web Console/, /^Connected: /],
    },
    {
      agent: "agent that is still starting",
      answers: true,
      statuses: [["starting", "unknown", null]],
      printed: [],
    },
    {
      agent: "signed-out agent that refuses each message until it recovers",
      answers: true,
      statuses: [
        ["ready", "listed", null],
        ["error", "listed", "failed", "Sign in first."],
        ["starting", "unknown", "failed"],
        ["ready", "unknown", "failed"],
        ["ready", "listed", "failed"],
        ["error", "listed", "failed", "Sign in first."],
        ["ready", "listed", "failed"],
        ["ready", "listed", "answered"],
        ["starting", "unknown", null],
        ["ready", "unknown", null],
      ],
      printed: [
        /is ready in the Web Console/,
        /does not work.*Sign in first\./,
        /^Connected: /,
      ],
    },
    {
      agent: "agent that stops before it loaded its QuestDB tools",
      answers: true,
      statuses: [
        ["ready", "unknown", null],
        ["error", "unknown", null, "The agent stopped."],
        ["starting", "unknown", null],
        ["ready", "unknown", null],
      ],
      printed: [
        /is ready in the Web Console/,
        /does not work.*The agent stopped\./,
        /is ready in the Web Console/,
      ],
    },
    {
      agent: "agent whose QuestDB tools fail with every message",
      answers: true,
      statuses: [
        ["ready", "unknown", null],
        ["error", "failed", null, "No tools."],
        ["starting", "failed", null],
        ["ready", "failed", null],
        ["error", "failed", null, "No tools."],
      ],
      printed: [/is ready in the Web Console/, /does not work.*No tools\./],
    },
    {
      agent: "agent that answers without the QuestDB tools, then stops",
      answers: true,
      statuses: [
        ["ready", "unknown", null],
        ["ready", "missing", "answered"],
        ["ready", "missing", "answered"],
        // Its sessions are forgotten before its state changes
        ["ready", "missing", null],
        ["error", "unknown", null, "The agent stopped."],
      ],
      printed: [
        /is ready in the Web Console/,
        /answered without the QuestDB tools.*tool allowlist/,
        /does not work.*The agent stopped\./,
      ],
    },
  ])(
    "tells the terminal once about each state of a $agent",
    ({ answers, statuses, printed }) => {
      // Given a session whose agent channel connect watches
      vi.useFakeTimers()
      const { session } = makeSession()
      const print = vi.fn<(lines: string[]) => void>()
      const watched = watchConsoleAgentChat(makeAgentChannel(), print)
      session.attachAgentChannel(watched)
      const browser = makeFakeBrowser()
      session.attachBrowser(browser.conn)
      const settle = (seen: typeof statuses) => {
        if (answers)
          session.handleMessage({
            v: MCP_BRIDGE_VERSION,
            type: "agent_settings",
            model: null,
            effort: null,
          })
        for (const [state, tools, lastMessage, error = null] of seen)
          watched.onAgentStatus(
            {
              v: MCP_BRIDGE_VERSION,
              type: "agent_status",
              state,
              error,
              config: null,
            },
            tools,
            lastMessage,
          )
        vi.advanceTimersByTime(CONSOLE_AGENT_CHAT_WAIT_MS)
      }

      // When the console pairs, then reconnects with the session it was issued
      sendHello(session)
      settle(statuses)
      const issued = getSessionId(session)
      session.handleSocketClose(browser.conn)
      session.attachBrowser(makeFakeBrowser().conn, issued)
      sendHello(session)
      settle(statuses.slice(-1))

      // Then each state is printed once
      expect(print.mock.calls.map(([lines]) => lines.join(" "))).toEqual(
        printed.map((line) => expect.stringMatching(line) as string),
      )
    },
  )

  it("omits the AI Assistant restart hint when the error requires restarting connect", () => {
    // Given an Antigravity session using GEMINI_API_KEY
    const { session } = makeSession()
    const print = vi.fn<(lines: string[]) => void>()
    const watched = watchConsoleAgentChat(makeAgentChannel(), print)
    session.attachAgentChannel(watched)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)
    sendHello(session)
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "agent_settings",
      model: null,
      effort: null,
    })

    // When the agent fails with the GEMINI_API_KEY error that tells the user to restart connect
    const apiKeyError = describeAgentError(
      { code: -32000 },
      {
        id: "antigravity",
        label: "Antigravity",
        command: "agy",
        args: [],
        env: {},
        authMethodId: "gemini-api-key",
      },
    )
    watched.onAgentStatus(
      {
        v: MCP_BRIDGE_VERSION,
        type: "agent_status",
        state: "error",
        error: apiKeyError,
        config: null,
      },
      "unknown",
      null,
    )

    // Then the terminal does not contradict the error by offering to restart from the AI Assistant
    expect(print).toHaveBeenLastCalledWith([
      `Claude Code does not work in the AI Assistant. ${apiKeyError}`,
    ])

    // When a regular agent error occurs later
    watched.onAgentStatus(
      {
        v: MCP_BRIDGE_VERSION,
        type: "agent_status",
        state: "error",
        error: "The agent stopped.",
        config: null,
      },
      "unknown",
      null,
    )

    // Then the AI Assistant restart hint is still printed
    expect(print).toHaveBeenLastCalledWith([
      "Claude Code does not work in the AI Assistant. The agent stopped.",
      "You can start it again from the AI Assistant.",
    ])
  })

  it("reports a frame for a closing socket as not sent", () => {
    // Given a paired console whose socket starts to close
    const { session } = makeSession()
    const socket = {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      send: vi.fn(),
      close: () => {},
      terminate: () => {},
    }
    session.attachBrowser(createBrowserConn(socket, {}))
    sendHello(session)
    socket.readyState = WebSocket.CLOSING
    socket.send.mockClear()

    // When the agent sends a frame before the close event
    const sent = session.sendToBrowser({
      v: MCP_BRIDGE_VERSION,
      type: "agent_turn_end",
      conversationId: "c1",
      turnId: "t1",
      result: { outcome: "completed", stopReason: "end_turn", usage: null },
    })

    // Then it is reported as not sent, so the agent keeps it
    expect(session.getState()).toBe("S1")
    expect(sent).toBe(false)
    expect(socket.send).not.toHaveBeenCalled()
  })

  it.each(
    BUNDLED_FUNCTIONAL_TOOLS.filter(({ description }) =>
      description.includes("get_pairing_credentials"),
    ),
  )("gives $name chat recovery before and after hello", (tool) => {
    // Given a console with newer tool details but the same terminal guidance
    const { session } = makeSession()
    const live = { ...tool, description: `${tool.description} Console detail.` }

    // When chat discovers the tool before and after the console connects
    const warm = session.getChatTools().find((t) => t.name === tool.name)
    session.attachBrowser(makeFakeBrowser().conn)
    sendHello(session, "the-token", [live])
    const [connected] = session.getChatTools()

    // Then only the recovery paragraph changes, not the console's details
    expect(warm?.description).not.toMatch(
      /get_pairing_credentials|wait_for_pairing/,
    )
    expect(warm?.description).toMatch(
      /BRIDGE_NOT_PAIRED.*retry .*once after a short wait/i,
    )
    expect(warm?.description).toContain(tool.description.split("\n\n")[1])
    expect(connected.description).toBe(`${warm?.description} Console detail.`)
  })

  it("exposes time-range and global-variable tools with read/overwrite annotations before and after hello", () => {
    // Given a chat-mode session with an attached agent channel
    const { session } = makeSession()
    session.attachAgentChannel(makeAgentChannel())
    const expectedAnnotations = {
      set_cell_time_range: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      get_global_variables: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      apply_global_variables: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
    } as const
    const targetNames = Object.keys(expectedAnnotations) as Array<
      keyof typeof expectedAnnotations
    >

    // When chat reads the warm catalog before hello
    const warmByName = new Map(
      session.getChatTools().map((tool) => [tool.name, tool]),
    )

    // Then all three tools are advertised with their read/overwrite annotations
    for (const name of targetNames) {
      expect(warmByName.get(name)?.annotations).toEqual(
        expectedAnnotations[name],
      )
    }

    // When a console pairs and advertises those tools (without annotations on the wire)
    const liveTools: ToolSchema[] = targetNames.map((name) => {
      const bundled = BUNDLED_CHAT_TOOLS.find((tool) => tool.name === name)
      if (!bundled) throw new Error(`${name} missing from BUNDLED_CHAT_TOOLS`)
      return {
        name: bundled.name,
        description: `${bundled.description} Live detail.`,
        inputSchema: bundled.inputSchema,
      }
    })
    session.attachBrowser(makeFakeBrowser().conn)
    sendHello(session, "the-token", liveTools)
    const liveByName = new Map(
      session.getChatTools().map((tool) => [tool.name, tool]),
    )

    // Then the live catalog keeps all three tools and applies the same annotations
    expect(liveByName.size).toBe(targetNames.length)
    for (const name of targetNames) {
      expect(liveByName.get(name)?.annotations).toEqual(
        expectedAnnotations[name],
      )
      expect(liveByName.get(name)?.description).toContain("Live detail.")
    }
  })

  it("adapts null fields and refuses unsupported non-null fields in chat mode (including ai-only tools)", async () => {
    // Given a chat-mode session with an active turn on c1 paired to an older Console
    const { session } = makeSession()
    const channel = makeAgentChannel()
    const activeTurn = new AbortController()
    channel.turnSignalFor.mockImplementation((conversationId) =>
      conversationId === "c1" ? activeTurn.signal : undefined,
    )
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)

    const timeRangeTool = BUNDLED_CHAT_TOOLS.find(
      (tool) => tool.name === "set_cell_time_range",
    )
    const suggestTool = BUNDLED_CHAT_TOOLS.find(
      (tool) => tool.name === "suggest_query",
    )
    if (!timeRangeTool || !suggestTool) throw new Error("bundled tools missing")

    const olderTimeRangeSchema = JSON.parse(
      JSON.stringify(timeRangeTool.inputSchema),
    ) as {
      properties: Record<string, unknown>
      required: string[]
    }
    delete olderTimeRangeSchema.properties.time_shift
    olderTimeRangeSchema.required = olderTimeRangeSchema.required.filter(
      (field) => field !== "time_shift",
    )

    const olderSuggestSchema = {
      type: "object",
      additionalProperties: false,
      properties: {},
      required: [],
    }

    sendHello(session, "the-token", [
      {
        name: timeRangeTool.name,
        description: timeRangeTool.description,
        inputSchema: olderTimeRangeSchema,
      },
      {
        name: suggestTool.name,
        description: suggestTool.description,
        inputSchema: olderSuggestSchema,
      },
    ])

    // When calling with null for unsupported fields in chat mode
    const timeRangeNullPending = session.callBrowserTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-1h", to: "now" },
        time_shift: null,
      },
      undefined,
      "c1",
    )
    const timeRangeCall = browser.sent.at(-1)
    expect(timeRangeCall).toMatchObject({
      type: "tool_call",
      name: "set_cell_time_range",
      conversationId: "c1",
      arguments: {
        buffer_id: 1,
        cell_id: "c",
        time_range: { from: "now-1h", to: "now" },
      },
    })
    if (timeRangeCall?.type !== "tool_call") throw new Error("no tool_call")
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: timeRangeCall.requestId,
      content: [{ type: "text", text: '{"ok":true}' }],
      isError: false,
    })
    expect((await timeRangeNullPending).isError).toBe(false)

    const suggestNullPending = session.callBrowserTool(
      "suggest_query",
      { query: null },
      undefined,
      "c1",
    )
    const suggestCall = browser.sent.at(-1)
    expect(suggestCall).toMatchObject({
      type: "tool_call",
      name: "suggest_query",
      conversationId: "c1",
      arguments: {},
    })
    if (suggestCall?.type !== "tool_call") throw new Error("no tool_call")
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "tool_result",
      requestId: suggestCall.requestId,
      content: [{ type: "text", text: '{"ok":true}' }],
      isError: false,
    })
    expect((await suggestNullPending).isError).toBe(false)

    // And when calling with non-null unsupported fields in chat mode
    const sentBeforeRefusals = browser.sent.length
    const refusedTimeShift = await session.callBrowserTool(
      "set_cell_time_range",
      {
        buffer_id: 1,
        cell_id: "c",
        time_range: null,
        time_shift: "-1d",
      },
      undefined,
      "c1",
    )
    const refusedSuggest = await session.callBrowserTool(
      "suggest_query",
      { query: "select 1" },
      undefined,
      "c1",
    )

    // Then both are refused by field name without dispatching to the browser
    expect(refusedTimeShift.isError).toBe(true)
    expect(refusedTimeShift.content[0]?.text).toBe(
      "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
        "these arguments: time_shift. Omit them or pair with a newer Console.",
    )
    expect(refusedSuggest.isError).toBe(true)
    expect(refusedSuggest.content[0]?.text).toBe(
      "VALIDATION_ERROR: The paired QuestDB Web Console does not support " +
        "these arguments: query. Omit them or pair with a newer Console.",
    )
    expect(browser.sent).toHaveLength(sentBeforeRefusals)
  })

  it("cancels a delayed apply_global_variables call on turn stop while preserving conversationId and 300s deadline", async () => {
    // Given a chat-mode session using real tool deadlines and an active turn on c1
    const { session } = makeSession({ getDeadlineMs: toolDeadlineMs })
    const channel = makeAgentChannel()
    const activeTurn = new AbortController()
    channel.turnSignalFor.mockImplementation((conversationId) =>
      conversationId === "c1" ? activeTurn.signal : undefined,
    )
    session.attachAgentChannel(channel)
    const browser = makeFakeBrowser()
    session.attachBrowser(browser.conn)

    const applyGlobals = BUNDLED_CHAT_TOOLS.find(
      (tool) => tool.name === "apply_global_variables",
    )
    if (!applyGlobals) throw new Error("apply_global_variables missing")
    sendHello(session, "the-token", [
      {
        name: applyGlobals.name,
        description: applyGlobals.description,
        inputSchema: applyGlobals.inputSchema,
      },
    ])

    // When a delayed apply_global_variables call starts and the user stops the turn
    const pending = session.callBrowserTool(
      "apply_global_variables",
      {
        variables: [],
        expected_revision: 1,
        time_range: null,
      },
      undefined,
      "c1",
    )
    const call = browser.sent.find((m) => m.type === "tool_call")
    expect(call).toMatchObject({
      type: "tool_call",
      name: "apply_global_variables",
      conversationId: "c1",
      deadlineMs: 300_000,
    })
    if (call?.type !== "tool_call") throw new Error("no tool_call")

    activeTurn.abort()
    const result = await pending

    // Then the call settles as CANCELLED, sends cancel to the browser, and drops late results
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toMatch(/^CANCELLED: /)
    expect(result.content[0]?.text).toMatch(/do NOT retry/)
    expect(browser.sent.find((m) => m.type === "cancel")).toEqual({
      v: MCP_BRIDGE_VERSION,
      type: "cancel",
      requestId: call.requestId,
    })
    expect(() =>
      session.handleMessage({
        v: MCP_BRIDGE_VERSION,
        type: "tool_result",
        requestId: call.requestId,
        content: [{ type: "text", text: '{"applied":true}' }],
        isError: false,
      }),
    ).not.toThrow()
  })
})
