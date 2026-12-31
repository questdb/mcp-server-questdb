import type {
  AgentInboundMessage,
  AgentInfo,
  AgentOutboundMessage,
  AgentResume,
} from "./agentProtocol.js"

export type LogLevel = "ERROR" | "WARN" | "INFO" | "DEBUG"

export type Log = (level: LogLevel, ...args: unknown[]) => void

export type ToolSchema = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type ToolAnnotations = {
  readOnlyHint: boolean
  destructiveHint: boolean
  openWorldHint: boolean
}

export type AnnotatedToolSchema = ToolSchema & { annotations: ToolAnnotations }

export type ToolContent =
  | {
      type: "text"
      text: string
    }
  // A picture (get_cell_image): base64 PNG data without a data: prefix.
  | {
      type: "image"
      data: string
      mimeType: "image/png"
      // Absent, so code reading `.text` of any item gets undefined.
      text?: undefined
    }

export type ToolResultPayload = {
  content: ToolContent[]
  isError?: boolean
}

export type MCPPermissions = {
  grantSchemaAccess: boolean
  read: boolean
  write: boolean
}

export type HelloMessage = {
  v: string
  type: "hello"
  token: string
  userAgent: string
  expectedBridgeVersion: string
  consoleOrigin: string
  tools: ToolSchema[]
  permissions: MCPPermissions
  // Chat mode, from a console that comes back.
  agentResume?: AgentResume
}

export type HelloAckMessage = {
  v: string
  type: "hello_ack"
  sessionId: string
  heartbeatIntervalMs: number
  seenToolCount: number
  // Chat mode: the agent the console chats with.
  agent?: AgentInfo
  // Whether this agent pairing retained the previous console's active turns.
  resumed?: boolean
  // MCP mode: the coding agent that started this server (its MCP clientInfo
  // name). Never sent together with `agent`.
  mcpClient?: { name: string }
}

export type ToolCallMessage = {
  v: string
  type: "tool_call"
  requestId: string
  name: string
  arguments: Record<string, unknown>
  deadlineMs: number | null
  // Present when a local agent conversation made the call (agent mode).
  conversationId?: string
}

export type ToolResultMessage = {
  v: string
  type: "tool_result"
  requestId: string
  content: ToolContent[]
  isError?: boolean
}

export type PingMessage = {
  v: string
  type: "ping"
  nonce: string
}

export type PongMessage = {
  v: string
  type: "pong"
  nonce: string
}

export type CancelMessage = {
  v: string
  type: "cancel"
  requestId: string
}

export const WS_CLOSE_CODES = {
  superseded: 4001,
  token_invalid: 4002,
  major_version_mismatch: 4004,
  protocol_violation: 4005,
  user_disconnect: 4006,
  tab_closing: 4007,
} as const

export type AnyMessage =
  | HelloMessage
  | HelloAckMessage
  | ToolCallMessage
  | ToolResultMessage
  | PingMessage
  | PongMessage
  | CancelMessage
  | AgentInboundMessage
  | AgentOutboundMessage
