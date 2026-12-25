import type * as acp from "@agentclientprotocol/sdk"
import type { AgentLaunch } from "./agentPresets.js"
import { QUESTDB_MCP_SERVER_NAME } from "./questdbMcpHttpServer.js"

const AUTH_REQUIRED_CODE = -32000

// The agent picks up the CLI's credentials when the user tries again.
// Signed in, but the account may not use the agent.
const NOT_ALLOWED_HINTS: Record<string, string> = {
  copilot:
    "Your GitHub account cannot use Copilot CLI. Check your Copilot plan, or ask your organization to allow Copilot CLI.",
}

const isNotAllowedError = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err)
  return /not authorized to use this copilot feature/i.test(message)
}

export const isAuthError = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code
  const message = err instanceof Error ? err.message : String(err)
  return (
    code === AUTH_REQUIRED_CODE ||
    /auth(entication)? required|not (signed|logged) in|please (sign|log) in|oauth session expired/i.test(
      message,
    )
  )
}

// The running agent process cannot serve conversations. The message tells the
// user why and what to do.
export class AgentUnusable extends Error {}

// Whether only a new agent process can get past the error.
export const needsFreshProcess = (err: unknown): boolean =>
  isAuthError(err) || err instanceof AgentUnusable

// Why the agent could not start the QuestDB tools, when the update says so.
// Codex reports it as a failed tool call, Claude Code as a notice.
export const toolsFailureIn = (update: acp.SessionUpdate): string | null => {
  if (update.sessionUpdate === "notice") {
    const { title, description } = update
    return title.includes(QUESTDB_MCP_SERVER_NAME) &&
      /failed to start/i.test(title)
      ? [title, description].filter(Boolean).join(": ")
      : null
  }
  if (
    update.sessionUpdate !== "tool_call" ||
    update.status !== "failed" ||
    update.title !== `mcp__${QUESTDB_MCP_SERVER_NAME}__startup`
  )
    return null
  const [output] = update.content ?? []
  return output?.type === "content" && output.content.type === "text"
    ? output.content.text
    : "no reason"
}

// Some agents pass on an API error as JSON, sometimes JSON inside JSON, like
// {"error":{"message":"{\"error\":{\"message\":\"API key not valid\"}}"}}.
// The innermost message is the one for the user.
const readableMessage = (message: string): string => {
  let current = message
  for (let depth = 0; depth < 4; depth++) {
    let parsed: unknown
    try {
      parsed = JSON.parse(current)
    } catch {
      return current
    }
    const inner = (parsed as { error?: { message?: unknown } } | null)?.error
      ?.message
    if (typeof inner !== "string") return current
    current = inner
  }
  return current
}

// Turns an agent failure into a message the console can show as is.
export const describeAgentError = (
  err: unknown,
  launch: AgentLaunch,
): string => {
  if (err instanceof AgentUnusable) return err.message
  const notAllowed = NOT_ALLOWED_HINTS[launch.id]
  if (notAllowed && isNotAllowedError(err)) return notAllowed
  if (isAuthError(err)) {
    if (launch.id === "antigravity")
      return launch.authMethodId === "gemini-api-key"
        ? "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command."
        : "Sign in with agy in your terminal and try again, or export GEMINI_API_KEY and restart the connect command."
    return `Open ${launch.label} in your terminal and sign in, then try again.`
  }
  const message = readableMessage(
    err instanceof Error ? err.message : String(err),
  )
  return message || `${launch.label} failed without an error message.`
}
