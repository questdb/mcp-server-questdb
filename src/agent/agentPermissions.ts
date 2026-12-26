import type * as acp from "@agentclientprotocol/sdk"
import { QUESTDB_MCP_SERVER_NAME } from "./questdbMcpHttpServer.js"

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const SERVER = escapeRegExp(QUESTDB_MCP_SERVER_NAME)

// The exact structured tool names agents give our MCP server's tools:
// Claude Code and Pi use `mcp__<server>__<tool>`, Codex `mcp.<server>.<tool>`,
// Antigravity `mcp_<server>_<8hex>_<tool>` (or `mcp_<server>_<tool>`), and
// OpenCode `<server>_<tool>`.
const QUESTDB_TOOL_NAME = new RegExp(
  `^(?:mcp__${SERVER}__|mcp\\.${SERVER}\\.|mcp_${SERVER}_(?:[0-9a-fA-F]{8}_)?|${SERVER}_)[a-z][a-z_]*$`,
)

// Local mutating/execution actions never get session-wide approval even if a
// tool call carries a QuestDB-shaped name. Read/search/fetch are intentionally
// excluded because ACP adapters may tag read-only QuestDB MCP tools with those
// kinds; non-QuestDB read/search/fetch tools are already excluded by name.
const LOCAL_ACTION_KINDS = new Set(["execute", "edit", "delete", "move"])

// Only the structured tool name identifies a QuestDB tool. The title is free
// text the agent writes (often the command or file path), so it never counts.
export const isQuestdbToolCall = (toolCall: acp.ToolCallUpdate): boolean => {
  if (toolCall.kind && LOCAL_ACTION_KINDS.has(toolCall.kind)) return false
  const metaToolName = (
    toolCall._meta as { toolName?: unknown } | null | undefined
  )?.toolName
  return [toolCall.name, metaToolName].some(
    (name) => typeof name === "string" && QUESTDB_TOOL_NAME.test(name),
  )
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

// Whether a call can change the user's machine, as far as its kind tells.
export const canChangeMachine = ({ kind }: acp.ToolCallUpdate): boolean =>
  !kind || LOCAL_ACTION_KINDS.has(kind)
