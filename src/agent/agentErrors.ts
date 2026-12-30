import type * as acp from "@agentclientprotocol/sdk"
import { redactKnownSecrets } from "../redactSecrets.js"
import type { AgentLaunch } from "./agentPresets.js"
import { QUESTDB_MCP_SERVER_NAME } from "./questdbMcpHttpServer.js"

const AUTH_REQUIRED_CODE = -32000

// Signed in, but the account may not use the agent.
const NOT_ALLOWED_HINTS: Record<string, string> = {
  copilot:
    "Your GitHub account cannot use Copilot CLI. Check your Copilot plan, or ask your organization to allow Copilot CLI.",
}

// How an ACP SDK reports an exception it was not told how to describe.
const GENERIC_MESSAGE = /^internal error\.?$/i

// The agent's own words in an error. An ACP SDK sends a thrown exception as
// "Internal error" with the reason in `data`: as {details}, as text, or as the
// API error that the exception's text held as JSON, sometimes JSON inside JSON,
// like {"error":{"message":"{\"error\":{\"message\":\"API key not valid\"}}"}}.
// The innermost text is the one for the user. Empty when there is none.
const reasonIn = (value: unknown, depth = 0): string => {
  if (depth > 16) return ""
  if (typeof value === "string") {
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      return value
    }
    return reasonIn(parsed, depth + 1) || value
  }
  if (typeof value !== "object" || value === null) return ""
  if (Array.isArray(value)) return reasonIn(value[0], depth + 1)
  const { error, message, data, details, error_description } = value as Record<
    string,
    unknown
  >
  // As text, `error` is only a category, like "Bad Request" or "invalid_grant".
  const parts = [message, data, details, error_description]
  const reasons = (
    typeof error === "string" ? [...parts, error] : [error, ...parts]
  )
    .map((part) => reasonIn(part, depth + 1))
    .filter(Boolean)
  return reasons.find((text) => !GENERIC_MESSAGE.test(text)) ?? reasons[0] ?? ""
}

const isNotAllowedError = (err: unknown): boolean =>
  /not authorized to use this copilot feature/i.test(reasonIn(err))

export const isAuthError = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code
  return (
    code === AUTH_REQUIRED_CODE ||
    /auth(entication)? required|not (signed|logged) in|please (sign|log) in|oauth session expired|you have been logged out|workspace routing discovery unauthorized/i.test(
      reasonIn(err),
    )
  )
}

// The running agent process cannot serve conversations. The message tells the
// user why and what to do.
export class AgentUnusable extends Error {}

// Whether only a new agent process can get past the error.
export const needsFreshProcess = (err: unknown): boolean =>
  isAuthError(err) || err instanceof AgentUnusable

const MAX_REASON_CHARS = 1_000

// An indented "at" line with a script's line and column, or a built-in's place.
const STACK_FRAME =
  /^[ \t]+at .*(?::\d+:\d+\)|\.[cm]?[jt]sx?:\d+:\d+|node:[\w/]+:\d+:\d+|\((?:<anonymous>|native|index \d+)\))[ \t]*(?:\n|$)/gm

// What comes before the host, not an @ in the path, as npm's addresses have.
// Text after a colon that is no port is a password with a / in it, unless
// another URL starts before the @.
const URL_CREDENTIALS =
  /\b([a-z][a-z0-9+.-]{0,20}:\/\/)(?:[^\s/?#"'<>]+|[^\s/?#:[@"'<>]*:(?!\d*[/?#])(?:(?!:\/\/)[^\s"'<>]){0,200})@/gi

const KNOWN_KEYS = /\b(?:sk-|xai-|AIza|gh[opsur]_|github_pat_|eyJ)[\w.-]{12,}/g

const AUTHORIZATION_HEADER =
  /([Aa]uthorization["']?\s*[:=]\s*["']?(?:[Bb]earer|[Bb]asic)\s+)([\w.~+/=-]{8,})/g

const BARE_BEARER = /(\b[Bb]earer\s+)([\w.~+/=-]{8,})/g

// name=value, name = "value" and "name": "value" are settings. Anything else
// can be prose, like "Unexpected token = in JSON", unless the value looks like
// a secret.
const NAMED_SETTINGS =
  /((?:token|secret|password|(?:api|access)[-_ ]?key|[?&](?:key|code|sig))(?:=["']?|["']?\s*=\s*["']|["']\s*:\s*["']))[^\s"'&,;]+/gi

const NAMED_UNQUOTED_SECRETS =
  /((?:token|secret|password|(?:api|access)[-_ ]?key|[?&](?:key|code|sig))["']?\s*[=:]\s*["']?)([^\s"'&,;]+)/gi

const looksLikeSecretValue = (value: string): boolean => {
  if (value === "[redacted]" || /^https?:\/\//i.test(value)) return false
  const core = value.replace(/^[([{]+|[.,:;!?)\]}]+$/g, "")
  if (core.length < 8) return false
  if (core.length >= 16 && /^[\w.~+/=-]+$/.test(core)) return true
  if (/[\d!#$%&*+./:=?@^_~-]/.test(core)) return true
  return /[a-z]/.test(core) && /[A-Z]/.test(core.slice(1))
}

// Scrubs active bridge/provider secrets and credential patterns without
// removing stack frames or truncating long output.
export const redactText = (
  text: string,
  secrets?: readonly string[],
): string =>
  redactKnownSecrets(text, secrets)
    .replace(URL_CREDENTIALS, "$1[redacted]@")
    .replace(KNOWN_KEYS, "[redacted]")
    .replace(AUTHORIZATION_HEADER, (match, prefix: string, value: string) =>
      looksLikeSecretValue(value) || /[A-Z\d=]/.test(value)
        ? `${prefix}[redacted]`
        : match,
    )
    .replace(BARE_BEARER, (match, prefix: string, value: string) =>
      looksLikeSecretValue(value) ? `${prefix}[redacted]` : match,
    )
    .replace(NAMED_SETTINGS, "$1[redacted]")
    .replace(NAMED_UNQUOTED_SECRETS, (match, prefix: string, value: string) =>
      looksLikeSecretValue(value) ? `${prefix}[redacted]` : match,
    )

// The reason as the console, the terminal and the log may show it. It can hold
// what the agent's CLI printed or a line of its settings, so secrets, stack
// traces and endless output are taken out.
export const showable = (
  reason: string,
  secrets?: readonly string[],
): string => {
  const safe = redactText(reason.replace(STACK_FRAME, ""), secrets).trim()
  return safe.length > MAX_REASON_CHARS
    ? `${safe.slice(0, MAX_REASON_CHARS)}…`
    : safe
}

// Why the agent could not start the QuestDB tools, when the update says so.
// Codex reports it as a failed tool call, Claude Code as a notice.
export const toolsFailureIn = (
  update: acp.SessionUpdate,
  secrets?: readonly string[],
): string | null => {
  if (update.sessionUpdate === "notice") {
    const { title, description } = update
    return title.includes(QUESTDB_MCP_SERVER_NAME) &&
      /failed to start/i.test(title)
      ? showable([title, description].filter(Boolean).join(": "), secrets) ||
          "no reason"
      : null
  }
  if (
    update.sessionUpdate !== "tool_call" ||
    update.status !== "failed" ||
    update.title !== `mcp__${QUESTDB_MCP_SERVER_NAME}__startup`
  )
    return null
  const [output] = update.content ?? []
  const reason =
    output?.type === "content" && output.content.type === "text"
      ? showable(output.content.text, secrets)
      : ""
  return reason || "no reason"
}

const ANTIGRAVITY_API_KEY_ERROR =
  "Check your Google AI Studio API key in GEMINI_API_KEY, then restart the connect command."

const GROK_API_KEY_ERROR =
  "Check XAI_API_KEY or run grok login, then restart the connect command."

export const needsConnectRestart = (
  error: string | null | undefined,
): boolean => error === ANTIGRAVITY_API_KEY_ERROR || error === GROK_API_KEY_ERROR

// Turns an agent failure into a message the console can show as is.
export const describeAgentError = (
  err: unknown,
  launch: AgentLaunch,
  secrets?: readonly string[],
): string => {
  if (err instanceof AgentUnusable)
    return (
      showable(err.message, secrets) ||
      `${launch.label} failed without an error message.`
    )
  const notAllowed = NOT_ALLOWED_HINTS[launch.id]
  if (notAllowed && isNotAllowedError(err)) return notAllowed
  if (isAuthError(err)) {
    if (launch.id === "antigravity")
      return launch.authMethodId === "gemini-api-key"
        ? ANTIGRAVITY_API_KEY_ERROR
        : "Sign in with agy in your terminal and try again, or export GEMINI_API_KEY and restart the connect command."
    if (launch.id === "grok")
      return (launch.env.XAI_API_KEY ?? process.env.XAI_API_KEY)?.trim()
        ? GROK_API_KEY_ERROR
        : "Sign in with grok login in your terminal and try again, or export XAI_API_KEY and restart the connect command."
    if (launch.id === "cursor")
      return "Run cursor-agent login in your terminal, then try again."
    return `Open ${launch.label} in your terminal and sign in, then try again.`
  }
  return (
    showable(reasonIn(err), secrets) ||
    `${launch.label} failed without an error message.`
  )
}
