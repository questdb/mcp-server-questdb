import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { access } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseCli } from "../cli.js"
import { ALL_AGENT_IDS } from "../agent/agentPresets.js"
import { buildAgents, BRIDGE_PACKAGE_SPEC } from "../setup/agents.js"
import {
  detectInstalledAgents,
  resolveConfigPath,
  writeAgentEntry,
} from "../setup/applyConfig.js"
import { agentFlagOf, setupLabelOf } from "../setup/runSetup.js"
import type { ExecFn, ExecResult } from "../setup/codexCli.js"
import {
  buildBridgeEnv,
  validateConsoleOrigin,
  validatePort,
} from "../setup/env.js"
import { upsertJsonServer } from "../setup/configWriter.js"

const tempDirs: string[] = []

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "qdb-setup-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("parseCli", () => {
  it("routes the setup command to the setup outcome", () => {
    // Given the `setup` argument
    const argv = ["setup"]

    // When parsing the CLI
    const outcome = parseCli(argv, "1.2.3", () => "")

    // Then it resolves to the setup outcome
    expect(outcome).toEqual({ kind: "setup" })
  })
})

describe("agents — buildEntry", () => {
  it("emits a bare {command,args} entry when no env is set", () => {
    // Given the JSON agents and an empty env
    const agents = buildAgents()

    // When building each entry
    // Then no env block is attached and the bridge spec is version-pinned
    for (const id of [
      "claude",
      "cursor",
      "antigravity",
      "pi",
      "gemini",
    ] as const) {
      expect(agents[id].buildEntry({})).toEqual({
        command: "npx",
        args: ["-y", BRIDGE_PACKAGE_SPEC],
      })
    }
  })

  it("attaches an env block when env has keys", () => {
    // Given an env override
    const agents = buildAgents()
    const env = { CONSOLE_ORIGIN: "https://q.example.com" }

    // When building Claude's entry
    const entry = agents.claude.buildEntry(env)

    // Then the env is included
    expect(entry).toEqual({
      command: "npx",
      args: ["-y", BRIDGE_PACKAGE_SPEC],
      env,
    })
  })

  it("gives OpenCode its array command, `environment`, and enabled flag", () => {
    // Given OpenCode with and without env
    const agents = buildAgents()

    // When building its entries
    // Then it uses OpenCode's distinct shape
    expect(agents.opencode.buildEntry({})).toEqual({
      type: "local",
      command: ["npx", "-y", BRIDGE_PACKAGE_SPEC],
      enabled: true,
    })
    expect(agents.opencode.buildEntry({ MCP_BRIDGE_PORT: "9123" })).toEqual({
      type: "local",
      command: ["npx", "-y", BRIDGE_PACKAGE_SPEC],
      environment: { MCP_BRIDGE_PORT: "9123" },
      enabled: true,
    })
  })

  it("delegates Codex to its CLI and edits JSON files for the rest", () => {
    // Given all agents
    const agents = buildAgents()

    // When inspecting their formats
    // Then only Codex goes through `codex mcp`
    expect(agents.codex.format).toBe("codex-cli")
    for (const id of ALL_AGENT_IDS.filter((id) => id !== "codex")) {
      expect(agents[id].format).toBe("json")
    }
  })
})

describe("agents — Pi", () => {
  it.each([
    [resolve("/tmp/pi-home/agent"), resolve("/tmp/pi-home/agent")],
    ["~/pi-work", join(homedir(), "pi-work")],
  ])(
    "writes Pi's user-level mcp.json, in the dir PI_CODING_AGENT_DIR=%s names",
    (value, dir) => {
      // Given Pi's agent dir moved by PI_CODING_AGENT_DIR, where Pi expands ~
      const saved = process.env.PI_CODING_AGENT_DIR
      process.env.PI_CODING_AGENT_DIR = value
      try {
        // When building the agents
        const pi = buildAgents().pi

        // Then setup edits <dir>/mcp.json under mcpServers, like Claude's entry
        expect(pi.displayName).toBe("Pi")
        expect(pi.configPaths).toEqual([join(dir, "mcp.json")])
        expect(pi.configKey).toBe("mcpServers")
        expect(pi.detectPaths).toEqual([dir])
        expect(pi.buildEntry({ MCP_BRIDGE_PORT: "9123" })).toEqual({
          command: "npx",
          args: ["-y", BRIDGE_PACKAGE_SPEC],
          env: { MCP_BRIDGE_PORT: "9123" },
        })
      } finally {
        if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = saved
      }
    },
  )
})

describe("setup agent registry", () => {
  it("writes the global Antigravity and Copilot stdio formats", () => {
    vi.stubEnv("COPILOT_HOME", undefined)
    const { antigravity, copilot } = buildAgents()
    const env = { MCP_BRIDGE_PORT: "9123" }
    const launch = { command: "npx", args: ["-y", BRIDGE_PACKAGE_SPEC], env }
    expect(antigravity.configPaths).toEqual([
      join(homedir(), ".gemini", "config", "mcp_config.json"),
    ])
    expect(copilot.configPaths).toEqual([
      join(homedir(), ".copilot", "mcp-config.json"),
    ])
    expect(copilot.detectPaths).toEqual([join(homedir(), ".copilot")])
    expect(antigravity.configKey).toBe("mcpServers")
    expect(copilot.configKey).toBe("mcpServers")
    expect(antigravity.buildEntry(env)).toEqual(launch)
    expect(copilot.buildEntry(env)).toEqual({
      ...launch,
      type: "local",
      tools: ["*"],
    })
  })

  it("honors COPILOT_HOME for Copilot config and detection paths", () => {
    const customCopilotHome = join(tmpdir(), "custom-copilot-home")
    vi.stubEnv("COPILOT_HOME", customCopilotHome)
    const { copilot } = buildAgents()
    expect(copilot.configPaths).toEqual([
      join(customCopilotHome, "mcp-config.json"),
    ])
    expect(copilot.detectPaths).toEqual([customCopilotHome])
  })
})

describe("resolveConfigPath", () => {
  it("targets the first candidate that already exists", async () => {
    // Given two candidates where only the second exists on disk
    const dir = makeTempDir()
    const canonical = join(dir, "opencode.json")
    const existing = join(dir, "opencode.jsonc")
    writeFileSync(existing, "{}")

    // When resolving the path
    const resolved = await resolveConfigPath([canonical, existing])

    // Then the existing file wins
    expect(resolved).toBe(existing)
  })

  it("falls back to the canonical candidate when none exist", async () => {
    // Given two candidates, neither on disk
    const dir = makeTempDir()
    const canonical = join(dir, "opencode.json")
    const variant = join(dir, "opencode.jsonc")

    // When resolving the path
    const resolved = await resolveConfigPath([canonical, variant])

    // Then it falls back to the first (canonical) candidate
    expect(resolved).toBe(canonical)
  })

  it("gives every agent a candidate, and OpenCode several", () => {
    // Given all agents
    const agents = buildAgents()

    // When inspecting their candidate paths
    // Then each has at least one, and OpenCode has variants
    for (const id of ALL_AGENT_IDS) {
      expect(agents[id].configPaths.length).toBeGreaterThan(0)
    }
    expect(agents.opencode.configPaths.length).toBeGreaterThan(1)
  })
})

describe("validateConsoleOrigin", () => {
  it("accepts blank and http/https origins", () => {
    // Given blank and well-formed origins
    // When validating each
    // Then all pass
    expect(validateConsoleOrigin("")).toBe(true)
    expect(validateConsoleOrigin("http://127.0.0.1:9000")).toBe(true)
    expect(validateConsoleOrigin("https://q.example.com")).toBe(true)
  })

  it("rejects junk and non-http schemes with a reason", () => {
    // Given an unparseable string and an ftp origin
    // When validating each
    // Then each returns a human-readable reason
    expect(typeof validateConsoleOrigin("not a url")).toBe("string")
    expect(typeof validateConsoleOrigin("ftp://x")).toBe("string")
  })
})

describe("validatePort", () => {
  it("accepts auto, blank, and a valid port", () => {
    // Given the sentinel, blank, and an in-range port
    // When validating each
    // Then all pass
    expect(validatePort("auto")).toBe(true)
    expect(validatePort("")).toBe(true)
    expect(validatePort("9000")).toBe(true)
  })

  it("rejects a non-numeric and an out-of-range port with a reason", () => {
    // Given bad port strings
    // When validating each
    // Then each returns a reason
    expect(typeof validatePort("abc")).toBe("string")
    expect(typeof validatePort("70000")).toBe("string")
  })
})

describe("buildBridgeEnv", () => {
  const defaults = {
    consoleOrigin: "",
    port: "auto",
  }

  it("emits nothing when every answer is left at its default", () => {
    // Given the default answers
    // When building the env
    const env = buildBridgeEnv(defaults)

    // Then it is empty
    expect(env).toEqual({})
  })

  it("preserves an explicitly chosen localhost URL", () => {
    const answers = { ...defaults, consoleOrigin: "http://127.0.0.1:9000/" }
    expect(buildBridgeEnv(answers)).toEqual({
      CONSOLE_ORIGIN: "http://127.0.0.1:9000",
    })
  })

  it("emits each changed var, normalizing the origin and port", () => {
    // Given overridden answers
    const answers = {
      consoleOrigin: "https://q.example.com:9000",
      port: "9123",
    }

    // When building the env
    const env = buildBridgeEnv(answers)

    // Then both are emitted in normalized form
    expect(env).toEqual({
      CONSOLE_ORIGIN: "https://q.example.com:9000",
      MCP_BRIDGE_PORT: "9123",
    })
  })
})

describe("upsertJsonServer", () => {
  it("creates the section on an empty file", () => {
    // Given an empty file
    // When upserting our server
    const content = upsertJsonServer("", "mcpServers", "questdb", {
      command: "npx",
    })

    // Then a fresh section is written
    expect(JSON.parse(content)).toEqual({
      mcpServers: { questdb: { command: "npx" } },
    })
  })

  it("preserves sibling servers and other top-level keys", () => {
    // Given a config with another server and an unrelated key
    const existing =
      '{ "$schema": "x", "mcpServers": { "other": { "command": "other" } } }'

    // When upserting our server
    const content = upsertJsonServer(existing, "mcpServers", "questdb", {
      command: "npx",
    })

    // Then the sibling and the key survive alongside ours
    expect(JSON.parse(content)).toEqual({
      $schema: "x",
      mcpServers: { other: { command: "other" }, questdb: { command: "npx" } },
    })
  })

  it("preserves comments and formatting in a JSONC file", () => {
    // Given a JSONC file with a comment and a sibling server
    const existing = [
      "{",
      "  // keep my server",
      '  "mcpServers": {',
      '    "other": { "command": "other" }',
      "  }",
      "}",
      "",
    ].join("\n")

    // When upserting our server
    const content = upsertJsonServer(existing, "mcpServers", "questdb", {
      command: "npx",
    })

    // Then the comment survives and our server is added alongside the sibling
    expect(content).toContain("// keep my server")
    expect(content).toContain('"questdb"')
    expect(content).toContain('"other"')
  })

  it("is idempotent on a re-upsert", () => {
    // Given a config that already has our server
    const entry = { command: "npx", args: ["-y", "@questdb/mcp-bridge"] }
    const first = upsertJsonServer("", "mcpServers", "questdb", entry)

    // When upserting the same entry again
    const second = upsertJsonServer(first, "mcpServers", "questdb", entry)

    // Then the config is unchanged
    expect(second).toBe(first)
  })

  it("refuses to touch a structurally invalid file", () => {
    // Given a file with a genuine syntax error (a dropped closing brace)
    const broken = '{ "mcpServers": { "other": { "command": "x" }'

    // When upserting our server
    // Then it throws rather than writing still-broken output
    expect(() =>
      upsertJsonServer(broken, "mcpServers", "questdb", { command: "npx" }),
    ).toThrow()
  })

  it("accepts valid JSONC with comments and trailing commas", () => {
    // Given a valid JSONC file (comment + trailing comma)
    const jsonc =
      '{\n  // c\n  "mcpServers": {\n    "other": { "command": "x" },\n  }\n}'

    // When upserting our server
    // Then it does not abort, and adds our server
    let content = ""
    expect(() => {
      content = upsertJsonServer(jsonc, "mcpServers", "questdb", {
        command: "npx",
      })
    }).not.toThrow()
    expect(content).toContain('"questdb"')
  })
})

describe("writeAgentEntry — codex CLI delegation", () => {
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

  const absent: ExecResult = {
    code: 1,
    stdout: "",
    stderr: "Error: No MCP server named 'questdb' found.\n",
  }
  const added: ExecResult = {
    code: 0,
    stdout: "Added global MCP server 'questdb'.\n",
    stderr: "",
  }
  const stdio = (spec: string) => ({
    type: "stdio",
    command: "npx",
    args: ["-y", spec],
  })
  const existing = (
    spec: string,
    settings: Record<string, unknown>,
  ): ExecResult => ({
    code: 0,
    stdout: JSON.stringify({
      name: "questdb",
      enabled: true,
      transport: stdio(spec),
      enabled_tools: null,
      ...settings,
    }),
    stderr: "",
  })

  it("creates a fresh custom CODEX_HOME before invoking Codex", async () => {
    const dir = join(makeTempDir(), "codex")
    vi.stubEnv("CODEX_HOME", dir)
    const exec: ExecFn = async (args) => {
      await access(dir)
      return args[1] === "get"
        ? { code: 1, stdout: "", stderr: "No MCP server named questdb" }
        : { code: 0, stdout: "", stderr: "" }
    }
    expect((await writeAgentEntry(buildAgents().codex, {}, exec)).kind).toBe(
      "added",
    )
  })

  it("PUTs via `codex mcp add` on a fresh setup", async () => {
    // Given codex has no questdb server yet
    const { exec, calls } = fakeCodex([absent, added])

    // When applying with an env override
    const res = await writeAgentEntry(
      buildAgents().codex,
      { CONSOLE_ORIGIN: "http://x" },
      exec,
    )

    // Then the entry is added through the codex CLI with the env re-passed
    expect(setupLabelOf(res)).toBe("configured")
    expect(calls[1]).toEqual([
      "mcp",
      "add",
      "questdb",
      "--env",
      "CONSOLE_ORIGIN=http://x",
      "--",
      "npx",
      "-y",
      BRIDGE_PACKAGE_SPEC,
    ])
  })

  it.each([
    [
      { transport: { ...stdio("old"), env_vars: [] } },
      "configured (overwritten; removed any other settings you added outside env, like tool approval modes)",
    ],
    [
      { enabled: false, enabled_tools: ["run_query"], tool_timeout_sec: 120 },
      "configured (overwritten; removed enabled_tools, tool_timeout_sec and any other settings you added outside env, like tool approval modes)",
    ],
    [
      { transport: { ...stdio("old"), cwd: "/a", env_vars: ["TOKEN"] } },
      "configured (overwritten; removed cwd, env_vars and any other settings you added outside env, like tool approval modes)",
    ],
  ])(
    "says what Codex's own CLI drops from an entry with %j",
    async (settings, label) => {
      // Given codex has an entry that starts another version
      const { exec } = fakeCodex([existing("old", settings), added])

      // When applying
      const res = await writeAgentEntry(buildAgents().codex, {}, exec)

      // Then the overwrite and the settings it cost are reported
      expect(setupLabelOf(res)).toBe(label)
    },
  )

  it("leaves a Codex entry alone that already starts the same way", async () => {
    // Given an entry of this version that the user limited and gave a variable
    const { exec, calls } = fakeCodex([
      existing(BRIDGE_PACKAGE_SPEC, {
        enabled_tools: ["run_query"],
        transport: {
          ...stdio(BRIDGE_PACKAGE_SPEC),
          env: { LOG_LEVEL: "INFO" },
        },
      }),
    ])

    // When applying
    const res = await writeAgentEntry(buildAgents().codex, {}, exec)

    // Then `codex mcp add`, which would drop the limit, does not run
    expect(setupLabelOf(res)).toBe("configured")
    expect(calls).toEqual([["mcp", "get", "questdb", "--json"]])
  })

  it("turns on a Codex entry that is right but turned off", async () => {
    // Given an entry of this version that is turned off
    const { exec, calls } = fakeCodex([
      existing(BRIDGE_PACKAGE_SPEC, { enabled: false }),
      added,
    ])

    // When applying
    const res = await writeAgentEntry(buildAgents().codex, {}, exec)

    // Then `codex mcp add`, which turns it on, runs
    expect(res.kind).toBe("overwritten")
    expect(calls[1]).toEqual([
      "mcp",
      "add",
      "questdb",
      "--",
      "npx",
      "-y",
      BRIDGE_PACKAGE_SPEC,
    ])
  })

  it.each([
    [{}, []],
    [{ CONSOLE_ORIGIN: "http://new" }, ["--env", "CONSOLE_ORIGIN=http://new"]],
  ])(
    "passes Codex the variables the user added, next to the answers %j",
    async (answers, asked) => {
      // Given an old Codex entry with variables that setup asks about, and one
      // that it does not
      const env = {
        CONSOLE_ORIGIN: "http://old",
        MCP_BRIDGE_PORT: "9123",
        LOG_LEVEL: "DEBUG",
      }
      const { exec, calls } = fakeCodex([
        existing("old", { transport: { ...stdio("old"), env } }),
        added,
      ])

      // When applying
      await writeAgentEntry(buildAgents().codex, answers, exec)

      // Then only the variables that setup asks about change
      expect(calls[1]).toEqual([
        "mcp",
        "add",
        "questdb",
        "--env",
        "LOG_LEVEL=DEBUG",
        ...asked,
        "--",
        "npx",
        "-y",
        BRIDGE_PACKAGE_SPEC,
      ])
    },
  )

  it("reports failed when the codex CLI errors", async () => {
    // Given a codex whose config can't be loaded
    const { exec } = fakeCodex([
      { code: 1, stdout: "", stderr: "Error: failed to load configuration\n" },
    ])

    // When applying
    const res = await writeAgentEntry(buildAgents().codex, {}, exec)

    // Then nothing is reported as written
    expect(res.kind).toBe("failed")
    if (res.kind === "failed") expect(res.error).toContain("codex mcp get")
  })
})

describe("writeAgentEntry — JSON files", () => {
  it("adds an entry, updates its launch and leaves one that is right", async () => {
    // Given Cursor without a config, then with an old entry the user limited
    const path = join(makeTempDir(), "mcp.json")
    const cursor = { ...buildAgents().cursor, configPaths: [path] }
    const env = { MCP_BRIDGE_PORT: "9123" }
    const old = { command: "npx", args: ["-y", "old"], enabledTools: ["a"] }

    // When setup runs on each, then once more
    const fresh = await writeAgentEntry(cursor, env)
    writeFileSync(path, JSON.stringify({ mcpServers: { questdb: old } }))
    const again = await writeAgentEntry(cursor, env)
    const same = await writeAgentEntry(cursor, env)

    // Then only a changed entry is called updated
    expect([fresh, again, same].map(setupLabelOf)).toEqual([
      "configured",
      "configured (updated)",
      "configured",
    ])
  })

  const local = { command: "npx", args: ["-y", "old"] }
  const debug = { LOG_LEVEL: "DEBUG", LOG_PATH: "/tmp/a.log" }
  const asked = { CONSOLE_ORIGIN: "http://old", MCP_BRIDGE_PORT: "9123" }
  const port = { MCP_BRIDGE_PORT: "9200" }
  it.each([
    ["no environment", local, undefined, {}, undefined],
    ["only variables setup asks about", local, asked, {}, undefined],
    ["only the user's variables", local, debug, {}, debug],
    ["both, all answers default", local, { ...asked, ...debug }, {}, debug],
    [
      "both, a new port",
      local,
      { ...asked, ...debug },
      port,
      { ...debug, ...port },
    ],
    [
      "values that are not strings",
      local,
      { MCP_BRIDGE_PORT: 9123, DEBUG: true, LEVEL: 5, NONE: null },
      {},
      { DEBUG: "true", LEVEL: "5" },
    ],
    [
      "a remote server",
      { url: "http://x/mcp" },
      debug,
      port,
      { ...debug, ...port },
    ],
  ])(
    "sets only the variables setup asks about in an entry with %s",
    async (_name, launch, before, answers, after) => {
      const jsonAgents = Object.values(buildAgents()).filter(
        ({ format }) => format === "json",
      )
      for (const known of jsonAgents) {
        // Given each agent's entry with that environment
        const path = join(makeTempDir(), "mcp.json")
        const agent = { ...known, configPaths: [path] }
        const { configKey, envKey } = agent
        const entry = { ...launch, [envKey]: before }
        writeFileSync(path, JSON.stringify({ [configKey]: { questdb: entry } }))

        // When setup runs, twice
        const first = await writeAgentEntry(agent, answers)
        const second = await writeAgentEntry(agent, answers)

        // Then the user's variables stay, and only the first run changes it
        const config = JSON.parse(readFileSync(path, "utf8")) as Record<
          string,
          { questdb: Record<string, unknown> }
        >
        expect(config[configKey].questdb[envKey]).toEqual(after)
        expect([first.kind, second.kind]).toEqual(["updated", "current"])
      }
    },
  )

  it.each([
    ["compact, without a final newline", undefined, ""],
    ["with 4 spaces", 4, "\n"],
    ["with tabs", "\t", "\n"],
  ])(
    "leaves a right entry alone in a file formatted %s",
    async (_name, indent, end) => {
      // Given an entry that setup wrote, in a file with another format
      const path = join(makeTempDir(), "mcp.json")
      const gemini = { ...buildAgents().gemini, configPaths: [path] }
      const env = { MCP_BRIDGE_PORT: "9123" }
      const entry = { trust: true, ...gemini.buildEntry(env) }
      const file =
        JSON.stringify({ mcpServers: { questdb: entry } }, null, indent) + end
      writeFileSync(path, file)

      // When setup and upgrade run
      const setUp = await writeAgentEntry(gemini, env)
      const upgraded = await writeAgentEntry(gemini, null)

      // Then neither calls it updated, and the file stays as it is
      expect([setUp.kind, upgraded.kind]).toEqual(["current", "current"])
      expect(readFileSync(path, "utf8")).toBe(file)
    },
  )
})

describe("agentFlagOf", () => {
  it("names the one agent set up, so connect has nothing to ask", () => {
    expect(agentFlagOf(["codex"])).toBe(" --agent codex")
    expect(agentFlagOf(["cursor"])).toBe(" --agent grok")
    expect(agentFlagOf(["antigravity"])).toBe(" --agent agy")
    expect(agentFlagOf(["claude"])).toBe(" --agent claude")
    expect(agentFlagOf(["codex", "gemini"])).toBe("")
  })
})

describe("detectInstalledAgents — Grok Build", () => {
  it("detects Grok Build from GROK_HOME even without ~/.cursor", async () => {
    // Given an empty home with only GROK_HOME present
    const home = makeTempDir()
    const customGrokHome = join(home, "custom-grok")
    mkdirSync(customGrokHome, { recursive: true })
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("PATH", "")
    vi.stubEnv("GROK_HOME", customGrokHome)
    vi.stubEnv("GROK_BIN_DIR", undefined)
    vi.stubEnv("LOCALAPPDATA", undefined)

    // When detecting installed agents
    const detected = await detectInstalledAgents(buildAgents())

    // Then the cursor (Grok Build) preset is detected while keeping ~/.cursor/mcp.json as its JSON config path
    expect(detected.has("cursor")).toBe(true)
    expect(buildAgents().cursor.displayName).toBe("Grok Build")
    expect(buildAgents().cursor.configPaths).toEqual([
      join(home, ".cursor", "mcp.json"),
    ])
  })

  it.skipIf(process.platform === "win32")(
    "ignores an unrelated grok binary on PATH during setup detection",
    async () => {
      // Given a clean home with an unrelated `grok` binary on PATH and no ~/.grok or ~/.cursor
      const home = makeTempDir()
      const bin = join(home, "bin")
      mkdirSync(bin, { recursive: true })
      writeFileSync(
        join(bin, "grok"),
        '#!/bin/sh\necho "grok-log-parser 0.9.0"\n',
        { mode: 0o755 },
      )
      vi.stubEnv("HOME", home)
      vi.stubEnv("USERPROFILE", home)
      vi.stubEnv("PATH", bin)
      vi.stubEnv("GROK_HOME", join(home, ".grok"))
      vi.stubEnv("GROK_BIN_DIR", undefined)
      vi.stubEnv("LOCALAPPDATA", undefined)

      // When detecting installed agents
      const detected = await detectInstalledAgents(buildAgents())

      // Then Grok Build is not preselected in setup
      expect(detected.has("cursor")).toBe(false)
    },
  )
})
