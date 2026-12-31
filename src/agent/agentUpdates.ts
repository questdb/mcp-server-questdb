import type * as acp from "@agentclientprotocol/sdk"
import type {
  AgentNoticeSeverity,
  AgentTokenUsage,
  AgentToolContent,
  AgentUpdate,
} from "../agentProtocol.js"
import { redactKnownSecrets } from "../redactSecrets.js"
import { contentMarkdown } from "./agentContent.js"
import { redactText, showable } from "./agentErrors.js"

const NOTICE_SEVERITIES: ReadonlySet<string> = new Set([
  "info",
  "warning",
  "error",
])

const showableNotice = (
  update: Extract<acp.SessionUpdate, { sessionUpdate: "notice" }>,
  secrets?: readonly string[],
): Extract<AgentUpdate, { kind: "notice" }> | null => {
  const title = showable(update.title, secrets)
  const description = update.description
    ? showable(update.description, secrets)
    : ""
  if (!title && !description) return null
  return {
    kind: "notice",
    severity: NOTICE_SEVERITIES.has(update.severity)
      ? (update.severity as AgentNoticeSeverity)
      : "info",
    title: title || "Agent notice",
    description: description || null,
  }
}

// What the console gets of each session update. Every kind ACP defines is
// listed: one added to ACP fails to compile here until it is handled or
// dropped on purpose.
// Registered bridge and provider secrets are redacted across all tool, diff,
// plan, and notice updates (and across streaming message/thought chunks in
// AgentChat). Failed tool titles, text outputs, errors, and notices also apply
// pattern-based credential scrubbing via redactText/showable.
export const toAgentUpdate = (
  update: acp.SessionUpdate,
  agentId?: string,
  secrets?: readonly string[],
): AgentUpdate | null => {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const text = contentMarkdown(update.content)
      return text === null
        ? null
        : {
            kind: "message_chunk",
            messageId: update.messageId ?? null,
            text,
          }
    }
    case "agent_thought_chunk":
      if (agentId === "gemini" && update._meta?.retry === true) {
        return {
          kind: "notice",
          severity: "warning",
          title: "Gemini CLI is retrying the response",
          description: "The previous response was interrupted.",
        }
      }
      return update.content.type === "text"
        ? {
            kind: "thought_chunk",
            text: update.content.text,
          }
        : null
    case "tool_call": {
      const isFailed = update.status === "failed"
      const scrubTitle = isFailed ? redactText : redactKnownSecrets
      return {
        kind: "tool_call",
        toolCallId: update.toolCallId,
        title: scrubTitle(update.title, secrets),
        name: update.name ?? null,
        toolKind: update.kind ?? null,
        status: update.status ?? null,
        content: toolContentOf(update.content, secrets, isFailed),
      }
    }
    case "tool_call_update": {
      const isFailed = update.status === "failed"
      const scrubTitle = isFailed ? redactText : redactKnownSecrets
      return {
        kind: "tool_call_update",
        toolCallId: update.toolCallId,
        title: update.title == null ? null : scrubTitle(update.title, secrets),
        status: update.status ?? null,
        error: isFailed ? failureOf(update, secrets) : null,
        content: toolContentOf(update.content, secrets, isFailed),
      }
    }
    case "usage_update":
      // Agents report cost each their own way, some per model call, some
      // for the session, so only how full the context is goes on.
      return { kind: "usage", used: update.used, size: update.size }
    case "plan":
      return {
        kind: "plan",
        entries: update.entries.map(({ content, status }) => ({
          content: redactKnownSecrets(content, secrets),
          status,
        })),
      }
    case "notice":
      return showableNotice(update, secrets)
    // Dropped on purpose:
    // - user_message_chunk: the user's own message, replayed when a session
    //   is reopened;
    // - config_option_update: AgentChat publishes the current session's
    //   choices as status, not as part of the reply;
    // - current_mode_update: the console does not select modes;
    // - available_commands_update: AgentChat keeps the commands for the
    //   console, for every session;
    // - session_info_update: not shown;
    // - compaction_update, compaction_summary_chunk: sent only to clients
    //   that advertise compaction support.
    // - plan_update, plan_removed and subagent messages require capabilities
    //   the bridge does not advertise.
    case "user_message_chunk":
    case "config_option_update":
    case "current_mode_update":
    case "available_commands_update":
    case "session_info_update":
    case "plan_update":
    case "plan_removed":
    case "subagent_update":
    case "session_message":
    case "session_message_chunk":
    case "compaction_update":
    case "compaction_summary_chunk":
      return null
    default: {
      const unhandled: never = update
      void unhandled
      return null
    }
  }
}

// A tool's output is shown up to this many characters; a diff whose texts
// are larger is named but not shown.
export const MAX_TOOL_OUTPUT_CHARS = 8_000
export const MAX_DIFF_CHARS = 200_000

// Some agents wrap a command's output in a single markdown code fence; the
// chat shows it as output already. Only unwrap when the opening backtick fence
// stays open until the final closing fence line, leaving multi-block output
// intact.
const OPENING_BACKTICK_FENCE = /^(`{3,})[^`]*$/
const CLOSING_BACKTICK_FENCE = /^ {0,3}(`+)[ \t]*$/

const closesBacktickFence = (line: string, length: number): boolean => {
  const match = CLOSING_BACKTICK_FENCE.exec(line)
  return match !== null && match[1].length >= length
}

const unfenced = (text: string): string => {
  if (!text.startsWith("```")) return text
  const lines = text.split(/\r?\n/)
  if (lines.length < 2) return text
  const opening = OPENING_BACKTICK_FENCE.exec(lines[0])
  if (!opening) return text
  const fenceLength = opening[1].length
  if (!closesBacktickFence(lines[lines.length - 1], fenceLength)) return text
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (closesBacktickFence(lines[i], fenceLength)) return text
  }
  return lines.slice(1, -1).join("\n")
}

const cut = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)}\n…` : text

// What the chat shows of a call's content: its text and its diffs. A
// terminal's output lives in the agent, which runs its own commands. Null
// when the update carries no displayable content, which leaves what the
// call showed.
const toolContentOf = (
  content: acp.ToolCallContent[] | null | undefined,
  secrets?: readonly string[],
  redactPatterns = false,
): AgentToolContent[] | null => {
  if (!content) return null
  const shown: AgentToolContent[] = []
  const scrubText = redactPatterns ? redactText : redactKnownSecrets
  for (const item of content) {
    if (item.type === "diff") {
      const size = (item.oldText?.length ?? 0) + item.newText.length
      shown.push(
        size > MAX_DIFF_CHARS
          ? {
              type: "diff",
              path: redactKnownSecrets(item.path, secrets),
              oldText: null,
              newText: "",
              truncated: true,
            }
          : {
              type: "diff",
              path: redactKnownSecrets(item.path, secrets),
              oldText:
                item.oldText == null
                  ? null
                  : redactKnownSecrets(item.oldText, secrets),
              newText: redactKnownSecrets(item.newText, secrets),
            },
      )
    } else if (item.type === "content" && item.content.type === "text") {
      const text = scrubText(unfenced(item.content.text.trim()), secrets)
      if (text.trim())
        shown.push({ type: "text", text: cut(text, MAX_TOOL_OUTPUT_CHARS) })
    }
  }
  return shown.length > 0 ? shown : null
}

const FAILURE_LIMIT = 500

// What a failed tool call reported: its text output, else its raw output.
const failureOf = (
  update: acp.ToolCallUpdate,
  secrets?: readonly string[],
): string | null => {
  const text = (update.content ?? [])
    .map((item) =>
      item.type === "content" && item.content.type === "text"
        ? item.content.text
        : "",
    )
    .join("\n")
    .trim()
  const raw =
    typeof update.rawOutput === "string"
      ? update.rawOutput
      : update.rawOutput == null
        ? ""
        : JSON.stringify(update.rawOutput)
  const failure = redactText(text || raw.trim(), secrets)
  if (!failure) return null
  return failure.length > FAILURE_LIMIT
    ? `${failure.slice(0, FAILURE_LIMIT - 1)}…`
    : failure
}

type PromptResponseWithUsage = acp.PromptResponse & {
  usage?: { inputTokens?: unknown; outputTokens?: unknown } | null
}

export const toTokenUsage = (
  response: PromptResponseWithUsage,
): AgentTokenUsage | null => {
  const inputTokens = response.usage?.inputTokens
  const outputTokens = response.usage?.outputTokens
  return typeof inputTokens === "number" && typeof outputTokens === "number"
    ? { inputTokens, outputTokens }
    : null
}
