import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as acp from "@agentclientprotocol/sdk"
import { afterEach, onTestFinished, vi } from "vitest"
import type {
  AgentOutboundMessage,
  AgentQuestionMessage,
  AgentResume,
  AgentStatusMessage,
  AgentTurnEndMessage,
} from "../../agentProtocol.js"
import { AgentChat } from "../../agent/agentChat.js"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import type { AgentLaunch } from "../../agent/agentPresets.js"
import type { AnyMessage, Log } from "../../types.js"
import { BridgeSession } from "../../bridgeSession.js"
import { AgentSessionStore } from "../../agent/agentSessionStore.js"

export const FAKE_AGENT = fileURLToPath(
  new URL("../fixtures/fakeAgent.mjs", import.meta.url),
)

export type Harness = {
  chat: AgentChat
  outbox: AgentOutboundMessage[]
  failedSends: AgentOutboundMessage[]
  store: AgentSessionStore
  storePath: string
}

const chats: AgentChat[] = []
const folders: string[] = []

afterEach(async () => {
  await Promise.all(chats.splice(0).map((chat) => chat.stop()))
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true })
})

export type ChatOptions = {
  log?: Log
  storePath?: string
  launch?: Partial<AgentLaunch>
  mcpUrl?: string | ((route: string) => string)
  onMcpServerOffered?: (chat: AgentChat, route: string) => void
  // Whether the agent asks for the QuestDB tools when it opens a session.
  loadsTools?: boolean
  // Whether the console's socket takes a frame right now.
  writable?: (msg: AgentOutboundMessage) => boolean
  // Runs as the console learns that the agent has a message.
  onDispatched?: (chat: AgentChat, turnId: string) => void
  maxBufferedBytes?: number
  isPaired?: boolean
  secrets?: readonly string[]
}

export const startChat = async ({
  log = () => undefined,
  storePath,
  launch,
  mcpUrl = "http://127.0.0.1:1/mcp",
  onMcpServerOffered,
  loadsTools = true,
  writable = () => true,
  onDispatched,
  maxBufferedBytes,
  isPaired = true,
  secrets,
}: ChatOptions = {}): Promise<Harness> => {
  const folder = await mkdtemp(join(tmpdir(), "agent-chat-test-"))
  folders.push(folder)
  const path = storePath ?? join(folder, "sessions.json")
  const agent = {
    id: "fake",
    label: "Fake Agent",
    command: process.execPath,
    args: [FAKE_AGENT],
    env: {},
    ...launch,
  }
  const store = new AgentSessionStore(path, agent, "/tmp", log)
  const outbox: AgentOutboundMessage[] = []
  const failedSends: AgentOutboundMessage[] = []
  const chat = new AgentChat({
    info: { id: "fake", label: "Fake Agent", cwd: folder },
    launch: agent,
    questdbMcpServerFor: (route) => {
      if (loadsTools) chat.routeOf(route)!.toolsListed = true
      onMcpServerOffered?.(chat, route)
      return {
        type: "http",
        name: "questdb_console",
        url: typeof mcpUrl === "string" ? `${mcpUrl}/${route}` : mcpUrl(route),
        headers: [{ name: "Authorization", value: "Bearer test" }],
      }
    },
    store,
    send: (msg) => {
      if (!writable(msg)) {
        failedSends.push(msg)
        return false
      }
      outbox.push(msg)
      if ("seq" in msg && msg.seq) handled.set(chat, msg.seq)
      for (const turnId of dispatchedTurns([msg])) onDispatched?.(chat, turnId)
      return true
    },
    log,
    secrets,
    maxBufferedBytes,
  })
  chats.push(chat)
  if (isPaired) chat.onBrowserAttached(false)
  chat.start()
  return { chat, outbox, failedSends, store, storePath: path }
}

// The number of the last frame that each chat's console handled.
export const handled = new WeakMap<AgentChat, number>()

// The same console is back, and says what it has.
export const comeBack = (
  chat: AgentChat,
  { lastSeq = handled.get(chat) ?? 0, turns = [] }: Partial<AgentResume> = {},
) => chat.onBrowserAttached(true, { lastSeq, turns })

export const createBridge = () => {
  const session = new BridgeSession({
    token: "test",
    getPort: () => 1,
    getDeadlineMs: () => 300_000,
  })
  const sent: AnyMessage[] = []
  const attach = (lastSessionId?: string) => {
    const conn = {
      send: (message: AnyMessage) => {
        sent.push(message)
        return true
      },
      close: () => undefined,
      terminate: () => undefined,
    }
    session.attachBrowser(conn, lastSessionId)
    return () => session.handleSocketClose(conn)
  }
  const hello = (agentResume?: AgentResume) => {
    session.handleMessage({
      v: MCP_BRIDGE_VERSION,
      type: "hello",
      token: "test",
      userAgent: "test",
      expectedBridgeVersion: MCP_BRIDGE_VERSION,
      consoleOrigin: "http://127.0.0.1:9000",
      tools: [],
      permissions: { grantSchemaAccess: true, read: true, write: false },
      agentResume,
    })
    const pairing = session.getPairingSnapshot()
    if (!pairing.paired) throw new Error("expected paired")
    return pairing.sessionId
  }
  return { session, sent, attach, hello }
}

// Runs the chat against an agent in this process, in place of one on stdio.
export const useAgent = (app: acp.AgentApp) => {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { connect } = acp.ClientApp.prototype
  const spy = vi
    .spyOn(acp.ClientApp.prototype, "connect")
    .mockImplementation(function (this: acp.ClientApp) {
      return connect.call(this, app)
    })
  onTestFinished(() => spy.mockRestore())
}

export const agentThat = (
  answer: (request: {
    client: acp.AgentContext
    params: acp.PromptRequest
  }) => acp.PromptResponse | Promise<acp.PromptResponse>,
) =>
  acp
    .agent()
    .onRequest("initialize", () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
    }))
    .onRequest("session/new", () => ({ sessionId: "s" }))
    .onRequest("session/prompt", answer)

export const say = (
  sessionId: string,
  text: string,
): acp.SessionNotification => ({
  sessionId,
  update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  },
})

export const newFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "agent-chat-test-"))
  folders.push(folder)
  return folder
}

export const pick = (
  chat: AgentChat,
  model: string | null,
  effort: string | null = null,
) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_settings",
    model,
    effort,
  })

export const stopTurn = (
  chat: AgentChat,
  conversationId: string,
  turnId?: string,
) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_cancel",
    conversationId,
    turnId,
  })

export const restartAgent = (chat: AgentChat) =>
  chat.handleBrowserMessage({ v: MCP_BRIDGE_VERSION, type: "agent_restart" })

export const answerQuestion = (
  chat: AgentChat,
  requestId: string,
  answers: Record<string, string | string[]> | null,
) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_question_answer",
    requestId,
    answers,
  })

export const prompt = (chat: AgentChat, conversationId: string, text: string) =>
  chat.handleBrowserMessage({
    v: MCP_BRIDGE_VERSION,
    type: "agent_prompt",
    conversationId,
    turnId: `${conversationId}-${text}`,
    prompt: [{ type: "text", text }],
  })

export const waitFor = <T extends AgentOutboundMessage>(
  outbox: AgentOutboundMessage[],
  predicate: (msg: AgentOutboundMessage) => msg is T,
): Promise<T> =>
  vi.waitFor(
    () => {
      const found = outbox.find(predicate)
      if (!found) throw new Error("not yet")
      return found
    },
    { timeout: 10_000, interval: 20 },
  )

export const turnEnd =
  (conversationId: string) =>
  (msg: AgentOutboundMessage): msg is AgentTurnEndMessage =>
    msg.type === "agent_turn_end" && msg.conversationId === conversationId

export const dispatchedTurns = (outbox: AgentOutboundMessage[]) =>
  outbox.flatMap((msg) =>
    msg.type === "agent_update" && msg.update.kind === "dispatched"
      ? [msg.turnId]
      : [],
  )

export const isReady = (msg: AgentOutboundMessage): msg is AgentStatusMessage =>
  msg.type === "agent_status" && msg.state === "ready"

export const isError = (msg: AgentOutboundMessage): msg is AgentStatusMessage =>
  msg.type === "agent_status" && msg.state === "error"

export const isQuestion = (
  msg: AgentOutboundMessage,
): msg is AgentQuestionMessage => msg.type === "agent_question"

export const endOfTurn =
  (turnId: string) =>
  (msg: AgentOutboundMessage): msg is AgentTurnEndMessage =>
    msg.type === "agent_turn_end" && msg.turnId === turnId

export const configOf = (
  outbox: AgentOutboundMessage[],
  conversationId: string,
) => outbox.filter(isReady).at(-1)?.conversationConfigs?.[conversationId]

export const replyText = (
  outbox: AgentOutboundMessage[],
  conversationId: string,
) =>
  outbox
    .flatMap((msg) =>
      msg.type === "agent_update" &&
      msg.conversationId === conversationId &&
      msg.update.kind === "message_chunk"
        ? [msg.update.text]
        : [],
    )
    .join("")

export const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const pidsIn = (path: string): number[] =>
  existsSync(path)
    ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(Number)
    : []

// An MCP stand-in that answers every tool call with the route it came in on.
const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

export const startRouteEcho = async (): Promise<{ url: string }> => {
  const server = createServer((req, res) => {
    const route = (req.url ?? "").split("/").pop() ?? ""
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: route }] },
      }),
    )
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  return { url: `http://127.0.0.1:${address.port}/mcp` }
}

export const startStreaming = async (launch: Partial<AgentLaunch> = {}) => {
  const harness = await startChat({ launch })
  prompt(harness.chat, "c1", "slow")
  await vi.waitFor(() => {
    if (replyText(harness.outbox, "c1").length < 3)
      throw new Error("not streaming yet")
  })
  return harness
}
