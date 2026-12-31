import { execSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ALL_AGENT_IDS } from "../agent/agentPresets.js"
import { parseCli } from "../cli.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { buildAgents, type AgentConfig } from "../setup/agents.js"
import { writeAgentEntry } from "../setup/applyConfig.js"
import {
  codexNotFoundError,
  type ExecFn,
  type ExecResult,
} from "../setup/codexCli.js"
import { setupLabelOf } from "../setup/runSetup.js"
import { describeOldPin, runUpgrade, upgradeAgent } from "../setup/runUpgrade.js"

const SPEC = `@questdb/mcp-server-questdb@${MCP_BRIDGE_VERSION}`
const agents = buildAgents()

const tmpPath = (name: string, content?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "qdb-upgrade-"))
  const path = join(dir, name)
  if (content !== undefined) writeFileSync(path, content)
  return path
}

// Real agent definitions (real buildEntry / format / configKey), pointed at a
// temp config file instead of the user's home directory.
const at = (agent: AgentConfig, path: string): AgentConfig => ({
  ...agent,
  displayName: "Test Agent",
  configPaths: [path],
})

describe("parseCli — upgrade", () => {
  it("routes the upgrade command to the upgrade outcome", () => {
    expect(parseCli(["upgrade"], "1.2.3", () => "")).toEqual({
      kind: "upgrade",
    })
  })
})

describe("describeOldPin", () => {
  it.each([
    ['"@questdb/mcp-server-questdb@0.3.0"', "0.3.0"],
    ['"@questdb/mcp-server-questdb"', "unpinned"],
    // legacy-name pins predate the 0.3.0 rename and must stay recognized
    ['"@questdb/mcp-bridge@0.1.0"', "0.1.0"],
    ['"@questdb/mcp-bridge@^0.1.0"', "^0.1.0"],
    // a spec corrupted by a past partial rewrite still reports what was there
    ['"@questdb/mcp-bridge@0.2.0@^0.1.0"', "0.2.0@^0.1.0"],
    ['"@questdb/mcp-bridge"', "unpinned"],
    ['"/usr/lib/node_modules/@questdb/mcp-bridge/dist/index.js"', "unpinned"],
    ['"some-other-server"', null],
  ])("%s → %s", (text, expected) => {
    expect(describeOldPin(text)).toBe(expected)
  })
})

describe("upgradeAgent — PUT semantics", () => {
  it("replaces how a hand-written entry starts, carrying only env", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-bridge@^0.1.0", "--hand-added-flag"],
            env: { CONSOLE_ORIGIN: "http://x", LOG_PATH: "/tmp/bridge.log" },
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    if (r.kind === "updated") expect(r.from).toBe("^0.1.0")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcpServers.questdb).toEqual({
      command: "npx",
      args: ["-y", SPEC],
      env: { CONSOLE_ORIGIN: "http://x", LOG_PATH: "/tmp/bridge.log" },
    })
  })

  it("converts a global-install path entry to the canonical npx spec", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "node",
            args: ["/usr/lib/node_modules/@questdb/mcp-bridge/dist/index.js"],
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    if (r.kind === "updated") expect(r.from).toBe("unpinned")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcpServers.questdb).toEqual({
      command: "npx",
      args: ["-y", SPEC],
    })
  })

  it("overwrites a questdb entry that doesn't reference the bridge", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: { questdb: { url: "https://example.com/mcp" } },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    if (r.kind === "updated") expect(r.from).toBeNull()
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcpServers.questdb).toEqual({
      command: "npx",
      args: ["-y", SPEC],
    })
  })

  it("leaves sibling server entries untouched", async () => {
    const sibling = {
      command: "npx",
      args: ["-y", "@questdb/mcp-bridge-cli@1.0.0"],
    }
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-bridge@0.0.1"],
          },
          other: sibling,
        },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: Record<string, unknown>
    }
    expect(parsed.mcpServers.other).toEqual(sibling)
  })

  it("ignores bridge mentions outside the questdb entry (claude.json history)", async () => {
    const raw = JSON.stringify({
      mcpServers: {},
      history: ["please upgrade @questdb/mcp-bridge@0.1.0 for me"],
    })
    const path = tmpPath("config.json", raw)
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("absent")
    expect(readFileSync(path, "utf-8")).toBe(raw)
  })

  it("preserves comments outside the entry in a JSONC config", async () => {
    const path = tmpPath(
      "opencode.jsonc",
      `{\n  // my opencode config\n  "mcp": {\n    "questdb": { "type": "local", "command": ["npx", "-y", "@questdb/mcp-bridge@0.0.1"], "enabled": true }\n  }\n}\n`,
    )
    const r = await upgradeAgent(at(agents.opencode, path))
    expect(r.kind).toBe("updated")
    expect(readFileSync(path, "utf-8")).toContain("// my opencode config")
  })

  it("carries `environment` and restores canonical fields for OpenCode", async () => {
    const path = tmpPath(
      "opencode.json",
      JSON.stringify({
        mcp: {
          questdb: {
            type: "local",
            command: ["npx", "-y", "@questdb/mcp-bridge@0.1.0"],
            environment: { CONSOLE_ORIGIN: "http://x" },
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.opencode, path))
    expect(r.kind).toBe("updated")
    if (r.kind === "updated") expect(r.from).toBe("0.1.0")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcp: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcp.questdb).toEqual({
      type: "local",
      command: ["npx", "-y", SPEC],
      environment: { CONSOLE_ORIGIN: "http://x" },
      enabled: true,
    })
  })

  const oldLaunch = {
    command: "npx",
    args: ["-y", "@questdb/mcp-server-questdb@0.5.0"],
    env: { CONSOLE_ORIGIN: "http://x" },
  }
  const newLaunch = { ...oldLaunch, args: ["-y", SPEC] }
  const remote = { url: "http://x/mcp", headers: { Authorization: "Bearer a" } }
  const copilotLimit = { type: "local", tools: ["list_notebooks"] }
  it.each([
    ["copilot", oldLaunch, { ...copilotLimit, timeout: 5000 }],
    ["antigravity", oldLaunch, { enabledTools: ["list_notebooks"] }],
    ["pi", oldLaunch, { excludeTools: ["run_query"], disabled: false }],
    // An entry can't both launch a command and point at a remote server.
    [
      "copilot",
      { type: "http", ...remote, oauthClientId: "a", oauthScopes: ["b"] },
      { ...copilotLimit, oidc: true },
    ],
    [
      "antigravity",
      { serverUrl: "http://x/mcp", headers: {}, oauth: { clientId: "a" } },
      { disabledTools: ["a"], timeoutSeconds: 600 },
    ],
    ["pi", { type: "http", ...remote }, { exposure: "direct", timeout: 9 }],
    ["pi", { ...remote, oauth: {}, auth: { provider: "a" } }, { cwd: "/a" }],
    ["claude", oldLaunch, { timeout: 600_000 }],
    ["claude", { type: "http", ...remote, headersHelper: "a" }, { timeout: 9 }],
    ["cursor", oldLaunch, { enabledTools: ["a"], envFile: "/a/.env" }],
    [
      "cursor",
      { ...remote, auth: { CLIENT_ID: "a" }, tls: {}, placement: "client" },
      { enabledTools: ["a"] },
    ],
    ["gemini", oldLaunch, { includeTools: ["a"], trust: true, timeout: 9 }],
    [
      "gemini",
      { httpUrl: "http://x/mcp", headers: {}, authProviderType: "a" },
      { excludeTools: ["a"], description: "a" },
    ],
  ] as const)(
    "changes only how the %s entry starts the server (from %j)",
    async (id, launch, userFields) => {
      // Given an entry the user limited by hand
      const config = JSON.stringify({
        mcpServers: { questdb: { ...userFields, ...launch } },
      })
      const upgraded = at(agents[id], tmpPath("mcp.json", config))
      const setUp = at(agents[id], tmpPath("mcp.json", config))

      // When upgrading it, or running setup again
      expect((await upgradeAgent(upgraded)).kind).toBe("updated")
      await writeAgentEntry(setUp, newLaunch.env)

      // Then it launches this version and the user's fields stay
      const entryOf = (agent: AgentConfig) =>
        (
          JSON.parse(readFileSync(agent.configPaths[0], "utf-8")) as {
            mcpServers: { questdb: Record<string, unknown> }
          }
        ).mcpServers.questdb
      const { env, ...bareLaunch } = newLaunch
      expect(entryOf(upgraded)).toEqual({
        ...userFields,
        ...("command" in launch ? newLaunch : bareLaunch),
      })
      expect(entryOf(setUp)).toEqual({ ...userFields, ...bareLaunch, env })
      expect((await upgradeAgent(upgraded)).kind).toBe("current")
    },
  )

  it.each(
    ALL_AGENT_IDS.filter((id) => id !== "codex").flatMap((id) => [
      [id, { disabled: true }] as const,
      [id, { enabled: false }] as const,
    ]),
  )("turns a %s entry with %j on in setup, not in upgrade", async (id, off) => {
    // Given an entry that is turned off, of this version and of another
    const agent = agents[id]
    const entryOf = ({ configPaths }: AgentConfig) =>
      (
        JSON.parse(readFileSync(configPaths[0], "utf-8")) as Record<
          string,
          Record<string, unknown>
        >
      )[agent.configKey].questdb
    const right = agent.buildEntry({}, { timeout: 9 })
    const old = { ...right, command: "old" }
    const write = (entry: Record<string, unknown>) =>
      at(
        agent,
        tmpPath(
          "mcp.json",
          JSON.stringify({
            [agent.configKey]: { questdb: { ...entry, ...off } },
          }),
        ),
      )

    // When upgrading each
    const [upgraded, upgradedOld] = [write(right), write(old)]
    const kinds = [
      (await upgradeAgent(upgraded)).kind,
      (await upgradeAgent(upgradedOld)).kind,
    ]

    // Then both have this version and stay off
    expect(kinds).toEqual(["current", "updated"])
    expect(entryOf(upgraded)).toEqual({ ...right, ...off })
    expect(entryOf(upgradedOld)).toEqual({ ...right, ...off })

    // And when setup runs on each, twice, it turns them on and says so once
    for (const target of [write(right), write(old)]) {
      const first = await writeAgentEntry(target, {})
      const second = await writeAgentEntry(target, {})
      expect([first, second].map(setupLabelOf)).toEqual([
        "configured (updated)",
        "configured",
      ])
      expect(entryOf(target)).toEqual(right)
    }
  })

  it("keeps the timeout and folder of an OpenCode entry", async () => {
    // Given a remote entry with fields the user added
    const userFields = { timeout: 60_000, cwd: "/a" }
    const config = JSON.stringify({
      mcp: { questdb: { type: "remote", ...remote, oauth: {}, ...userFields } },
    })
    const upgraded = tmpPath("opencode.json", config)
    const setUp = tmpPath("opencode.json", config)

    // When upgrading it, or running setup again
    await upgradeAgent(at(agents.opencode, upgraded))
    await writeAgentEntry(at(agents.opencode, setUp), {})

    // Then it launches this version and those fields stay
    for (const path of [upgraded, setUp])
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({
        mcp: {
          questdb: {
            ...userFields,
            type: "local",
            command: ["npx", "-y", SPEC],
            enabled: true,
          },
        },
      })
  })

  // Codex is delegated to its own CLI: `codex mcp get --json` to read,
  // `codex mcp add` to PUT. These tests fake the exec; the real binary is
  // exercised by the integration suite below.
  const codexGetJson = (
    args: string[],
    env?: Record<string, string>,
    enabled = true,
  ): string =>
    JSON.stringify({
      name: "questdb",
      enabled,
      transport: {
        type: "stdio",
        command: "npx",
        args,
        env: env ?? null,
        env_vars: [],
        cwd: null,
      },
    })

  const fakeCodex = (
    results: ExecResult[],
  ): { exec: ExecFn; calls: string[][] } => {
    const calls: string[][] = []
    const exec: ExecFn = (args) => {
      calls.push(args)
      const r = results[calls.length - 1]
      return r
        ? Promise.resolve(r)
        : Promise.reject(new Error("unexpected codex call"))
    }
    return { exec, calls }
  }

  const windows = process.platform === "win32"
  it.each(windows ? ["absolute"] : ["absolute", "relative", "unusable"])(
    "does not skip an existing Codex entry (%s PATH lookup)",
    async (kind) => {
      // Given a stand-in CLI on PATH and no other Codex installation
      const bin = mkdtempSync(join(tmpdir(), "qdb-upgrade-"))
      const entry = codexGetJson(["-y", "@questdb/mcp-server-questdb@0.3.0"])
      try {
        vi.stubEnv("HOME", bin)
        vi.stubEnv("USERPROFILE", bin)
        vi.stubEnv("APPDATA", undefined)
        vi.stubEnv("CODEX_HOME", bin)
        vi.stubEnv("CODEX_PATH", undefined)
        vi.stubEnv(
          "PATH",
          kind === "absolute" ? bin : relative(process.cwd(), bin),
        )
        const interpreter =
          kind === "unusable" ? join(bin, "missing") : "/bin/sh"
        writeFileSync(
          join(bin, windows ? "codex.cmd" : "codex"),
          windows
            ? `@echo off\r\n>>"%CODEX_HOME%\\calls" echo %*\r\nif "%2"=="get" echo ${entry}\r\n`
            : `#!${interpreter}\necho "$*" >> "$CODEX_HOME/calls"\nif [ "$2" = get ]; then echo '${entry}'; fi\n`,
          { mode: 0o755 },
        )

        // When upgrade discovers Codex and asks it to update the entry
        const result = await upgradeAgent(buildAgents().codex)

        // Then upgrade either reports an actionable failure or updates the pin
        if (kind === "unusable") {
          expect(result.kind).toBe("failed")
          if (result.kind === "failed")
            expect(result.error).toContain(
              "set CODEX_PATH to the absolute path",
            )
          return
        }
        expect(result).toMatchObject({ kind: "updated", from: "0.3.0" })
        expect(
          readFileSync(join(bin, "calls"), "utf8").trim().split(/\r?\n/),
        ).toEqual([
          "mcp get questdb --json",
          `mcp add questdb -- npx -y ${SPEC}`,
        ])
      } finally {
        vi.unstubAllEnvs()
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )

  it("re-pins codex via `codex mcp add`, re-passing the existing env", async () => {
    const { exec, calls } = fakeCodex([
      {
        code: 0,
        stdout: codexGetJson(["-y", "@questdb/mcp-bridge@0.0.1"], {
          CONSOLE_ORIGIN: "http://localhost:9000",
        }),
        stderr: "",
      },
      { code: 0, stdout: "Added global MCP server 'questdb'.\n", stderr: "" },
    ])
    const r = await upgradeAgent(agents.codex, exec)
    expect(r.kind).toBe("updated")
    if (r.kind === "updated") expect(r.from).toBe("0.0.1")
    expect(calls[0]).toEqual(["mcp", "get", "questdb", "--json"])
    expect(calls[1]).toEqual([
      "mcp",
      "add",
      "questdb",
      "--env",
      "CONSOLE_ORIGIN=http://localhost:9000",
      "--",
      "npx",
      "-y",
      SPEC,
    ])
  })

  it("reports codex current without writing when already canonical", async () => {
    const { exec, calls } = fakeCodex([
      { code: 0, stdout: codexGetJson(["-y", SPEC]), stderr: "" },
    ])
    const r = await upgradeAgent(agents.codex, exec)
    expect(r.kind).toBe("current")
    expect(calls).toHaveLength(1)
  })

  it.each([
    [SPEC, "current"],
    ["@questdb/mcp-server-questdb@0.5.0", "off"],
  ])(
    "leaves a Codex entry of %s alone that is turned off",
    async (spec, kind) => {
      // Given an entry that `codex mcp add` would turn on
      const { exec, calls } = fakeCodex([
        {
          code: 0,
          stdout: codexGetJson(["-y", spec], undefined, false),
          stderr: "",
        },
      ])

      // When upgrading it
      const r = await upgradeAgent(agents.codex, exec)

      // Then it is only read
      expect(r.kind).toBe(kind)
      expect(calls).toEqual([["mcp", "get", "questdb", "--json"]])
    },
  )

  it("reports codex absent when no questdb server is configured", async () => {
    const { exec } = fakeCodex([
      {
        code: 1,
        stdout: "",
        stderr: "Error: No MCP server named 'questdb' found.\n",
      },
    ])
    expect((await upgradeAgent(agents.codex, exec)).kind).toBe("absent")
  })

  it("reports codex absent when the codex CLI is not installed", async () => {
    const exec: ExecFn = () => Promise.reject(codexNotFoundError())
    expect((await upgradeAgent(agents.codex, exec)).kind).toBe("absent")
  })

  it("reports codex failed when its CLI rejects (broken config, old codex)", async () => {
    const { exec } = fakeCodex([
      {
        code: 1,
        stdout: "",
        stderr: "Error: failed to load configuration\n",
      },
    ])
    const r = await upgradeAgent(agents.codex, exec)
    expect(r.kind).toBe("failed")
    if (r.kind === "failed") expect(r.error).toContain("codex mcp get")
  })

  it("reports codex failed when the add step fails after a good get", async () => {
    const { exec } = fakeCodex([
      {
        code: 0,
        stdout: codexGetJson(["-y", "@questdb/mcp-bridge@0.0.1"]),
        stderr: "",
      },
      { code: 1, stdout: "", stderr: "Error: cannot write config\n" },
    ])
    const r = await upgradeAgent(agents.codex, exec)
    expect(r.kind).toBe("failed")
    if (r.kind === "failed") expect(r.error).toContain("codex mcp add")
  })

  it("coerces numeric and boolean JSON env values to strings", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-bridge@0.0.1"],
            env: {
              CONSOLE_ORIGIN: "http://x",
              MCP_BRIDGE_PORT: 9345,
              DEBUG: true,
              BROKEN: null,
              NESTED: { a: 1 },
            },
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: { questdb: { env: Record<string, string> } }
    }
    expect(parsed.mcpServers.questdb.env).toEqual({
      CONSOLE_ORIGIN: "http://x",
      MCP_BRIDGE_PORT: "9345",
      DEBUG: "true",
    })
  })

  it("reads only OpenCode's `environment`, ignoring a stray `env` key", async () => {
    const path = tmpPath(
      "opencode.json",
      JSON.stringify({
        mcp: {
          questdb: {
            type: "local",
            command: ["npx", "-y", "@questdb/mcp-bridge@0.1.0"],
            env: { STALE: "inert-copy" },
            environment: { CONSOLE_ORIGIN: "http://live:9000" },
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.opencode, path))
    expect(r.kind).toBe("updated")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcp: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcp.questdb).toEqual({
      type: "local",
      command: ["npx", "-y", SPEC],
      environment: { CONSOLE_ORIGIN: "http://live:9000" },
      enabled: true,
    })
  })

  it("does not promote a stray `environment` key for env-based agents", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-bridge@0.1.0"],
            environment: { CONSOLE_ORIGIN: "http://inert" },
          },
        },
      }),
    )
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("updated")
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
      mcpServers: { questdb: Record<string, unknown> }
    }
    expect(parsed.mcpServers.questdb).toEqual({
      command: "npx",
      args: ["-y", SPEC],
    })
  })

  it("is idempotent: the second run reports current", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-bridge@0.0.1"],
          },
        },
      }),
    )
    const agent = at(agents.claude, path)
    expect((await upgradeAgent(agent)).kind).toBe("updated")
    expect((await upgradeAgent(agent)).kind).toBe("current")
  })

  it("reports absent for a missing config (ENOENT)", async () => {
    const r = await upgradeAgent(at(agents.claude, tmpPath("nope.json")))
    expect(r.kind).toBe("absent")
  })

  it("reports absent when no questdb entry exists", async () => {
    const path = tmpPath(
      "config.json",
      JSON.stringify({ mcpServers: { other: { command: "foo" } } }),
    )
    expect((await upgradeAgent(at(agents.claude, path))).kind).toBe("absent")
  })

  it("reports failed (not absent) for a present-but-unreadable config", async () => {
    // A directory where a file is expected: it exists, so it's not ENOENT —
    // reading it fails (EISDIR). It must surface as a failure, never be
    // silently skipped as if the bridge spec weren't there.
    const dir = mkdtempSync(join(tmpdir(), "qdb-upgrade-"))
    expect((await upgradeAgent(at(agents.claude, dir))).kind).toBe("failed")
  })

  it("reports failed for an unparseable config and leaves it untouched", async () => {
    const raw = '{ "mcpServers": { "questdb": '
    const path = tmpPath("config.json", raw)
    const r = await upgradeAgent(at(agents.claude, path))
    expect(r.kind).toBe("failed")
    expect(readFileSync(path, "utf-8")).toBe(raw)
  })

  it("reports removed non-env Codex settings when upgrade overwrites an entry", async () => {
    // Given a Codex entry with hand-added tool_timeout_sec and disabled_tools
    const codexExec: ExecFn = vi.fn((args: string[]) => {
      if (args[0] === "mcp" && args[1] === "get") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            name: "questdb",
            enabled: true,
            tool_timeout_sec: 120,
            disabled_tools: ["delete_tab"],
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "@questdb/mcp-server-questdb@0.5.0"],
              env: {},
            },
          }),
          stderr: "",
        })
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" })
    })

    // When upgradeAgent replaces the Codex entry
    const outcome = await upgradeAgent(agents.codex, codexExec)

    // Then the outcome records the removed settings for runUpgrade to warn the user
    expect(outcome).toMatchObject({
      kind: "updated",
      from: "0.5.0",
      lost: ["disabled_tools", "tool_timeout_sec"],
    })
  })

  it("prints a non-fatal advisory during runUpgrade when Grok Build has ~/.grok/config.toml", async () => {
    // Given a home with an older ~/.cursor/mcp.json entry and an existing ~/.grok/config.toml
    const home = mkdtempSync(join(tmpdir(), "qdb-upgrade-grok-"))
    const cursorDir = join(home, ".cursor")
    const grokDir = join(home, ".grok")
    mkdirSync(cursorDir, { recursive: true })
    mkdirSync(grokDir, { recursive: true })
    writeFileSync(
      join(cursorDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-server-questdb@0.5.0"],
          },
        },
      }),
    )
    const tomlPath = join(grokDir, "config.toml")
    const originalToml = '[mcp_servers.questdb]\ncommand = "custom"\n'
    writeFileSync(tomlPath, originalToml)
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("PATH", "")
    vi.stubEnv("GROK_HOME", undefined)
    vi.stubEnv("CODEX_HOME", join(home, ".codex"))
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"))
    vi.stubEnv("COPILOT_HOME", join(home, ".copilot"))
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"))
    const lines: string[] = []
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args) => void lines.push(args.join(" ")))
    try {
      // When runUpgrade runs
      const code = await runUpgrade()

      // Then it upgrades ~/.cursor/mcp.json, leaves config.toml untouched, and prints the precedence note
      expect(code).toBe(0)
      const output = lines.join("\n")
      expect(output).toContain("Grok Build:")
      expect(output).toContain(tomlPath)
      expect(output).toContain("was not edited")
      expect(readFileSync(tomlPath, "utf8")).toBe(originalToml)
    } finally {
      logSpy.mockRestore()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
})

// End-to-end against the real codex binary in a throwaway CODEX_HOME. Skipped
// where codex isn't installed (CI); the mocked tests above always run.
const hasCodex = ((): boolean => {
  try {
    execSync("codex --version", { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasCodex)("upgradeAgent — real codex CLI", () => {
  it(
    "re-pins the questdb entry via codex mcp add, preserving env",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "qdb-codex-home-"))
      writeFileSync(
        join(dir, "config.toml"),
        '[mcp_servers.questdb]\ncommand = "npx"\nargs = ["-y", "@questdb/mcp-bridge@0.0.1"]\n\n' +
          '[mcp_servers.questdb.env]\nCONSOLE_ORIGIN = "http://localhost:9000"\n',
      )
      const prev = process.env.CODEX_HOME
      process.env.CODEX_HOME = dir
      try {
        const agent = {
          ...agents.codex,
          displayName: "Test Agent",
          configPaths: [join(dir, "config.toml")],
        }
        const r = await upgradeAgent(agent)
        expect(r.kind).toBe("updated")
        if (r.kind === "updated") expect(r.from).toBe("0.0.1")
        const content = readFileSync(join(dir, "config.toml"), "utf-8")
        expect(content).toContain(SPEC)
        expect(content).toContain("CONSOLE_ORIGIN")
        expect(content).toContain("http://localhost:9000")
        expect(content).not.toContain("0.0.1")
        // Second run round-trips codex's own output → current, no write.
        expect((await upgradeAgent(agent)).kind).toBe("current")
      } finally {
        if (prev === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = prev
      }
    },
  )
})
