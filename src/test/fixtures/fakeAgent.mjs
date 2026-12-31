#!/usr/bin/env node
// A scripted ACP agent for tests. It speaks real ACP over stdio and reacts to
// a few prompt keywords:
//   "approve" — asks permission for a shell command, then reports the choice
//   "slow"    — streams slowly until cancelled
//   "link"    — asks the user to open a sign-in page, and replies with the
//               choice
//   "hang"    — starts to reply, then never ends, also when it is cancelled,
//               until any chat sends "let go", or "let go with an error"
//   "asyncask"— asks the way Codex does while it keeps working
//   "/review" — sends its findings twice, as Codex does
//   "auth"    — fails with the ACP auth_required error
//   "throw:x" — fails with a plain exception whose text is x
//   "tool"    — calls the questdb_console get_tables tool over MCP HTTP
//   "model"   — replies with the session's model, for the session-model mode
//   "question"— asks the user which database to use, as a form, and replies
//               with the answer it got
// Anything else is echoed back.
//
// Environment switches for agent behaviors the bridge adapts to:
//   FAKE_AGENT_AUTH_METHOD     — offers this auth method and refuses sessions
//                                until the client authenticates with it
//   FAKE_AGENT_SIGN_IN_FILE    — signed in only when this file exists when the
//                                process starts, like a CLI that reads its
//                                credentials once. FAKE_AGENT_SIGN_IN_CHECK
//                                says when it refuses: "session" (Gemini CLI)
//                                or "prompt" (Claude Code).
//   FAKE_AGENT_AUTH_REJECTS    — refuses to authenticate, like an agent whose
//                                CLI is not signed in
//   FAKE_AGENT_SESSION_MODELS  — reports models in the session's `models`
//                                field and switches with session/set_model
//   FAKE_AGENT_SHARED_MCP      — sends every session's tool calls to the MCP
//                                servers registered last, like OpenCode
//   FAKE_AGENT_RESUME_KEEPS_MCP — ignores the MCP servers in a resume of a
//                                session it still has open, like Codex
//   FAKE_AGENT_TOOLS_FAIL      — reports that the questdb_console server did not
//                                start, like Codex: "before" or "after" it
//                                answers session/new
//   FAKE_AGENT_START_DELAY_MS  — waits this long before it reads `initialize`
//   FAKE_AGENT_PID_FILE        — appends its process id to this file
import { appendFileSync, closeSync, existsSync } from "node:fs"
import { Readable, Writable } from "node:stream"
import * as acp from "@agentclientprotocol/sdk"

const CONFIG = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "fast",
    options: [
      { value: "fast", name: "Fast", description: "Fast · Quick answers" },
      { value: "deep", name: "Deep", description: "Thorough answers" },
    ],
  },
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: effort,
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
]

const AUTH_METHOD = process.env.FAKE_AGENT_AUTH_METHOD
const ADVERTISED_AUTH_METHODS =
  process.env.FAKE_AGENT_ADVERTISED_AUTH_METHODS !== undefined
    ? process.env.FAKE_AGENT_ADVERTISED_AUTH_METHODS.split(",")
        .map((id) => id.trim())
        .filter(Boolean)
    : AUTH_METHOD
      ? [AUTH_METHOD]
      : []
const DEFAULT_AUTH_METHOD = process.env.FAKE_AGENT_DEFAULT_AUTH_METHOD
const AUTH_LOG_FILE = process.env.FAKE_AGENT_AUTH_LOG_FILE
const SESSION_MODELS = process.env.FAKE_AGENT_SESSION_MODELS === "1"
const SHARED_MCP = process.env.FAKE_AGENT_SHARED_MCP === "1"
const RESUME_KEEPS_MCP = process.env.FAKE_AGENT_RESUME_KEEPS_MCP === "1"

let authenticated = !AUTH_METHOD || Boolean(DEFAULT_AUTH_METHOD)
const SIGN_IN_FILE = process.env.FAKE_AGENT_SIGN_IN_FILE
const signedInAtStart = !SIGN_IN_FILE || existsSync(SIGN_IN_FILE)
const SIGN_IN_CHECK = process.env.FAKE_AGENT_SIGN_IN_CHECK ?? "session"
let canAskQuestions = false
let canOpenLinks = false
let canShowNotices = false
let sessionModel = "auto"
let latestMcpServers = []

const MODELS = () => ({
  currentModelId: sessionModel,
  availableModels: [
    { modelId: "auto", name: "Auto" },
    { modelId: "pro", name: "Pro", description: "The largest model" },
  ],
})

const sessionSettings = () =>
  SESSION_MODELS ? { models: MODELS() } : { configOptions: CONFIG() }

const registerMcpServers = (sessionId, servers) => {
  if (!authenticated) throw acp.RequestError.authRequired()
  if (!signedInAtStart && SIGN_IN_CHECK === "session") {
    throw acp.RequestError.authRequired()
  }
  sessions.set(sessionId, servers)
  latestMcpServers = servers
}

const mcpServersOf = (sessionId) =>
  SHARED_MCP ? latestMcpServers : sessions.get(sessionId)

let effort = "high"
let sessionCount = 0
const sessions = new Map()
const cancelled = new Set()
let letGo = { resolve: () => {}, reject: () => {} }

const text = (sessionId, chunk, messageId) => ({
  sessionId,
  update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: chunk },
    ...(messageId ? { messageId } : {}),
  },
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const callQuestdbTool = async (server, name = "get_tables", args = {}) => {
  const auth = server.headers.find((header) => header.name === "Authorization")
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      authorization: auth.value,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  // The answer is JSON, or the only event of a stream.
  const text = await response.text()
  const body = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text)
  return body.result?.content?.[0]?.text ?? JSON.stringify(body)
}

const TOOLS_FAIL = process.env.FAKE_AGENT_TOOLS_FAIL
const reportToolsFailure = (client, sessionId) =>
  client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "mcp_startup.questdb_console.1",
      kind: "other",
      title: "mcp__questdb_console__startup",
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: "502 Bad Gateway" } },
      ],
    },
  })

const app = acp
  .agent({ name: "fake-agent" })
  .onRequest("initialize", ({ params }) => {
    canAskQuestions = !!params.clientCapabilities?.elicitation?.form
    canOpenLinks = !!params.clientCapabilities?.elicitation?.url
    canShowNotices = !!params.clientCapabilities?.session?.notices
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {} },
        mcpCapabilities: { http: true },
      },
      agentInfo: { name: "fake-agent", title: "Fake Agent", version: "1.0.0" },
      authMethods: ADVERTISED_AUTH_METHODS.map((id) => ({
        id,
        name: `${id} login`,
      })),
      ...(DEFAULT_AUTH_METHOD !== undefined
        ? {
            _meta: {
              defaultAuthMethodId: DEFAULT_AUTH_METHOD || null,
            },
          }
        : {}),
    }
  })
  .onRequest("authenticate", ({ params }) => {
    if (AUTH_LOG_FILE) appendFileSync(AUTH_LOG_FILE, `${params.methodId}\n`)
    if (params.methodId !== AUTH_METHOD) throw acp.RequestError.invalidParams()
    if (process.env.FAKE_AGENT_AUTH_REJECTS === "1") {
      throw acp.RequestError.authRequired()
    }
    authenticated = true
    return {}
  })
  .onRequest("session/new", async ({ params, client }) => {
    // Never the id of a session from an earlier process, which can be reopened.
    const sessionId = `fake-${process.pid}-${++sessionCount}`
    registerMcpServers(sessionId, params.mcpServers)
    if (TOOLS_FAIL === "before") await reportToolsFailure(client, sessionId)
    if (TOOLS_FAIL === "after")
      setTimeout(() => void reportToolsFailure(client, sessionId), 5)
    // Like real agents, list its commands once the session is open.
    setTimeout(() => {
      void client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            {
              name: "review",
              description: "Review the current changes",
              input: { hint: "[focus]" },
            },
            { name: "compact", description: "Summarize the conversation" },
            { name: "model", description: "Switch the model" },
            { name: "status", description: "Show the session status" },
          ],
        },
      })
    }, 0)
    return { sessionId, ...sessionSettings() }
  })
  .onRequest("session/resume", ({ params, client }) => {
    if (process.env.FAKE_AGENT_RESUME_ERROR === "auth")
      throw acp.RequestError.authRequired()
    if (process.env.FAKE_AGENT_RESUME_ERROR === "not_found")
      throw new acp.RequestError(-32603, "FS_NOT_FOUND")
    if (process.env.FAKE_AGENT_REJECT_RESUME === "1")
      throw acp.RequestError.invalidParams()
    const open = sessions.get(params.sessionId)
    registerMcpServers(
      params.sessionId,
      (RESUME_KEEPS_MCP && open) || params.mcpServers,
    )
    // Like Codex, warn about the reopened session, as a notice when the
    // client takes notices and as reply text otherwise.
    setTimeout(() => {
      void client.notify("session/update", {
        sessionId: params.sessionId,
        update: canShowNotices
          ? {
              sessionUpdate: "notice",
              severity: "warning",
              title: "Resumed with another model",
            }
          : {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "Warning: resumed with another model. ",
              },
            },
      })
    }, 0)
    return sessionSettings()
  })
  // Not in the stable ACP schema, so it needs its own params parser.
  .onRequest(
    "session/set_model",
    (params) => params,
    ({ params }) => {
      sessionModel = params.modelId
      return {}
    },
  )
  .onRequest("session/set_config_option", ({ params }) => {
    if (params.configId === "effort") effort = params.value
    return { configOptions: CONFIG() }
  })
  .onNotification("session/cancel", ({ params }) => {
    cancelled.add(params.sessionId)
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    const { sessionId } = params
    if (!signedInAtStart && SIGN_IN_CHECK === "prompt") {
      throw acp.RequestError.authRequired()
    }
    // The user's message is the last block; the bridge may put its
    // instructions before it.
    const images = params.prompt.filter((block) => block.type === "image")
    if (images.length > 0) {
      await client.notify(
        "session/update",
        text(
          sessionId,
          `I see ${images.length} image${images.length === 1 ? "" : "s"} (${images
            .map((image) => image.mimeType)
            .join(", ")}).`,
        ),
      )
      return { stopReason: "end_turn" }
    }
    const blocks = params.prompt
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
    const prompt = blocks[blocks.length - 1] ?? ""
    if (prompt.includes("blocks")) {
      const first = blocks[0].split("\n")[0]
      await client.notify(
        "session/update",
        text(sessionId, `blocks:${blocks.length}:${first}`),
      )
      return { stopReason: "end_turn" }
    }
    cancelled.delete(sessionId)
    if (prompt === "retry") {
      await client.notify("session/update", text(sessionId, "Partial"))
      await client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Retrying" },
          _meta: { retry: true },
        },
      })
      const restart = text(sessionId, "New")
      restart.update._meta = { retry: true, reset: true }
      await client.notify("session/update", restart)
      await client.notify("session/update", text(sessionId, " response"))
      return { stopReason: "end_turn" }
    }

    if (prompt.startsWith("throw:")) throw new Error(prompt.slice(6))
    if (prompt === "failtool") {
      const secret = (process.env.XAI_API_KEY ?? "").trim()
      process.stderr.write(`stderr leak: ${secret}\n`)
      await client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "fail-1",
          title: `Failed ${secret}`,
          kind: "execute",
          status: "in_progress",
        },
      })
      await client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "fail-1",
          title: `Failed ${secret}`,
          status: "failed",
          content: [
            {
              type: "content",
              content: { type: "text", text: `output ${secret}` },
            },
          ],
        },
      })
      return { stopReason: "end_turn" }
    }
    if (prompt.includes("auth")) {
      throw acp.RequestError.authRequired()
    }
    if (/^burst:\d+$/.test(prompt)) {
      for (let i = 0; i < Number(prompt.slice(6)); i++)
        await client.notify("session/update", text(sessionId, "x"))
      return { stopReason: "end_turn" }
    }

    if (prompt.includes("hang")) {
      await client.notify("session/update", text(sessionId, "working"))
      await new Promise((resolve, reject) => (letGo = { resolve, reject }))
      return { stopReason: "cancelled" }
    }
    if (prompt === "let go") letGo.resolve()
    if (prompt === "let go with an error")
      letGo.reject(acp.RequestError.internalError())
    if (prompt.includes("slow")) {
      for (let i = 0; i < 200 && !cancelled.has(sessionId); i++) {
        await client.notify("session/update", text(sessionId, "."))
        await sleep(50)
      }
      return { stopReason: cancelled.has(sessionId) ? "cancelled" : "end_turn" }
    }
    if (prompt.includes("approve")) {
      await client.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "rm -rf build",
          kind: "execute",
          status: "pending",
          rawInput: { command: "rm -rf build" },
        },
      })
      const answer = await client.request("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: "call-1",
          title: "rm -rf build",
          kind: "execute",
          rawInput: { command: "rm -rf build" },
        },
        options: [
          { optionId: "always", name: "Always allow rm", kind: "allow_always" },
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      })
      const choice =
        answer.outcome.outcome === "selected"
          ? answer.outcome.optionId
          : "cancelled"
      await client.notify(
        "session/update",
        text(sessionId, `permission:${choice}`),
      )
      return { stopReason: "end_turn" }
    }
    if (prompt.includes("asyncask")) {
      // As Codex asks while it keeps working: the adapter marks the question.
      const answer = await client.request("elicitation/create", {
        mode: "form",
        sessionId,
        message: "Codex keeps working while you answer.",
        _meta: { codex: { delivery: "async" } },
        requestedSchema: {
          type: "object",
          properties: {
            question_0: {
              type: "string",
              title: "Which table should I analyze?",
              oneOf: [
                { const: "trades", title: "trades" },
                { const: "None of the above", title: "None of the above" },
              ],
            },
            question_0_note: {
              type: "string",
              title: "Additional answer or note",
            },
          },
        },
      })
      await client.notify(
        "session/update",
        text(sessionId, `answer:${JSON.stringify(answer)}`),
      )
      return { stopReason: "end_turn" }
    }
    if (prompt.includes("question")) {
      if (!canAskQuestions) {
        await client.notify("session/update", text(sessionId, "cannot ask"))
        return { stopReason: "end_turn" }
      }
      const answer = await client.request("elicitation/create", {
        mode: "form",
        sessionId,
        message: "Which database should we use?",
        requestedSchema: {
          type: "object",
          properties: {
            database: {
              type: "string",
              title: "Database",
              oneOf: [
                {
                  const: "questdb",
                  title: "QuestDB",
                  description: "Time series",
                },
                { const: "postgres", title: "Postgres" },
              ],
            },
            database_custom: { type: "string", title: "Other" },
            features: {
              type: "array",
              title: "Features",
              items: {
                anyOf: [
                  { const: "sql", title: "SQL" },
                  { const: "ilp", title: "ILP" },
                ],
              },
            },
            sure: { type: "boolean", title: "Are you sure?" },
            replicas: { type: "integer", title: "Replicas" },
          },
          required: ["database"],
        },
      })
      await client.notify(
        "session/update",
        text(sessionId, `answer:${JSON.stringify(answer)}`),
      )
      return { stopReason: "end_turn" }
    }
    if (prompt === "two links") {
      for (const report of ["first", "second"]) {
        const pending = client.request("elicitation/create", {
          mode: "url",
          sessionId,
          elicitationId: report,
          url: `https://example.test/${report}`,
          message: `Review ${report} report`,
        })
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "notice",
            severity: "info",
            title: `Waiting for ${report} report`,
          },
        })
        if (report === "first") {
          await client.notify("elicitation/complete", { elicitationId: report })
        }
        const answer = await pending
        await client.notify(
          "session/update",
          text(sessionId, `${report}:${answer.action}`),
        )
      }
      return { stopReason: "end_turn" }
    }
    if (prompt.includes("link")) {
      if (!canOpenLinks) {
        await client.notify("session/update", text(sessionId, "cannot link"))
        return { stopReason: "end_turn" }
      }
      const answer = await client.request("elicitation/create", {
        mode: "url",
        sessionId,
        elicitationId: "sign-in-1",
        url: "https://auth.example.com/authorize?client=questdb",
        message: "Sign in to Example Analytics so I can read your dashboards.",
      })
      await client.notify(
        "session/update",
        text(sessionId, `link:${answer.action}`),
      )
      return { stopReason: "end_turn" }
    }
    if (prompt.startsWith("/review")) {
      // As Codex does: the findings arrive twice, the second time as a
      // message of their own.
      const findings =
        "Review comment:\n\n- [P1] Close the string literal in trades.sql:3"
      await client.notify("session/update", text(sessionId, findings))
      await client.notify("session/update", text(sessionId, findings, "msg_2"))
      await client.notify(
        "session/update",
        text(sessionId, "\n\nNo other issues.", "msg_2"),
      )
      await client.notify("session/update", text(sessionId, "Done", "msg_3"))
      await client.notify("session/update", text(sessionId, "Done", "msg_4"))
      return { stopReason: "end_turn" }
    }
    if (prompt === "refresh options") {
      // Offer new choices to all sessions, notifying the background ones last.
      for (const id of new Set([sessionId, ...sessions.keys()])) {
        const [model, effort] = CONFIG()
        model.options.push({ value: "pro", name: "Pro" })
        effort.options.push({ value: "max", name: "Max" })
        if (id === sessionId) {
          model.currentValue = "deep"
          effort.currentValue = "low"
        }
        await client.notify("session/update", {
          sessionId: id,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [model, effort],
          },
        })
      }
      return { stopReason: "end_turn" }
    }
    if (prompt.includes("model")) {
      await client.notify(
        "session/update",
        text(sessionId, `model:${sessionModel}`),
      )
      return { stopReason: "end_turn" }
    }
    if (prompt === "drop-stdout") {
      setInterval(() => {}, 10_000)
      closeSync(1)
      return new Promise(() => {})
    }
    if (prompt.includes("tool")) {
      const result = await callQuestdbTool(mcpServersOf(sessionId)[0])
      await client.notify("session/update", text(sessionId, `tables:${result}`))
      return { stopReason: "end_turn" }
    }
    await client.notify("session/update", text(sessionId, `echo:${prompt}`))
    return {
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
    }
  })

if (process.env.FAKE_AGENT_PID_FILE) {
  appendFileSync(process.env.FAKE_AGENT_PID_FILE, `${process.pid}\n`)
}
await sleep(Number(process.env.FAKE_AGENT_START_DELAY_MS ?? 0))

app.connect(
  acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin),
  ),
)
