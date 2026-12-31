import { describe, expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import { tokensMatch } from "../sessionStore.js"
import {
  createBrowserConn,
  handleServerRuntimeError,
  type FatalErrorKind,
} from "../wsServer.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import type { AnyMessage } from "../types.js"

const ping: AnyMessage = { v: MCP_BRIDGE_VERSION, type: "ping", nonce: "n" }

const makeFakeSocket = (
  over: { readyState?: number; bufferedAmount?: number } = {},
) => {
  const sent: string[] = []
  let terminated = false
  return {
    readyState: over.readyState ?? WebSocket.OPEN,
    bufferedAmount: over.bufferedAmount ?? 0,
    send: (data: string) => {
      sent.push(data)
    },
    close: () => {},
    terminate: () => {
      terminated = true
    },
    get sent() {
      return sent
    },
    get terminated() {
      return terminated
    },
  }
}

describe("createBrowserConn — outbound send", () => {
  it("sends the serialized frame when the socket is open and under the buffer limit", () => {
    // Given an open socket with an empty outbound buffer
    const socket = makeFakeSocket()
    const conn = createBrowserConn(socket, {})

    // When a frame is sent
    const written = conn.send(ping)

    // Then it is serialized and written, and the socket is not terminated
    expect(written).toBe(true)
    expect(socket.sent).toEqual([JSON.stringify(ping)])
    expect(socket.terminated).toBe(false)
  })

  it("drops the frame and terminates when the outbound buffer is over the limit", () => {
    // Given a socket whose buffered amount exceeds the configured limit
    const socket = makeFakeSocket({ bufferedAmount: 11 })
    const log = vi.fn()
    const conn = createBrowserConn(socket, { bufferLimitBytes: 10, log })

    // When a frame is sent
    const written = conn.send(ping)

    // Then nothing is written, the socket is terminated, and it is logged
    expect(written).toBe(false)
    expect(socket.sent).toEqual([])
    expect(socket.terminated).toBe(true)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("overflow"),
    )
  })

  it("does not send when the socket is not open", () => {
    // Given a closing socket
    const socket = makeFakeSocket({ readyState: WebSocket.CLOSING })
    const conn = createBrowserConn(socket, {})

    // When a frame is sent
    const written = conn.send(ping)

    // Then nothing is written, and the caller is told
    expect(written).toBe(false)
    expect(socket.sent).toEqual([])
  })

  it("drops a single frame whose UTF-8 payload exceeds the buffer limit", () => {
    // Given an open socket with empty buffer and a message containing multibyte UTF-8
    const msg: AnyMessage = {
      v: MCP_BRIDGE_VERSION,
      type: "ping",
      nonce: "€€€",
    }
    const payload = JSON.stringify(msg)
    const byteLength = Buffer.byteLength(payload)
    // Confirm UTF-8 byte length exceeds UTF-16 code unit count so byteLength is tested
    expect(byteLength).toBeGreaterThan(payload.length)
    const socket = makeFakeSocket({ bufferedAmount: 0 })
    const log = vi.fn()
    const conn = createBrowserConn(socket, {
      bufferLimitBytes: byteLength - 1,
      log,
    })

    // When the frame is sent
    const written = conn.send(msg)

    // Then it is dropped, the socket is terminated, and overflow is logged
    expect(written).toBe(false)
    expect(socket.sent).toEqual([])
    expect(socket.terminated).toBe(true)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("overflow"),
    )
  })
})

describe("handleServerRuntimeError", () => {
  const fdCodes = ["EMFILE", "ENFILE"]

  for (const code of fdCodes) {
    it(`escalates ${code} as an fd-exhaustion fatal`, () => {
      // Given a runtime error signalling file-descriptor exhaustion
      const err = Object.assign(new Error(code), { code })
      const onFatalError = vi.fn<(kind: FatalErrorKind, err: Error) => void>()

      // When the error is handled
      handleServerRuntimeError(err, { onFatalError })

      // Then it is escalated to the fatal handler
      expect(onFatalError).toHaveBeenCalledWith("fd-exhaustion", err)
    })
  }

  it("does not escalate a non-fd-exhaustion error", () => {
    // Given an ordinary runtime error
    const err = Object.assign(new Error("reset"), { code: "ECONNRESET" })
    const onFatalError = vi.fn<(kind: FatalErrorKind, err: Error) => void>()

    // When the error is handled
    handleServerRuntimeError(err, { onFatalError })

    // Then the fatal handler is not called
    expect(onFatalError).not.toHaveBeenCalled()
  })

  it("warns when fd-exhaustion has no fatal handler registered", () => {
    // Given an fd-exhaustion error and no onFatalError handler
    const err = Object.assign(new Error("EMFILE"), { code: "EMFILE" })
    const log = vi.fn()

    // When the error is handled
    handleServerRuntimeError(err, { log })

    // Then it warns about the degraded state
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("degraded"),
    )
  })
})

describe("tokensMatch", () => {
  it("matches only the same token", () => {
    expect(tokensMatch("mcp-test-token", "mcp-test-token")).toBe(true)
    expect(tokensMatch("mcp-test-tokex", "mcp-test-token")).toBe(false)
    expect(tokensMatch("mcp-test-token", "mcp-test-toke")).toBe(false)
    expect(tokensMatch("", "mcp-test-token")).toBe(false)
  })

  it("returns false without throwing when UTF-16 length matches but UTF-8 byte length differs", () => {
    // Given an ASCII token and non-ASCII candidates with the same UTF-16 length
    const expected = "mcp-test-token"
    const latin1Candidate = "\u00e9".repeat(expected.length)
    const threeByteCandidate = "€".repeat(expected.length)
    expect(latin1Candidate.length).toBe(expected.length)
    expect(threeByteCandidate.length).toBe(expected.length)
    expect(Buffer.byteLength(latin1Candidate, "utf8")).not.toBe(
      Buffer.byteLength(expected, "utf8"),
    )

    // When compared
    // Then both return false cleanly
    expect(tokensMatch(latin1Candidate, expected)).toBe(false)
    expect(tokensMatch(threeByteCandidate, expected)).toBe(false)
  })
})
