import type * as acp from "@agentclientprotocol/sdk"
import { BUNDLED_CHAT_TOOLS } from "../bundledTools.js"
import { QUESTDB_MCP_SERVER_NAME } from "./questdbMcpHttpServer.js"

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const SERVER = escapeRegExp(QUESTDB_MCP_SERVER_NAME)

// The exact structured tool names agents give our MCP server's tools:
// Claude Code and Pi use `mcp__<server>__<tool>`, Codex `mcp.<server>.<tool>`,
// Antigravity `mcp_<server>_<8hex>_<tool>` (or `mcp_<server>_<tool>`),
// OpenCode `<server>_<tool>`, and Grok Build `<server>__<tool>`.
const MCP_QUESTDB_TOOL_NAME = new RegExp(
  `^(?:mcp__${SERVER}__|mcp\\.${SERVER}\\.|mcp_${SERVER}_(?:[0-9a-fA-F]{8}_)?)([a-z][a-z_]*)$`,
)
const DIRECT_QUESTDB_TOOL_NAME = new RegExp(`^${SERVER}__?([a-z][a-z_]*)$`)

const KNOWN_QUESTDB_TOOLS = new Set(BUNDLED_CHAT_TOOLS.map(({ name }) => name))

// Commands and file changes. The exact name of a known QuestDB tool counts
// before the kind, as an agent can tag any MCP call as "execute", like Codex.
// The kind decides only for an explicit MCP-prefixed name of no known tool,
// failing closed when kind is absent. Keep the kinds and this order aligned
// with the console's `agentToolCalls.ts`.
const LOCAL_ACTION_KINDS = new Set(["execute", "edit", "delete", "move"])

// Only the structured tool name identifies a QuestDB tool. The title is free
// text the agent writes (often the command or file path), so it never counts.
export const isQuestdbToolCall = (toolCall: acp.ToolCallUpdate): boolean => {
  const isLocalAction = !toolCall.kind || LOCAL_ACTION_KINDS.has(toolCall.kind)
  const rawName = typeof toolCall.name === "string" ? toolCall.name.trim() : ""
  const metaToolName = (
    toolCall._meta as { toolName?: unknown } | null | undefined
  )?.toolName
  const name =
    rawName || (typeof metaToolName === "string" ? metaToolName.trim() : "")
  if (!name) return false
  const mcpTool = MCP_QUESTDB_TOOL_NAME.exec(name)?.[1]
  if (mcpTool) return KNOWN_QUESTDB_TOOLS.has(mcpTool) || !isLocalAction
  const directTool = DIRECT_QUESTDB_TOOL_NAME.exec(name)?.[1]
  return !!directTool && KNOWN_QUESTDB_TOOLS.has(directTool)
}

// Only narrow a preference (allow_always -> allow_once), never widen
// allow_once to allow_always so non-QuestDB tools cannot persist lasting rules.
const allowOptionOf = (
  request: acp.RequestPermissionRequest,
  preferredKind: "allow_always" | "allow_once",
): acp.RequestPermissionResponse | null => {
  const option =
    request.options.find(({ kind }) => kind === preferredKind) ??
    (preferredKind === "allow_always"
      ? request.options.find(({ kind }) => kind === "allow_once")
      : undefined)
  return option
    ? { outcome: { outcome: "selected", optionId: option.optionId } }
    : null
}

// QuestDB tools are allowed for the whole session. The agent's own tools are
// allowed one call at a time, so the bridge never writes a lasting rule into
// the agent's own settings.
export const autoApprovalOf = (
  request: acp.RequestPermissionRequest,
): acp.RequestPermissionResponse | null =>
  allowOptionOf(
    request,
    isQuestdbToolCall(request.toolCall) ? "allow_always" : "allow_once",
  )

// Whether a call can change the user's machine, as far as its request tells.
// QuestDB tools run in the console, which shows them itself.
export const canChangeMachine = (toolCall: acp.ToolCallUpdate): boolean =>
  !isQuestdbToolCall(toolCall) &&
  (!toolCall.kind || LOCAL_ACTION_KINDS.has(toolCall.kind))
