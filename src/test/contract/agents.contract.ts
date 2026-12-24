// Agent contract: each pinned adapter, installed and started the way
// `connect` does, still speaks ACP the way the MCP server reads it. Runs
// without any sign-in, as in CI, so it covers what an agent does before one:
// the capabilities it reports, whether a session opens, the sign-in error it
// gives otherwise, and, when a session opens, its settings and its use of the
// QuestDB MCP server.
//
// Requires the tested CLIs on PATH. It installs only their ACP adapters. Run with
// `yarn test:contract`; CONTRACT_AGENT=<id> runs one agent. Cursor is left
// out: it runs the user's own Cursor CLI, nothing the MCP server pins.

import { mcpAuthorizationFor } from "../../agent/connect.js"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type * as acp from "@agentclientprotocol/sdk"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { AcpAgentProcess } from "../../agent/acpAgentProcess.js"
import { toAgentConfig } from "../../agent/agentConfig.js"
import { isAuthError } from "../../agent/agentErrors.js"
import {
  resolveAgentLaunch,
  type AgentPresetId,
} from "../../agent/agentPresets.js"
import {
  QUESTDB_MCP_SERVER_NAME,
  startQuestdbMcpHttpServer,
} from "../../agent/questdbMcpHttpServer.js"
import { BridgeSession } from "../../bridgeSession.js"

type Expectation = {
  // The session can be picked up again after a restart with session/resume
  // rather than session/load.
  resumes: boolean
  // What session/new does without a sign-in.
  newSession: "opens" | "asks to sign in"
  // With a session open: the settings the composer shows.
  settings?: { model: boolean; effort: boolean }
  // With a session open: a prompt asks to sign in (agents whose prompt
  // reaches a model without one are not prompted).
  promptAsksToSignIn?: boolean
}

const AGENTS: Record<Exclude<AgentPresetId, "cursor">, Expectation> = {
  claude: {
    resumes: true,
    newSession: "opens",
    settings: { model: true, effort: true },
    promptAsksToSignIn: true,
  },
  codex: { resumes: true, newSession: "asks to sign in" },
  antigravity: {
    resumes: true,
    newSession: "opens",
    settings: { model: true, effort: true },
  },
  gemini: { resumes: false, newSession: "asks to sign in" },
  copilot: { resumes: false, newSession: "asks to sign in" },
  // OpenCode answers without a sign-in, from a free model: its prompt would
  // depend on a service outside the test.
  opencode: {
    resumes: true,
    newSession: "opens",
    settings: { model: true, effort: false },
  },
  pi: { resumes: true, newSession: "asks to sign in" },
}

const INSTALL_TIMEOUT_MS = 5 * 60_000
const MCP_TIMEOUT_MS = 15_000
const PROMPT_TIMEOUT_MS = 90_000
const MCP_TOKEN = "contract-token"
const ROUTE = "contract-route"

const only = process.env.CONTRACT_AGENT
const agents = (Object.keys(AGENTS) as (keyof typeof AGENTS)[]).filter(
  (id) => !only || id === only,
)

const within = async <T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what}: no answer in ${ms} ms`)),
          ms,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const waitFor = async (check: () => boolean, ms: number) => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 200))
  return check()
}

// The agents run as on a machine where nobody signed in: their own home and
// no credentials in the environment. Adapters install into a folder of their
// own.
let scratch = ""
const saved = { ...process.env }

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "agent-contract-"))
  process.env.HOME = join(scratch, "home")
  process.env.USERPROFILE = process.env.HOME
  process.env.QUESTDB_MCP_SERVER_HOME = join(scratch, "mcp-server")
  for (const key of Object.keys(process.env))
    if (
      /API_KEY|TOKEN|SECRET|^ANTHROPIC|^OPENAI|^GEMINI|^GOOGLE|^COPILOT|^GH_|^GITHUB_/i.test(
        key,
      )
    )
      delete process.env[key]
})

afterAll(() => {
  process.env = saved
  if (!scratch) return
  // An agent's own children can still be writing to its home for a moment
  // after it stops. Leaving the scratch folder behind is no failure.
  try {
    rmSync(scratch, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 300,
    })
  } catch {
    // The temp folder is the system's to clear.
  }
})

describe.each(agents)("%s", (id) => {
  const expected = AGENTS[id]

  it(
    "speaks ACP the way the MCP server reads it",
    async () => {
      // Given the agent, installed and started as connect does, and the
      // QuestDB MCP server it is given
      const logs: string[] = []
      const log = (level: string, ...parts: unknown[]) =>
        logs.push(`${level} ${parts.map(String).join(" ")}`)
      const trail = () => `\n--- log ---\n${logs.slice(-40).join("\n")}`
      let mcp: Awaited<ReturnType<typeof startQuestdbMcpHttpServer>> | null =
        null
      let agent: AcpAgentProcess | null = null
      try {
        // Antigravity accepts an API key locally; listing MCP tools needs no
        // model request. Never use real credentials or prompt it in this test.
        if (id === "antigravity")
          vi.stubEnv("GEMINI_API_KEY", "contract-placeholder")
        const launch = await resolveAgentLaunch(
          { kind: "preset", id },
          { log, notify: () => undefined },
        )
        const installs = join(scratch, "mcp-server", "agents")
        const roots = existsSync(installs)
          ? readdirSync(installs).filter((root) => root.startsWith(`${id}-`))
          : []
        if (id === "claude" || id === "codex" || id === "pi") {
          expect(roots).toHaveLength(1)
          const modules = join(installs, roots[0], "node_modules")
          expect(existsSync(join(modules, "@openai", "codex"))).toBe(false)
          expect(
            existsSync(join(modules, "@earendil-works", "pi-coding-agent")),
          ).toBe(false)
          const anthropic = join(modules, "@anthropic-ai")
          expect(
            existsSync(anthropic) &&
              readdirSync(anthropic).some((name) =>
                name.startsWith("claude-agent-sdk-"),
              ),
          ).toBe(false)
        } else {
          expect(roots).toEqual([])
        }
        const authorization = mcpAuthorizationFor(launch, MCP_TOKEN)
        if (id === "claude") {
          expect(authorization).toBe("Bearer ${QUESTDB_CONSOLE_AGENT_TOKEN}")
          expect(authorization).not.toContain(MCP_TOKEN)
          expect(launch.env.QUESTDB_CONSOLE_AGENT_TOKEN).toBe(MCP_TOKEN)
        } else {
          expect(authorization).toBe(`Bearer ${MCP_TOKEN}`)
          expect(launch.env.QUESTDB_CONSOLE_AGENT_TOKEN).toBeUndefined()
        }
        const routeState = {
          conversationId: "contract-conversation",
          toolsListed: false,
        }
        let mcpRequests = 0
        mcp = await startQuestdbMcpHttpServer({
          session: new BridgeSession({
            token: "browser-token",
            getPort: () => 1,
            consoleOrigin: "http://127.0.0.1:9000",
            getDeadlineMs: () => 1_000,
          }),
          token: MCP_TOKEN,
          routeOf: (route) => {
            if (route !== ROUTE) return null
            mcpRequests++
            return routeState
          },
          log,
        })
        agent = new AcpAgentProcess({
          launch,
          cwd: scratch,
          log,
          handlers: {
            onSessionUpdate: () => undefined,
            requestPermission: () =>
              Promise.resolve({ outcome: { outcome: "cancelled" } }),
            elicit: () => Promise.resolve({ action: "cancel" }),
            onElicitationComplete: () => undefined,
            onExit: () => undefined,
          },
        })

        // When it starts
        const connection = await agent.connection().catch((err: unknown) => {
          throw new Error(`Agent failed to initialize.${trail()}`, {
            cause: err,
          })
        })

        // Then it takes the QuestDB tools as an HTTP MCP server, reads
        // images, and can reopen its sessions
        const capabilities = connection.capabilities
        // agy 1.5.21 omits this capability flag. Verify actual discovery below.
        if (id !== "antigravity")
          expect(capabilities.mcpCapabilities?.http, trail()).toBe(true)
        expect(capabilities.promptCapabilities?.image, trail()).toBe(true)
        expect(capabilities.loadSession, trail()).toBe(true)
        expect(Boolean(capabilities.sessionCapabilities?.resume), trail()).toBe(
          expected.resumes,
        )

        // When a conversation opens a session with the QuestDB MCP server
        const opening = connection.agent.request("session/new", {
          cwd: scratch,
          mcpServers: [
            {
              type: "http",
              name: QUESTDB_MCP_SERVER_NAME,
              url: mcp.urlFor(ROUTE),
              headers: [{ name: "Authorization", value: authorization }],
            },
          ],
        })

        if (expected.newSession === "asks to sign in") {
          // Then it asks to sign in, in a way the MCP server recognizes
          const error = await opening.then(
            () => null,
            (err: unknown) => err,
          )
          expect(error, `session/new opened a session${trail()}`).not.toBe(null)
          expect(isAuthError(error), `${String(error)}${trail()}`).toBe(true)
          return
        }

        // Then it opens, with the settings the composer shows
        const session: acp.NewSessionResponse = await opening
        expect(session.sessionId, trail()).toEqual(expect.any(String))
        const config = toAgentConfig(session)
        expect(Boolean(config.model), trail()).toBe(expected.settings?.model)
        expect(Boolean(config.effort), trail()).toBe(expected.settings?.effort)

        // And it connects to the QuestDB MCP server with the token it got
        expect(
          await waitFor(
            () =>
              id === "antigravity" ? routeState.toolsListed : mcpRequests > 0,
            MCP_TIMEOUT_MS,
          ),
          `no request reached the QuestDB MCP server${trail()}`,
        ).toBe(true)
        expect(
          logs.filter((line) => /mcp http (401|403|404)/.test(line)),
          trail(),
        ).toEqual([])

        if (expected.promptAsksToSignIn) {
          // When the user sends a message
          const error = await within(
            connection.agent.request("session/prompt", {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: "Reply with OK." }],
            }),
            PROMPT_TIMEOUT_MS,
            "session/prompt",
          ).then(
            () => null,
            (err: unknown) => err,
          )

          // Then it asks to sign in, in a way the MCP server recognizes
          expect(error, `the prompt was answered${trail()}`).not.toBe(null)
          expect(isAuthError(error), `${String(error)}${trail()}`).toBe(true)
        }
      } finally {
        vi.unstubAllEnvs()
        try {
          await agent?.stop()
        } finally {
          await mcp?.stop()
        }
      }
    },
    INSTALL_TIMEOUT_MS,
  )
})
