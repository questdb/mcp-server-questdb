import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  agentFlag,
  ALL_AGENT_IDS,
  resolveAgentIdFromFlag,
  resolveAgentLaunch,
} from "../agent/agentPresets.js"
import { agentLabelOf } from "../agent/connect.js"
import {
  connectUsage,
  parseConnectOptions,
  tildePath,
  type ConnectOptions,
} from "../agent/connectOptions.js"

// The options of a `connect` command line that parsed.
const connectOptionsOf = (
  args: string[],
  env: NodeJS.ProcessEnv = {},
  cwd = "/",
): ConnectOptions => {
  const parsed = parseConnectOptions(args, env, cwd)
  if (parsed.kind !== "options") throw new Error(JSON.stringify(parsed))
  return parsed.options
}

describe("parseConnectOptions", () => {
  beforeEach(() => {
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("leaves the agent to ask for, in the MCP server's own workspace, for the local console by default", () => {
    // When
    const options = connectOptionsOf([], {}, "/home/me/project")

    // Then
    expect(options.agent).toBeNull()
    expect(options.workspace).toMatch(
      /[/\\]\.questdb[/\\]mcp-server[/\\]workspace$/,
    )
    expect(options.isDefaultWorkspace).toBe(true)
    expect(options.consoleUrl).toBe("http://localhost:9000")
    expect(options.isDefaultConsoleUrl).toBe(true)
    expect(options.openBrowser).toBe(true)
  })

  it("takes the console URL as its argument, with the path it is served under, before CONSOLE_ORIGIN", () => {
    // When
    const fromArgument = connectOptionsOf(
      ["https://questdb.acme.io/console/?tab=1"],
      { CONSOLE_ORIGIN: "http://localhost:9000" },
    )
    const fromEnv = connectOptionsOf([], {
      CONSOLE_ORIGIN: "http://localhost:9000/",
    })
    const ipv6 = connectOptionsOf(["http://[::1]:9000"])

    // Then
    expect(fromArgument.consoleUrl).toBe("https://questdb.acme.io/console")
    expect(fromArgument.isDefaultConsoleUrl).toBe(false)
    expect(fromEnv.consoleUrl).toBe("http://localhost:9000")
    expect(fromEnv.isDefaultConsoleUrl).toBe(false)
    expect(ipv6.consoleUrl).toBe("http://[::1]:9000")
  })

  it("rejects a console URL that is not a web address, and a second one", () => {
    // When
    const notUrl = parseConnectOptions(["questdb.acme.io"], {}, "/")
    const notWeb = parseConnectOptions(["ftp://questdb.acme.io"], {}, "/")
    const badEnv = parseConnectOptions([], { CONSOLE_ORIGIN: "nope" }, "/")
    const two = parseConnectOptions(
      ["https://a.example", "https://b.example"],
      {},
      "/",
    )

    // Then
    expect(notUrl).toEqual({
      kind: "error",
      error:
        "The console URL 'questdb.acme.io' is not a URL. Use the Web Console's address, like https://questdb.example.com.",
    })
    expect(notWeb).toEqual({
      kind: "error",
      error:
        "The console URL 'ftp://questdb.acme.io' must start with http:// or https://.",
    })
    expect(badEnv.kind === "error" && badEnv.error).toContain(
      "CONSOLE_ORIGIN 'nope' is not a URL",
    )
    expect(two).toEqual({
      kind: "error",
      error:
        "connect takes one Web Console URL, but got 2: https://a.example https://b.example",
    })
  })

  it.each([
    [
      "username and password in argument",
      ["https://user:pass@localhost:9000"],
      {},
      "The console URL must not include credentials.",
      ["user", "pass"],
    ],
    [
      "username and password in CONSOLE_ORIGIN",
      [],
      { CONSOLE_ORIGIN: "https://user:pass@localhost:9000" },
      "CONSOLE_ORIGIN must not include credentials.",
      ["user", "pass"],
    ],
    [
      "schemeless username only in argument",
      ["user@localhost:9000"],
      {},
      "The console URL must not include credentials.",
      ["user"],
    ],
    [
      "invalid port with credentials in argument",
      ["https://user:pass@localhost:badport"],
      {},
      "The console URL must not include credentials.",
      ["user", "pass"],
    ],
    [
      "unencoded slash in password in CONSOLE_ORIGIN",
      [],
      { CONSOLE_ORIGIN: "https://user:sec/ret@localhost:9000" },
      "CONSOLE_ORIGIN is not a URL. Use the Web Console's address, like https://questdb.example.com.",
      ["user", "sec", "ret"],
    ],
    [
      "schemeless password with unencoded slash in CONSOLE_ORIGIN",
      [],
      { CONSOLE_ORIGIN: "user:sec/ret@localhost:9000" },
      "CONSOLE_ORIGIN must start with http:// or https://.",
      ["user", "sec", "ret"],
    ],
  ])(
    "rejects a console URL with %s without echoing credentials",
    (_label, args, env: NodeJS.ProcessEnv, expectedError, redactedTokens) => {
      // Given
      const rawInput = args[0] ?? env.CONSOLE_ORIGIN ?? ""

      // When
      const parsed = parseConnectOptions(args, env, "/")

      // Then
      expect(parsed).toEqual({
        kind: "error",
        error: expectedError,
      })
      if (parsed.kind === "error") {
        for (const token of redactedTokens) {
          expect(rawInput).toContain(token)
          expect(parsed.error).not.toContain(token)
        }
      }
    },
  )

  it.each([
    [
      "credentialed URL followed by an extra positional argument",
      ["https://user:pass@localhost:9000", "claude"],
      ["user", "pass"],
    ],
    [
      "credentialed URL split across whitespace inside the password",
      ["https://user:part1", "part2@localhost:9000"],
      ["user", "part1", "part2"],
    ],
  ])(
    "redacts extra-positional errors for %s",
    (_label, args, redactedTokens) => {
      // Given
      const rawJoined = args.join(" ")

      // When
      const parsed = parseConnectOptions(args, {}, "/")

      // Then
      expect(parsed).toEqual({
        kind: "error",
        error: `connect takes one Web Console URL, but got ${args.length}: [redacted arguments]`,
      })
      if (parsed.kind === "error") {
        for (const token of redactedTokens) {
          expect(rawJoined).toContain(token)
          expect(parsed.error).not.toContain(token)
        }
      }
    },
  )

  it("runs a custom command under the name it is given, in the workspace it is given", () => {
    // When
    const options = connectOptionsOf(
      [
        "--agent-command",
        "node agent.mjs --flag",
        "--agent-name",
        "My agent",
        "--workspace",
        "work",
      ],
      {},
      "/home/me",
    )

    // Then
    expect(options.agent).toEqual({
      kind: "custom",
      launch: {
        id: expect.stringMatching(/^custom-[0-9a-f]{16}$/) as string,
        label: "My agent",
        command: "node",
        args: ["agent.mjs", "--flag"],
        env: {},
      },
    })
    expect(options.workspace).toBe("/home/me/work")
  })

  it("gives each custom command its own stable id, and each preset its own id", () => {
    // Given
    const customIdOf = (command: string, name = "Agent") => {
      const { agent } = connectOptionsOf([
        "--agent-command",
        command,
        "--agent-name",
        name,
      ])
      if (agent?.kind !== "custom") throw new Error("Expected a custom agent")
      return agent.launch.id
    }

    // When the same agent runs with another model, or another agent runs
    const modelX = customIdOf("node agent.mjs --model x")
    const ids = [
      modelX,
      customIdOf("node agent.mjs --model y"),
      customIdOf("node other.mjs --model x"),
    ]

    // Then each command keeps one id across runs and names, and no command
    // shares an id with another one or with a preset
    expect(customIdOf("node  agent.mjs  --model x", "Renamed")).toBe(modelX)
    expect(new Set([...ids, ...ALL_AGENT_IDS]).size).toBe(
      ids.length + ALL_AGENT_IDS.length,
    )
    for (const id of ALL_AGENT_IDS)
      expect(connectOptionsOf(["--agent", agentFlag(id)]).agent).toEqual({
        kind: "preset",
        id,
      })
  })

  it("keeps spaced custom executable paths and quoted arguments intact", async () => {
    // Given an executable under the workspace, also available by name on PATH
    const workspace = mkdtempSync(join(tmpdir(), "agent-workspace-"))
    const bin = join(workspace, "Agent Tools")
    const name = process.platform === "win32" ? "demo-acp.exe" : "demo-acp"
    const command = join(bin, name)
    try {
      mkdirSync(bin)
      writeFileSync(command, "", { mode: 0o755 })
      vi.stubEnv("PATH", bin)
      vi.stubEnv("HOME", workspace)
      vi.stubEnv("USERPROFILE", workspace)

      // When the shell has removed the outer quotes around --agent-command
      for (const [value, args] of [
        [command, []],
        [join("Agent Tools", name), []],
        [`~/Agent Tools/${name}`, []],
        [`"${command}" --profile 'Main agent'`, ["--profile", "Main agent"]],
        [`'${command}' --name="Other agent" ""`, ["--name=Other agent", ""]],
        [`${name} --flag`, ["--flag"]],
      ] as const) {
        const options = connectOptionsOf([
          "--workspace",
          workspace,
          "--agent-command",
          value,
        ])
        if (options.agent?.kind !== "custom")
          throw new Error("Expected a custom agent")
        const launch = await resolveAgentLaunch(options.agent, {
          workspace: options.workspace,
          log: vi.fn(),
          notify: vi.fn(),
        })

        // Then a whole path, a quoted path with arguments, and PATH agree
        expect(launch).toMatchObject({ command, args })
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    ["./my-agent --acp", `'./my-agent' at ${resolve("/work/my-agent")}.`],
    [
      "tools/my-agent",
      `'tools/my-agent' at ${resolve("/work/tools/my-agent")}.`,
    ],
    ["~/my-agent", `'~/my-agent' at ${join(homedir(), "my-agent")}.`],
    [resolve("/none/my-agent"), `'${resolve("/none/my-agent")}'.`],
    ["no-such-agent", "'no-such-agent'."],
  ])("says where it looked for a missing %s", async (value, where) => {
    // Given a custom command that is not there
    const { agent, workspace } = connectOptionsOf([
      "--workspace=/work",
      "--agent-command",
      value,
    ])

    // When connect looks for it
    const launch = resolveAgentLaunch(agent!, {
      workspace,
      log: vi.fn(),
      notify: vi.fn(),
    })

    // Then a path that starts at the workspace or the home folder is given
    // in full
    await expect(launch).rejects.toThrow(
      `Could not find the custom agent command ${where} `,
    )
  })

  it.each([
    ["~", homedir()],
    ["~/proj", join(homedir(), "proj")],
    ["~other/proj", resolve("/work", "~other/proj")],
    ["a/~/proj", resolve("/work", "a/~/proj")],
  ])("runs the agent of --workspace=%s in %s", (value, expected) => {
    // When the shell leaves the ~ in an option written with `=`
    const options = connectOptionsOf([`--workspace=${value}`], {}, "/work")

    // Then only a leading ~ stands for the home folder
    expect(options.workspace).toBe(expected)
    expect(options.isDefaultWorkspace).toBe(false)
  })

  it("asks for help with --help or -h, and rejects the options it does not know", () => {
    // When
    const help = parseConnectOptions(["https://a.example", "--help"], {}, "/")
    const short = parseConnectOptions(["-h"], {}, "/")
    const cwd = parseConnectOptions(["--cwd", "work"], {}, "/")

    // Then
    expect(help).toEqual({ kind: "help" })
    expect(short).toEqual({ kind: "help" })
    expect(cwd.kind === "error" && cwd.error).toContain("--cwd")
  })

  it("resolves every preset id and CLI flag alias from a single table and rejects prototype keys", () => {
    for (const id of ALL_AGENT_IDS) {
      expect(resolveAgentIdFromFlag(id)).toBe(id)
      expect(resolveAgentIdFromFlag(agentFlag(id))).toBe(id)
    }
    expect(resolveAgentIdFromFlag("grok")).toBe("cursor")
    expect(resolveAgentIdFromFlag("grok-build")).toBe("cursor")
    expect(resolveAgentIdFromFlag("cursor")).toBe("cursor")
    expect(resolveAgentIdFromFlag("cursor-agent")).toBeUndefined()
    expect(resolveAgentIdFromFlag("agent")).toBeUndefined()
    expect(resolveAgentIdFromFlag("gork")).toBeUndefined()
    expect(resolveAgentIdFromFlag("toString")).toBeUndefined()
    expect(resolveAgentIdFromFlag("constructor")).toBeUndefined()
    expect(resolveAgentIdFromFlag("__proto__")).toBeUndefined()
  })

  it("marks --agent cursor as preferLegacy while --agent grok and --agent grok-build prefer native Grok Build", () => {
    // When parsing each Grok Build / Cursor flag alias
    const grok = connectOptionsOf(["--agent", "grok"]).agent
    const grokBuild = connectOptionsOf(["--agent", "grok-build"]).agent
    const cursor = connectOptionsOf(["--agent", "cursor"]).agent

    // Then only explicit --agent cursor sets preferLegacy
    expect(grok).toEqual({ kind: "preset", id: "cursor" })
    expect(grokBuild).toEqual({ kind: "preset", id: "cursor" })
    expect(cursor).toEqual({
      kind: "preset",
      id: "cursor",
      preferLegacy: true,
    })
  })

  it("rejects an unknown agent with the list of known ones", () => {
    // When
    const parsed = parseConnectOptions(["--agent", "kiro"], {}, "/")

    // Then
    expect(parsed).toEqual({
      kind: "error",
      error:
        "unknown agent 'kiro'. Use one of: claude, codex, grok, agy, opencode, pi, copilot, gemini",
    })
  })

  it.each([
    ["empty --agent-command", ["--agent-command", ""], /--agent-command/],
    [
      "both --agent and --agent-command",
      ["--agent", "claude", "--agent-command", "my-agent"],
      /--agent.*--agent-command/,
    ],
    [
      "empty --workspace",
      ["--agent", "claude", "--workspace", ""],
      /--workspace/,
    ],
    [
      "empty --agent-name",
      ["--agent-command", "my-agent", "--agent-name", ""],
      /--agent-name/,
    ],
    [
      "empty --port",
      ["--agent-command", "my-agent", "--port", ""],
      /--port must be an integer/,
    ],
  ])("rejects %s", (_label, args, pattern) => {
    // Given malformed or conflicting agent flags
    // When
    const parsed = parseConnectOptions(args, {}, "/")

    // Then
    expect(parsed.kind).toBe("error")
    if (parsed.kind === "error") expect(parsed.error).toMatch(pattern)
  })

  it.each([
    ["alone", []],
    ["with --agent", ["--agent", "claude"]],
  ])("rejects --agent-name %s, without --agent-command", (_label, args) => {
    // When
    const parsed = parseConnectOptions(
      [...args, "--agent-name", "My agent"],
      {},
      "/",
    )

    // Then
    expect(parsed).toEqual({
      kind: "error",
      error: "--agent-name can only be used with --agent-command",
    })
  })

  it("trims --agent-name and falls back to the default label when normalizing a blank label", () => {
    // When
    const options = connectOptionsOf([
      "--agent-command",
      "node agent.mjs",
      "--agent-name",
      "  My agent  ",
    ])

    // Then
    expect(options.agent?.kind).toBe("custom")
    if (options.agent?.kind === "custom") {
      expect(options.agent.launch.label).toBe("My agent")
    }
    expect(agentLabelOf("  My agent  ")).toBe("My agent")
    expect(agentLabelOf("")).toBe("Custom agent")
    expect(agentLabelOf("   ")).toBe("Custom agent")
  })

  it("remembers whether --port or MCP_BRIDGE_PORT fixed the port, --port first", () => {
    // When
    const byOption = connectOptionsOf(["--port", "9123"], {
      MCP_BRIDGE_PORT: "9456",
    })
    const byEnv = connectOptionsOf([], { MCP_BRIDGE_PORT: "9456" })
    const free = connectOptionsOf([])

    // Then
    expect(byOption.pinnedPort).toEqual({
      port: 9123,
      by: { name: "--port", unpin: "leave out --port" },
    })
    expect(byEnv.pinnedPort).toEqual({
      port: 9456,
      by: { name: "MCP_BRIDGE_PORT", unpin: "unset MCP_BRIDGE_PORT" },
    })
    expect(free.pinnedPort).toBeNull()
  })
})

describe("connectUsage", () => {
  beforeEach(() => {
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("lists every argument of connect, with its default", () => {
    // When
    const usage = connectUsage("npx @questdb/mcp-server-questdb")

    // Then
    for (const text of [
      "npx @questdb/mcp-server-questdb connect [console-url] [options]",
      "Default console-url: $CONSOLE_ORIGIN, or http://localhost:9000",
      "--agent <name>",
      "claude, codex, grok, agy, opencode, pi, copilot, gemini.",
      "Asks when left out.",
      "--workspace <dir>",
      "--agent-command",
      "A relative path starts at the workspace.",
      "--agent-name <name>",
      "--port <n>",
      "--no-open",
      "-h, --help",
    ]) {
      expect(usage.replace(/\s+/g, " ")).toContain(text)
    }
    expect(usage).not.toMatch(/bridge|--cwd|--console-origin|\bserve\b/)
    for (const line of usage.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(80)
    }
  })

  it.each([
    ["C:\\Users\\Alex\\.questdb", "C:\\Users\\Alex", "~\\.questdb"],
    ["C:\\Users\\Alex\\.questdb", "C:\\Users\\Alex\\", "~\\.questdb"],
    ["C:\\Users\\Alex", "C:\\Users\\Alex", "~"],
    [
      "C:\\Users\\Alexander\\.questdb",
      "C:\\Users\\Alex",
      "C:\\Users\\Alexander\\.questdb",
    ],
    ["/Users/alex/.questdb", "/Users/alex", "~/.questdb"],
    ["/Users/alex/.questdb", "/Users/alex/", "~/.questdb"],
    ["/Users/alex", "/Users/alex", "~"],
    ["/Users/alexander/.questdb", "/Users/alex", "/Users/alexander/.questdb"],
  ])("writes %s in the home folder %s as %s", (path, home, expected) => {
    const separator = path.includes("\\") ? "\\" : "/"
    expect(tildePath(path, home, separator)).toBe(expected)
  })
})
