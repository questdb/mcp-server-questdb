import { describe, expect, it } from "vitest"
import { bundleInstallPath, commandArg } from "../distribution.js"
import {
  CONNECT_TOOL,
  WAIT_TOOL,
  createPairingToolHandlers,
  isPairingToolName,
  type PairingToolsContext,
} from "../pairingTools.js"
import { buildAgents } from "../setup/agents.js"

const PAIRING_TOOLS = [CONNECT_TOOL, WAIT_TOOL] as const

const makeCtx = (
  overrides: Partial<PairingToolsContext> = {},
): PairingToolsContext => ({
  beginPairingAttempt: () => {},
  buildDeepLink: () =>
    "http://127.0.0.1:9000/?mcp-pair=1&mcp-ws=ws://127.0.0.1:57123&mcp-token=abcdefghijklmnopqrst1234",
  getCredentials: () => ({
    wsUrl: "ws://127.0.0.1:57123",
    token: "abcdefghijklmnopqrst1234",
  }),
  getPairingState: () => ({ paired: false }),
  waitForPair: () => Promise.resolve({ paired: false, reason: "timeout" }),
  ensureListening: () => Promise.resolve(),
  ...overrides,
})

describe("PAIRING_TOOLS schema", () => {
  it("declares the two pairing tools", () => {
    expect(PAIRING_TOOLS).toHaveLength(2)
    expect(PAIRING_TOOLS.map((t) => t.name).sort()).toEqual([
      "get_pairing_credentials",
      "wait_for_pairing",
    ])
  })

  it("inputSchema is a closed object with no/optional props", () => {
    for (const t of PAIRING_TOOLS) {
      expect(t.inputSchema).toMatchObject({
        type: "object",
        additionalProperties: false,
      })
    }
  })

  it("declares auto_open_browser as an optional boolean on get_pairing_credentials", () => {
    const schema = CONNECT_TOOL.inputSchema as {
      properties?: Record<string, { type?: string }>
      required?: string[]
    }
    expect(schema.properties?.auto_open_browser?.type).toBe("boolean")
    // Optional: never listed as required, so omitting it keeps the default.
    expect(schema.required ?? []).not.toContain("auto_open_browser")
  })

  it("isPairingToolName narrows correctly", () => {
    expect(isPairingToolName("get_pairing_credentials")).toBe(true)
    expect(isPairingToolName("wait_for_pairing")).toBe(true)
    expect(isPairingToolName("add_cell")).toBe(false)
  })

  it("isPairingToolName covers every name in the schema array", () => {
    for (const t of PAIRING_TOOLS) {
      expect(isPairingToolName(t.name)).toBe(true)
    }
  })
})

describe("get_pairing_credentials handler", () => {
  it("starts a fresh attempt instead of returning a cached incompatibility", async () => {
    let incompatible = true
    let listened = false
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        beginPairingAttempt: () => {
          incompatible = false
        },
        getPairingState: () =>
          incompatible
            ? {
                paired: false,
                incompatible: {
                  bridgeVersion: "1.4.0",
                  expectedBridgeVersion: "2.0.0",
                },
              }
            : { paired: false },
        ensureListening: () => {
          listened = true
          return Promise.resolve()
        },
      }),
    )

    const out = await handleConnectWebConsole({ auto_open_browser: false })
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(out.isError).toBeFalsy()
    expect(parsed.reason).not.toBe("incompatible_bridge")
    expect(parsed.deepLink).toContain("mcp-pair=1")
    expect(listened).toBe(true)
  })

  it("returns paired:false JSON when unpaired (deepLink + wsUrl + token + nextStep, camelCase)", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(makeCtx())
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.deepLink).toContain("mcp-pair=1")
    expect(parsed.wsUrl).toBe("ws://127.0.0.1:57123")
    expect(parsed.token).toBe("abcdefghijklmnopqrst1234")
    expect(parsed.nextStep).toBe("wait_for_pairing")
  })

  it("includes a pre-rendered userMessage that shows BOTH the deep link and ws_url+token", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(makeCtx())
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(typeof parsed.userMessage).toBe("string")
    const msg = parsed.userMessage as string
    expect(msg).toContain("mcp-pair=1")
    expect(msg).toContain("ws://127.0.0.1:57123")
    expect(msg).toContain("abcdefghijklmnopqrst1234")
  })

  it("reports success in browserOpened and leads the userMessage with the opened tab", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({ openBrowser: () => Promise.resolve(true) }),
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.browserOpened).toMatch(/automatically opened/i)
    expect(parsed.userMessage as string).toMatch(/should have just\s+opened/i)
    // Manual fallback must survive even when the tab opened.
    expect(parsed.userMessage as string).toContain("mcp-pair=1")
    expect(parsed.userMessage as string).toContain("ws://127.0.0.1:57123")
  })

  it("reports failure in browserOpened when the launcher cannot start (and when absent)", async () => {
    for (const openBrowser of [
      () => Promise.resolve(false),
      undefined,
    ] as const) {
      const { handleConnectWebConsole } = createPairingToolHandlers(
        makeCtx({ openBrowser }),
      )
      const out = await handleConnectWebConsole()
      const parsed = JSON.parse(out.content[0].text ?? "") as Record<
        string,
        unknown
      >
      expect(parsed.browserOpened).toMatch(/could not be opened/i)
      expect(parsed.browserOpened).toMatch(/userMessage/)
      // No misleading "a tab just opened" lead-in on the failure path.
      expect(parsed.userMessage as string).toMatch(
        /^To connect to the QuestDB Web Console/,
      )
    }
  })

  it("does not auto-open the browser when auto_open_browser is false", async () => {
    let openCalls = 0
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        openBrowser: () => {
          openCalls += 1
          return Promise.resolve(true)
        },
      }),
    )
    const out = await handleConnectWebConsole({ auto_open_browser: false })
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    // The launcher must not run when the agent opted out.
    expect(openCalls).toBe(0)
    // browserOpened reads as a deliberate skip, NOT a launcher failure.
    expect(parsed.browserOpened).toMatch(/skipped/i)
    expect(parsed.browserOpened).toMatch(/auto_open_browser/)
    // Manual-pairing lead-in, and the credentials still returned in full.
    expect(parsed.userMessage as string).toMatch(
      /^To connect to the QuestDB Web Console/,
    )
    expect(parsed.userMessage as string).toContain("mcp-pair=1")
    expect(parsed.userMessage as string).toContain("ws://127.0.0.1:57123")
  })

  it("auto-opens by default and when auto_open_browser is explicitly true", async () => {
    for (const args of [undefined, { auto_open_browser: true }] as const) {
      let openCalls = 0
      const { handleConnectWebConsole } = createPairingToolHandlers(
        makeCtx({
          openBrowser: () => {
            openCalls += 1
            return Promise.resolve(true)
          },
        }),
      )
      const out = await handleConnectWebConsole(args)
      const parsed = JSON.parse(out.content[0].text ?? "") as Record<
        string,
        unknown
      >
      expect(openCalls).toBe(1)
      expect(parsed.browserOpened).toMatch(/automatically opened/i)
    }
  })

  it("includes assistantNextActions ordered: show user first, then call wait_for_pairing", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(makeCtx())
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(Array.isArray(parsed.assistantNextActions)).toBe(true)
    const actions = parsed.assistantNextActions as string[]
    expect(actions.length).toBeGreaterThanOrEqual(2)
    // The "show user" instruction must come before the "call wait_for_pairing" instruction.
    const showIdx = actions.findIndex((a) =>
      /write a message to the user/i.test(a),
    )
    const waitIdx = actions.findIndex((a) => /wait_for_pairing/i.test(a))
    expect(showIdx).toBeGreaterThanOrEqual(0)
    expect(waitIdx).toBeGreaterThan(showIdx)
  })

  it("returns paired:true JSON with consoleOrigin + permissions (camelCase) when already paired", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: false },
          versionMismatch: null,
        }),
      }),
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(parsed.consoleOrigin).toBe("http://127.0.0.1:9000")
    expect(parsed.permissions).toEqual({
      grantSchemaAccess: true,
      read: true,
      write: false,
    })
    expect(typeof parsed.message).toBe("string")
    expect(parsed.warning).toBeUndefined()
  })

  it("surfaces a version-mismatch warning in the already-paired branch", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: {
            bridgeVersion: "0.1.0",
            expectedBridgeVersion: "0.2.0",
          },
        }),
      }),
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(typeof parsed.warning).toBe("string")
    expect(parsed.warning as string).toContain("0.1.0")
    expect(parsed.warning as string).toContain("0.2.0")
    expect(parsed.userMessage as string).toContain(
      "npx @questdb/mcp-bridge@0.2.0 upgrade",
    )
    const actions = parsed.assistantNextActions as string[]
    expect(Array.isArray(actions)).toBe(true)
    expect(actions.some((a) => /show .*userMessage.* verbatim/i.test(a))).toBe(
      true,
    )
    expect(
      actions.some((a) => a.includes("npx @questdb/mcp-bridge@0.2.0 upgrade")),
    ).toBe(true)
  })

  it("directs desktop plugin users to a compatible update on version mismatch", async () => {
    const ctx = makeCtx({
      waitForPair: () => Promise.resolve({
        paired: false,
        reason: "incompatible",
        incompatible: { bridgeVersion: "0.5.0", expectedBridgeVersion: "1.0.0" },
      }),
    })
    const handlers = createPairingToolHandlers(ctx, undefined, "chatgpt")
    const result = await handlers.handleWaitForPairing({})
    const content = result.content[0]
    if (content.type !== "text") throw new Error("Expected a text pairing result")
    const payload = JSON.parse(content.text) as Record<string, unknown>
    expect(payload.reason).toBe("incompatible_bridge")
    expect(payload.userMessage).toContain("ChatGPT plugin includes v0.5.0")
    expect(payload.upgradeCommand).toBeUndefined()
  })

  it("renders standalone download guidance for an injected channel", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: {
            bridgeVersion: "0.4.0",
            expectedBridgeVersion: "0.4.1",
          },
        }),
      }),
      undefined,
      "standalone",
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    const expectedUrl =
      "https://github.com/questdb/mcp-server-questdb/releases/download/v0.4.1/mcp-server-questdb-0.4.1.mjs"
    expect(parsed.userMessage as string).toContain(expectedUrl)
    expect(parsed.userMessage as string).toContain(
      `node ${commandArg(bundleInstallPath("0.4.1", "standalone"))} upgrade`,
    )
    expect(parsed.userMessage as string).not.toContain("npx")
    expect(parsed.upgradeCommand).toMatchObject({
      command: "node",
      args: [bundleInstallPath("0.4.1", "standalone"), "upgrade"],
    })
    expect(
      (parsed.assistantNextActions as string[]).some((action) =>
        action.includes(expectedUrl),
      ),
    ).toBe(true)
  })

  it("renders a concrete standalone path for older versions", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: {
            bridgeVersion: "0.4.0",
            expectedBridgeVersion: "0.2.0",
          },
        }),
      }),
      undefined,
      "standalone",
    )
    const parsed = JSON.parse(
      (await handleConnectWebConsole()).content[0].text ?? "",
    ) as Record<string, unknown>
    expect(parsed.userMessage as string).toContain(
      "releases/download/v0.2.0/mcp-server-questdb-0.2.0.mjs",
    )
    expect(parsed.userMessage as string).toContain(
      `node ${commandArg(bundleInstallPath("0.2.0", "standalone"))} upgrade`,
    )
    expect(parsed.userMessage as string).not.toContain("npx")
    expect(parsed.upgradeCommand).toMatchObject({
      command: "node",
      args: [bundleInstallPath("0.2.0", "standalone"), "upgrade"],
    })
    expect(parsed.userMessage as string).not.toContain("check the releases")
  })

  it.each([
    ["npm", "0.6.0", "@questdb/mcp-server-questdb@0.6.0"],
    ["standalone", "0.6.0", bundleInstallPath("0.6.0", "standalone")],
    ["npm", "0.7.0", null],
  ] as const)(
    "names the entry to edit for agents the %s upgrade of v%s does not know",
    async (channel, expectedBridgeVersion, pin) => {
      // Given a console that expects another version
      const mismatch = { bridgeVersion: "0.8.0", expectedBridgeVersion }
      const { handleConnectWebConsole } = createPairingToolHandlers(
        makeCtx({
          getPairingState: () => ({ paired: false, incompatible: mismatch }),
        }),
        undefined,
        channel,
      )

      // When the agent asks to connect
      const { content } = await handleConnectWebConsole()
      const { userMessage, assistantNextActions } = JSON.parse(
        content[0].text ?? "",
      ) as { userMessage: string; assistantNextActions: string[] }

      // Then the user and the agent read which entries to pin by hand
      const { claude, antigravity, pi, copilot } = buildAgents()
      for (const text of [userMessage, assistantNextActions.join("\n")]) {
        expect(text).not.toContain(claude.configPaths[0])
        for (const { displayName, configPaths } of [antigravity, pi, copilot]) {
          const entry = `${displayName} (${configPaths[0]})`
          if (pin) expect(text).toContain(entry)
          else expect(text).not.toContain(entry)
        }
        if (pin) expect(text).toContain(`entry to launch \`${pin}\``)
      }
    },
  )

  it("returns an actionable incompatible_bridge error when the console was refused", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: false,
          incompatible: {
            bridgeVersion: "1.4.0",
            expectedBridgeVersion: "2.0.0",
          },
        }),
      }),
    )
    const out = await handleConnectWebConsole()
    expect(out.isError).toBe(true)
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.reason).toBe("incompatible_bridge")
    expect(parsed.userMessage as string).toContain("v1.4.0")
    expect(parsed.userMessage as string).toContain(
      "npx @questdb/mcp-server-questdb@2.0.0 upgrade",
    )
    expect(Array.isArray(parsed.assistantNextActions)).toBe(true)
  })

  it("renders standalone guidance in the incompatible payload", async () => {
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: false,
          incompatible: {
            bridgeVersion: "0.4.0",
            expectedBridgeVersion: "1.0.0",
          },
        }),
      }),
      undefined,
      "standalone",
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(out.isError).toBe(true)
    expect(parsed.userMessage as string).toContain(
      "releases/download/v1.0.0/mcp-server-questdb-1.0.0.mjs",
    )
    expect(parsed.userMessage as string).toContain(
      `node ${commandArg(bundleInstallPath("1.0.0", "standalone"))} upgrade`,
    )
    expect(parsed.userMessage as string).not.toContain("npx")
    expect(parsed.upgradeCommand).toMatchObject({
      command: "node",
      args: [bundleInstallPath("1.0.0", "standalone"), "upgrade"],
    })
    expect(parsed.warning as string).toContain("Pairing was refused")
    expect(parsed.warning as string).not.toContain(
      "existing tools keep working",
    )
  })

  it("opens the ws server (ensureListening) before building the deep link", async () => {
    const order: string[] = []
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        ensureListening: () => {
          order.push("ensureListening")
          return Promise.resolve()
        },
        buildDeepLink: () => {
          order.push("buildDeepLink")
          return "http://127.0.0.1:9000/?mcp-pair=1"
        },
      }),
    )
    const out = await handleConnectWebConsole()
    expect(out.isError).toBeFalsy()
    // The deep link must never be minted before the port is listening.
    expect(order).toEqual(["ensureListening", "buildDeepLink"])
  })

  it("returns a retryable bind-failure error (no deep link) when ensureListening rejects", async () => {
    let built = false
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        ensureListening: () =>
          Promise.reject(
            new Error(
              "Port 9999 (set by MCP_BRIDGE_PORT) is in use. Pick a different port, or unset MCP_BRIDGE_PORT to use a free one.",
            ),
          ),
        buildDeepLink: () => {
          built = true
          return "should-not-be-called"
        },
      }),
    )
    const out = await handleConnectWebConsole()
    expect(out.isError).toBe(true)
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.reason).toBe("bridge_bind_failed")
    expect(parsed.error as string).toContain(
      "Port 9999 (set by MCP_BRIDGE_PORT)",
    )
    expect(typeof parsed.userMessage).toBe("string")
    expect(parsed.userMessage as string).toContain("MCP server")
    expect(parsed.userMessage as string).toContain("try connecting again")
    expect(parsed.userMessage as string).not.toMatch(/WebSocket|\bpair/i)
    expect(Array.isArray(parsed.assistantNextActions)).toBe(true)
    // Bind failed → we must not hand out a dead deep link.
    expect(built).toBe(false)
  })

  it("does not attempt to bind when already paired (server already listening)", async () => {
    let called = false
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        ensureListening: () => {
          called = true
          return Promise.resolve()
        },
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: false },
          versionMismatch: null,
        }),
      }),
    )
    const out = await handleConnectWebConsole()
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(called).toBe(false)
  })

  it("returns the same credentials payload across repeated calls", async () => {
    let calls = 0
    const { handleConnectWebConsole } = createPairingToolHandlers(
      makeCtx({
        buildDeepLink: () => {
          calls += 1
          return "http://stable-url"
        },
      }),
    )
    const a = (await handleConnectWebConsole()).content[0].text ?? ""
    const b = (await handleConnectWebConsole()).content[0].text ?? ""
    expect(a).toBe(b)
    expect(calls).toBe(2)
  })
})

describe("wait_for_pairing handler", () => {
  it("fast-paths when already paired", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(
      makeCtx({
        getPairingState: () => ({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: null,
        }),
      }),
    )
    const out = await handleWaitForPairing({})
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(parsed.consoleOrigin).toBe("http://127.0.0.1:9000")
    expect(parsed.permissions).toEqual({
      grantSchemaAccess: true,
      read: true,
      write: true,
    })
    expect(parsed.warning).toBeUndefined()
  })

  it("resolves with paired:true when the user approves AFTER wait_for_pairing has been called (wait-then-approve)", async () => {
    // Simulates: agent calls wait_for_pairing while state is S0; user
    // approves the consent modal mid-wait → bridge hello → pairWaiters
    // drain → waitForPair Promise resolves with the snapshot.
    const ctx = makeCtx({
      // getPairingState is called at the top of handleWaitForPairing
      // BEFORE waitForPair — state is still S0 there, no fast-path.
      getPairingState: () => ({ paired: false }),
      waitForPair: () =>
        Promise.resolve({
          paired: true,
          sessionId: "s1",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: null,
        }),
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    const out = await handleWaitForPairing({})
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(parsed.consoleOrigin).toBe("http://127.0.0.1:9000")
    expect(parsed.permissions).toEqual({
      grantSchemaAccess: true,
      read: true,
      write: true,
    })
    expect(parsed.warning).toBeUndefined()
  })

  it("attaches a warning string when wait_for_pairing resolves with a version mismatch", async () => {
    const ctx = makeCtx({
      waitForPair: () =>
        Promise.resolve({
          paired: true,
          sessionId: "s",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: {
            bridgeVersion: "0.1.0",
            expectedBridgeVersion: "0.2.0",
          },
        }),
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    const out = await handleWaitForPairing({})
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(true)
    expect(typeof parsed.warning).toBe("string")
    expect(parsed.warning as string).toContain("0.1.0")
    expect(parsed.warning as string).toContain("0.2.0")
    expect(parsed.userMessage as string).toContain(
      "npx @questdb/mcp-bridge@0.2.0 upgrade",
    )
    const actions = parsed.assistantNextActions as string[]
    expect(Array.isArray(actions)).toBe(true)
    expect(actions.some((a) => /show .*userMessage.* verbatim/i.test(a))).toBe(
      true,
    )
    expect(
      actions.some((a) => a.includes("npx @questdb/mcp-bridge@0.2.0 upgrade")),
    ).toBe(true)
  })

  it("returns an actionable incompatible_bridge error when waitForPair reports incompatible", async () => {
    const ctx = makeCtx({
      getPairingState: () => ({ paired: false }),
      waitForPair: () =>
        Promise.resolve({
          paired: false,
          reason: "incompatible",
          incompatible: {
            bridgeVersion: "1.4.0",
            expectedBridgeVersion: "2.0.0",
          },
        }),
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    const out = await handleWaitForPairing({})
    expect(out.isError).toBe(true)
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.reason).toBe("incompatible_bridge")
    expect(parsed.userMessage as string).toContain(
      "npx @questdb/mcp-server-questdb@2.0.0 upgrade",
    )
  })

  it("fast-paths an incompatible bridge from the initial snapshot without waiting", async () => {
    let waited = false
    const ctx = makeCtx({
      getPairingState: () => ({
        paired: false,
        incompatible: {
          bridgeVersion: "1.4.0",
          expectedBridgeVersion: "2.0.0",
        },
      }),
      waitForPair: () => {
        waited = true
        return Promise.resolve({ paired: false, reason: "timeout" })
      },
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    const out = await handleWaitForPairing({})
    expect(waited).toBe(false)
    expect(out.isError).toBe(true)
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.reason).toBe("incompatible_bridge")
  })

  it("returns timeout payload on timeout, with retry guidance (camelCase)", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(makeCtx())
    const out = await handleWaitForPairing({ timeout_ms: 1000 })
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.reason).toBe("timeout")
    expect(parsed.retryCount).toBe(1)
    expect(parsed.maxRetriesHint).toBe(10)
    expect(typeof parsed.hint).toBe("string")
    expect(parsed.retry_count).toBeUndefined()
    expect(parsed.max_retries_hint).toBeUndefined()
    // Hint should remind the assistant to verify it has shown the user
    // the credentials — the most common cause of repeated timeouts.
    expect(parsed.hint as string).toMatch(/credentials|deepLink|wsUrl|token/i)
  })

  it("increments retryCount across timeouts and resets on success", async () => {
    let pairAfter = 3
    const ctx = makeCtx({
      waitForPair: () => {
        pairAfter -= 1
        if (pairAfter > 0) {
          return Promise.resolve({ paired: false, reason: "timeout" })
        }
        return Promise.resolve({
          paired: true,
          sessionId: "s",
          consoleOrigin: "http://127.0.0.1:9000",
          permissions: { grantSchemaAccess: true, read: true, write: true },
          versionMismatch: null,
        })
      },
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    const r1 = JSON.parse(
      (await handleWaitForPairing({})).content[0].text ?? "",
    ) as Record<string, unknown>
    expect(r1.retryCount).toBe(1)
    const r2 = JSON.parse(
      (await handleWaitForPairing({})).content[0].text ?? "",
    ) as Record<string, unknown>
    expect(r2.retryCount).toBe(2)
    const r3 = JSON.parse(
      (await handleWaitForPairing({})).content[0].text ?? "",
    ) as Record<string, unknown>
    expect(r3.paired).toBe(true)
  })

  it("clamps timeout_ms to [1000, 50000]", async () => {
    let observed = 0
    const ctx = makeCtx({
      waitForPair: (ms) => {
        observed = ms
        return Promise.resolve({ paired: false, reason: "timeout" })
      },
    })
    const { handleWaitForPairing } = createPairingToolHandlers(ctx)
    await handleWaitForPairing({ timeout_ms: 500 })
    expect(observed).toBe(1000)
    await handleWaitForPairing({ timeout_ms: 999_999 })
    expect(observed).toBe(50_000)
    await handleWaitForPairing(undefined)
    expect(observed).toBe(50_000)
  })

  it("returns rate_limited reason with isError=true when bridge is at the cap", async () => {
    const ctx = makeCtx({
      waitForPair: () =>
        Promise.resolve({ paired: false, reason: "rate_limited" }),
    })
    const { handleWaitForPairing, counters } = createPairingToolHandlers(ctx)
    const out = await handleWaitForPairing({})
    const parsed = JSON.parse(out.content[0].text ?? "") as Record<
      string,
      unknown
    >
    expect(parsed.paired).toBe(false)
    expect(parsed.reason).toBe("rate_limited")
    expect(typeof parsed.message).toBe("string")
    expect(parsed.retryCount).toBeUndefined()
    expect(parsed.maxRetriesHint).toBeUndefined()
    expect(out.isError).toBe(true)
    expect(counters.waitRetries).toBe(0)
  })

  it("does NOT increment retryCount on rate_limited (only on real timeouts)", async () => {
    let nextResult: "rate_limited" | "timeout" = "rate_limited"
    const ctx = makeCtx({
      waitForPair: () => Promise.resolve({ paired: false, reason: nextResult }),
    })
    const { handleWaitForPairing, counters } = createPairingToolHandlers(ctx)
    await handleWaitForPairing({})
    await handleWaitForPairing({})
    await handleWaitForPairing({})
    expect(counters.waitRetries).toBe(0)
    nextResult = "timeout"
    const r = JSON.parse(
      (await handleWaitForPairing({})).content[0].text ?? "",
    ) as Record<string, unknown>
    expect(r.retryCount).toBe(1)
  })
})
