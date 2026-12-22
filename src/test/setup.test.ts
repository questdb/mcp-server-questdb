import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseCli } from "../cli.js"
import { buildAgents, BRIDGE_PACKAGE_SPEC } from "../setup/agents.js"
import { applyAgentConfig, resolveConfigPath } from "../setup/applyConfig.js"
import type { ExecFn, ExecResult } from "../setup/codexCli.js"
import {
  buildBridgeEnv,
  validateConsoleOrigin,
  validatePort,
} from "../setup/env.js"
import { getJsonServerEntry, upsertJsonServer } from "../setup/configWriter.js"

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
    for (const id of ["claude", "cursor", "gemini"] as const) {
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
    for (const id of ["claude", "cursor", "gemini", "opencode"] as const) {
      expect(agents[id].format).toBe("json")
    }
  })
})

describe("resolveConfigPath", () => {
  it("targets the first candidate that already exists", async () => {
    // Given two candidates where only the second exists on disk
    const dir = mkdtempSync(join(tmpdir(), "qdb-setup-"))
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
    const dir = mkdtempSync(join(tmpdir(), "qdb-setup-"))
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
    for (const id of ["claude", "codex", "cursor", "opencode", "gemini"] as const) {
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

  it.each([
    [true, "1"],
    [false, "0"],
  ] as const)("writes an explicit skill check choice of %s", (skillCheck, flag) => {
    expect(buildBridgeEnv({ ...defaults, skillCheck })).toEqual({
      QUESTDB_SKILL_CHECK: flag,
    })
  })

  it("preserves an explicitly chosen localhost URL", () => {
    const answers = { ...defaults, consoleOrigin: "http://127.0.0.1:9000/" }
    expect(buildBridgeEnv(answers)).toEqual({ CONSOLE_ORIGIN: "http://127.0.0.1:9000" })
  })

  it("emits each changed var, normalizing the origin and port", () => {
    // Given overridden answers
    const answers = { consoleOrigin: "https://q.example.com:9000", port: "9123" }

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
    const { content, alreadyExists } = upsertJsonServer("", "mcpServers", "questdb", {
      command: "npx",
    })

    // Then a fresh section is written
    expect(alreadyExists).toBe(false)
    expect(JSON.parse(content)).toEqual({ mcpServers: { questdb: { command: "npx" } } })
  })

  it("preserves sibling servers and other top-level keys", () => {
    // Given a config with another server and an unrelated key
    const existing = '{ "$schema": "x", "mcpServers": { "other": { "command": "other" } } }'

    // When upserting our server
    const { content, alreadyExists } = upsertJsonServer(existing, "mcpServers", "questdb", {
      command: "npx",
    })

    // Then the sibling and the key survive alongside ours
    expect(alreadyExists).toBe(false)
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
    const { content } = upsertJsonServer(existing, "mcpServers", "questdb", {
      command: "npx",
    })

    // Then the comment survives and our server is added alongside the sibling
    expect(content).toContain("// keep my server")
    expect(content).toContain('"questdb"')
    expect(content).toContain('"other"')
  })

  it("is idempotent and reports alreadyExists on a re-upsert", () => {
    // Given a config that already has our server
    const entry = { command: "npx", args: ["-y", "@questdb/mcp-bridge"] }
    const first = upsertJsonServer("", "mcpServers", "questdb", entry)

    // When upserting the same entry again
    const second = upsertJsonServer(first.content, "mcpServers", "questdb", entry)

    // Then it reports a reconfigure and the config is unchanged
    expect(second.alreadyExists).toBe(true)
    expect(JSON.parse(second.content)).toEqual(JSON.parse(first.content))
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
    const jsonc = '{\n  // c\n  "mcpServers": {\n    "other": { "command": "x" },\n  }\n}'

    // When upserting our server
    // Then it does not abort, and adds our server
    let content = ""
    expect(() => {
      content = upsertJsonServer(jsonc, "mcpServers", "questdb", { command: "npx" }).content
    }).not.toThrow()
    expect(content).toContain('"questdb"')
  })
})

describe("applyAgentConfig — skill check preference", () => {
  it("keeps preferences separate across agents", async ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "qdb-setup-"))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const agents = buildAgents()
    const env = { CONSOLE_ORIGIN: "https://q.example.com" }

    // Given an opted-out Cursor, an opted-in OpenCode and a fresh Gemini
    for (const [agent, flag] of [
      [agents.cursor, "off"],
      [agents.opencode, "1"],
      [agents.gemini, undefined],
    ] as const) {
      const path = join(dir, agent.id + ".json")
      agent.configPaths = [path]
      const preference = flag === undefined ? {} : { QUESTDB_SKILL_CHECK: flag }
      if (flag !== undefined) {
        const config = {
          [agent.configKey]: { questdb: { [agent.envKey]: preference } },
        }
        writeFileSync(path, JSON.stringify(config))
      }

      // When accepting the default for the check and changing only the URL
      const result = await applyAgentConfig(agent, env)

      // Then each agent keeps its own choice, including no override for Gemini
      expect(result.status).not.toBe("failed")
      const raw = readFileSync(path, "utf8")
      const entry = getJsonServerEntry(raw, agent.configKey, "questdb")
      expect(entry?.[agent.envKey]).toEqual({
        CONSOLE_ORIGIN: "https://q.example.com",
        ...preference,
      })
    }
  })
})

describe("applyAgentConfig — unreadable config", () => {
  // Windows and root ignore the mode, so the file would stay readable.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails and leaves a writable but unreadable config untouched",
    async ({ onTestFinished }) => {
      // Given a config with another server that we may write but not read
      const dir = mkdtempSync(join(tmpdir(), "qdb-setup-"))
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
      const path = join(dir, "mcp.json")
      const original = JSON.stringify({ mcpServers: { other: { command: "x" } } })
      writeFileSync(path, original)
      chmodSync(path, 0o200)
      const agent = buildAgents().cursor
      agent.configPaths = [path]

      // When setup is applied
      const result = await applyAgentConfig(agent, {})

      // Then it reports the failure instead of replacing the user's servers
      chmodSync(path, 0o600)
      expect(result.status).toBe("failed")
      expect(readFileSync(path, "utf8")).toBe(original)
    },
  )
})

describe("applyAgentConfig — codex CLI delegation", () => {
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
  const existing: ExecResult = {
    code: 0,
    stdout: JSON.stringify({
      name: "questdb",
      transport: { type: "stdio", command: "npx", args: ["-y", "old"] },
    }),
    stderr: "",
  }

  it("PUTs via `codex mcp add` and reports configured on a fresh setup", async () => {
    // Given codex has no questdb server yet
    const { exec, calls } = fakeCodex([absent, added])

    // When applying with an env override
    const res = await applyAgentConfig(
      buildAgents().codex,
      { CONSOLE_ORIGIN: "http://x" },
      exec,
    )

    // Then the entry is added through the codex CLI with the env re-passed
    expect(res.status).toBe("configured")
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
    [undefined, "0"],
    [true, "1"],
  ] as const)("applies skill check choice %s to Codex", async (skillCheck, expected) => {
    // Given a Codex server with the check disabled
    const { exec, calls } = fakeCodex([
      {
        ...existing,
        stdout: JSON.stringify({
          transport: { type: "stdio", env: { QUESTDB_SKILL_CHECK: "0" } },
        }),
      },
      added,
    ])

    // When keeping the existing setting or explicitly enabling the check
    const env = buildBridgeEnv({ consoleOrigin: "", port: "auto", skillCheck })
    await applyAgentConfig(buildAgents().codex, env, exec)

    // Then the CLI receives the chosen value
    expect(calls[1]).toContain(`QUESTDB_SKILL_CHECK=${expected}`)
  })

  it("reports reconfigured when a questdb entry already existed", async () => {
    // Given codex already has a questdb server
    const { exec } = fakeCodex([existing, added])

    // When applying
    const res = await applyAgentConfig(buildAgents().codex, {}, exec)

    // Then the overwrite is reported as a reconfigure
    expect(res.status).toBe("reconfigured")
  })

  it("reports failed when the codex CLI errors", async () => {
    // Given a codex whose config can't be loaded
    const { exec } = fakeCodex([
      { code: 1, stdout: "", stderr: "Error: failed to load configuration\n" },
    ])

    // When applying
    const res = await applyAgentConfig(buildAgents().codex, {}, exec)

    // Then nothing is reported as written
    expect(res.status).toBe("failed")
    expect(res.error).toContain("codex mcp get")
  })
})
