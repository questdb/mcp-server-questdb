import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as acp from "@agentclientprotocol/sdk"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  configChanges,
  SESSION_MODEL_ID,
  toAgentConfig,
} from "../agent/agentConfig.js"
import {
  elicitationContentOf,
  questionFieldsOf,
  skippedContentOf,
  SKIPPED_ANSWER,
} from "../agent/agentQuestions.js"
import { questionAnswerError } from "../agentProtocol.js"
import { describeAgentError, needsFreshProcess } from "../agent/agentErrors.js"
import {
  agentInstallOf,
  ensureAgentInstalled,
} from "../agent/agentInstaller.js"
import {
  agentFlag,
  AgentNotRunnable,
  ALL_AGENT_IDS,
  resolveAgentIdFromFlag,
  resolveAgentLaunch,
  type AgentLaunch,
} from "../agent/agentPresets.js"
import { autoApprovalOf, isQuestdbToolCall } from "../agent/agentPermissions.js"
import {
  AcpAgentProcess,
  needsWindowsShell,
  spawnArgsOf,
  spawnCommandOf,
  windowsTaskkillPath,
} from "../agent/acpAgentProcess.js"
import { agentLabelOf, mcpAuthorizationFor } from "../agent/connect.js"
import { parseInboundAgentMessage } from "../agent/inboundMessages.js"
import {
  connectUsage,
  parseConnectOptions,
  tildePath,
  type ConnectOptions,
} from "../agent/connectOptions.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { toolDeadlineMs } from "../toolDeadlines.js"

vi.mock("../agent/agentInstaller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/agentInstaller.js")>()),
  ensureAgentInstalled: vi.fn(),
}))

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
    expect(resolveAgentIdFromFlag("cursor-agent")).toBeUndefined()
    expect(resolveAgentIdFromFlag("toString")).toBeUndefined()
    expect(resolveAgentIdFromFlag("constructor")).toBeUndefined()
    expect(resolveAgentIdFromFlag("__proto__")).toBeUndefined()
  })

  it("rejects an unknown agent with the list of known ones", () => {
    // When
    const parsed = parseConnectOptions(["--agent", "kiro"], {}, "/")

    // Then
    expect(parsed).toEqual({
      kind: "error",
      error:
        "unknown agent 'kiro'. Use one of: claude, codex, cursor, agy, opencode, pi, copilot, gemini",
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
      "claude, codex, cursor, agy, opencode, pi, copilot, gemini.",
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

describe("toolDeadlineMs", () => {
  it.each([
    ["add_cell", 300_000],
    ["run_cell", 300_000],
    ["run_query", 300_000],
    ["apply_notebook_state", 300_000],
    ["get_notebook_state", 15_000],
  ])(
    "gives %s %i ms: long only for tools that wait for the user's queries",
    (tool, deadline) => {
      expect(toolDeadlineMs(tool)).toBe(deadline)
    },
  )
})

describe("parseInboundAgentMessage", () => {
  it("takes a few images in a prompt, and rejects others", () => {
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
    const promptWith = (...blocks: unknown[]) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: [{ type: "text", text: "hi" }, ...blocks],
      })
    expect(promptWith(image)).not.toBeNull()
    expect(promptWith({ ...image, mimeType: "image/svg+xml" })).toBeNull()
    expect(promptWith({ ...image, data: "not base64!" })).toBeNull()
    expect(promptWith(image, image, image, image, image)).toBeNull()
  })

  it("takes text and images up to their limits, and nothing past them", () => {
    const promptWith = (...blocks: unknown[]) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: blocks,
      })
    const text = (length: number) => ({
      type: "text",
      text: "x".repeat(length),
    })
    const image = (length: number) => ({
      type: "image",
      mimeType: "image/png",
      data: "A".repeat(length),
    })
    expect(promptWith(text(600_000), text(400_000))).not.toBeNull()
    expect(promptWith(text(600_000), text(400_001))).toBeNull()
    expect(promptWith(text(1), image(7_000_000))).not.toBeNull()
    expect(promptWith(text(1), image(7_000_001))).toBeNull()
  })

  it("takes long answers to a question, up to a million characters in all", () => {
    const answerWith = (answers: Record<string, string | string[]>) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_answer",
        requestId: "r1",
        answers,
      })
    const fields = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`f${i}`, "a"]),
      )
    expect(answerWith({ note: "x".repeat(10_001) })).not.toBeNull()
    expect(answerWith({ note: "x".repeat(1_000_000) })).not.toBeNull()
    expect(
      answerWith({ a: "x".repeat(600_000), b: ["y".repeat(400_001)] }),
    ).toBeNull()
    expect(answerWith(fields(50))).not.toBeNull()
    expect(answerWith(fields(51))).toBeNull()
  })
})

describe("spawnCommandOf", () => {
  it("quotes a command run through the shell, so a path with a space stays whole", () => {
    const command =
      "C:\\Users\\John Doe\\AppData\\Local\\cursor-agent\\cursor-agent.cmd"
    expect(spawnCommandOf({ command, shell: true })).toBe(`"${command}"`)
    expect(spawnCommandOf({ command: `"${command}"`, shell: true })).toBe(
      `"${command}"`,
    )
    expect(spawnCommandOf({ command: "/usr/bin/node" })).toBe("/usr/bin/node")
  })

  it("escapes % and quotes shell arguments and matches Windows .cmd/.bat case-insensitively", () => {
    // Given a Windows batch launcher path and args with spaces, %, trailing backslash, and empty string
    const command = "C:\\Users\\My %TEMP%\\agent.cmd"
    const args = ["--dir", "C:\\Program Files\\My Workspace\\", "%APPDATA%", ""]

    // When preparing the command and arguments for shell vs direct spawn
    const quotedCommand = spawnCommandOf({ command, shell: true })
    const quotedArgs = spawnArgsOf({ args, shell: true })
    const rawArgs = spawnArgsOf({ args, shell: false })

    // Then shell launches quote and escape every piece, and .cmd/.bat match regardless of case
    expect(quotedCommand).toBe('"C:\\Users\\My %%TEMP%%\\agent.cmd"')
    expect(quotedArgs).toEqual([
      "--dir",
      '"C:\\Program Files\\My Workspace\\\\"',
      '"%%APPDATA%%"',
      '""',
    ])
    expect(rawArgs).toEqual(args)
    expect(needsWindowsShell("C:\\bin\\AGENT.CMD", "win32")).toBe(true)
    expect(needsWindowsShell("C:\\bin\\agent.bat", "win32")).toBe(true)
    expect(needsWindowsShell("C:\\bin\\agent.exe", "win32")).toBe(false)
    expect(needsWindowsShell("/usr/bin/agent.cmd", "linux")).toBe(false)
  })
})

describe("windowsTaskkillPath", () => {
  it.each([
    [
      "SystemRoot is on D:",
      { SystemRoot: "D:\\Windows" },
      "D:\\Windows\\System32\\taskkill.exe",
    ],
    ["SystemRoot is missing", {}, "C:\\Windows\\System32\\taskkill.exe"],
    [
      "SystemRoot is a bare relative name",
      { SystemRoot: "Windows" },
      "C:\\Windows\\System32\\taskkill.exe",
    ],
  ])(
    "gives an absolute path to taskkill.exe when %s",
    (_label, env: NodeJS.ProcessEnv, expected) => {
      expect(windowsTaskkillPath(env)).toBe(expected)
    },
  )
})

describe.skipIf(process.platform === "win32")("AcpAgentProcess.stop", () => {
  const folders: string[] = []
  const startedPids: number[] = []
  afterEach(() => {
    for (const pid of startedPids.splice(0)) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        /* already exited */
      }
    }
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  // An agent that runs `script` in Node.js. The script gets the path of a new
  // folder as `dir`, and `report(name)` writes its process ID there.
  const agentRunning = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "acp-stop-"))
    folders.push(dir)
    const preamble = `
      const fs = require("node:fs")
      const dir = process.argv[1]
      const report = (name) => {
        fs.writeFileSync(dir + "/tmp-" + name, String(process.pid))
        fs.renameSync(dir + "/tmp-" + name, dir + "/" + name)
      }
      setInterval(() => {}, 10_000)
    `
    const agent = new AcpAgentProcess({
      launch: {
        id: "custom-stop",
        label: "Agent",
        command: process.execPath,
        args: ["-e", preamble + script, dir, preamble],
        env: {},
      },
      cwd: dir,
      handlers: {
        onSessionUpdate: vi.fn(),
        requestPermission: vi.fn(),
        elicit: vi.fn(),
        onElicitationComplete: vi.fn(),
        onExit: vi.fn(),
      },
      log: vi.fn(),
      stopGraceMs: 150,
    })
    const reportedPid = async (name: string): Promise<number> => {
      const file = join(dir, name)
      await vi.waitFor(() => expect(existsSync(file)).toBe(true))
      const pid = Number(readFileSync(file, "utf8"))
      startedPids.push(pid)
      return pid
    }
    return { agent, dir, reportedPid }
  }

  it("closes stdin, awaits a SIGTERM-trapping POSIX child, and escalates to SIGKILL before stop() resolves", async () => {
    // Given an agent that ignores SIGTERM and stays alive on stdin EOF
    const { agent, dir, reportedPid } = agentRunning(`
      const note = (event) => fs.appendFileSync(dir + "/events", event + "\\n")
      process.on("SIGTERM", () => note("sigterm"))
      process.stdin.on("end", () => note("stdin-end"))
      process.stdin.resume()
      report("agent")
    `)
    const starting = agent.connection().catch(() => undefined)
    const pid = await reportedPid("agent")

    // When stop() is called (including concurrently)
    await Promise.all([agent.stop(), agent.stop()])
    await starting

    // Then stdin EOF and SIGTERM were delivered, and SIGKILL killed the child before stop() resolved
    expect(() => process.kill(pid, 0)).toThrow()
    const events = readFileSync(join(dir, "events"), "utf8")
    expect(events).toContain("stdin-end")
    expect(events).toContain("sigterm")
  })

  it("escalates to SIGKILL for a SIGTERM-trapping descendant after the group leader exits", async () => {
    // Given a leader that exits on SIGTERM while a descendant in its process group ignores SIGTERM
    const { agent, reportedPid } = agentRunning(`
      const trapping = process.argv[2] +
        'process.on("SIGTERM", () => {}); report("descendant")'
      require("node:child_process").spawn(
        process.execPath, ["-e", trapping, dir], { stdio: "ignore" })
      report("leader")
    `)
    const starting = agent.connection().catch(() => undefined)
    const leader = await reportedPid("leader")
    const descendant = await reportedPid("descendant")

    // When stop() runs
    await agent.stop()
    await starting

    // Then both the leader and the SIGTERM-ignoring descendant have exited before stop() resolves
    expect(() => process.kill(leader, 0)).toThrow()
    expect(() => process.kill(descendant, 0)).toThrow()
  })
})

describe("agent config", () => {
  const options = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "opus",
      options: [
        {
          group: "anthropic",
          name: "Anthropic",
          options: [
            { value: "opus", name: "Opus" },
            { value: "sonnet", name: "Sonnet" },
          ],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Effort",
      type: "select" as const,
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ]

  it("finds the model by category and the effort by its well known id, flattening groups", () => {
    // When
    const config = toAgentConfig({ configOptions: options })

    // Then
    expect(config.model).toEqual({
      id: "model",
      current: "opus",
      choices: [
        { value: "opus", name: "Opus", description: null, group: "Anthropic" },
        {
          value: "sonnet",
          name: "Sonnet",
          description: null,
          group: "Anthropic",
        },
      ],
    })
    expect(config.effort?.id).toBe("reasoning_effort")
  })

  it("keeps the first entry for each model ID rather than each label", () => {
    // Given a model ID repeated across groups and two distinct IDs with the same label
    const model = {
      id: "model",
      name: "Model",
      type: "select" as const,
      currentValue: "auto",
      options: [
        {
          group: "recommended",
          name: "Recommended",
          options: [
            {
              value: "auto",
              name: "Auto",
              description: "Let Copilot pick the best model",
            },
          ],
        },
        {
          group: "models",
          name: "Models",
          options: [
            { value: "auto", name: "Auto", description: "Auto" },
            { value: "agent-auto", name: "Auto" },
          ],
        },
      ],
    }

    // When
    const config = toAgentConfig({ configOptions: [model] })

    // Then
    expect(config.model).toEqual({
      id: "model",
      current: "auto",
      choices: [
        {
          value: "auto",
          name: "Auto",
          description: "Let Copilot pick the best model",
          group: "Recommended",
        },
        {
          value: "agent-auto",
          name: "Auto",
          description: null,
          group: "Models",
        },
      ],
    })
  })

  it("changes only settings that differ and that the agent offers", () => {
    // Given
    const config = toAgentConfig({ configOptions: options })

    // When
    const changes = configChanges(config, {
      model: "sonnet",
      effort: "extreme",
    })

    // Then
    expect(changes).toEqual([{ configId: "model", value: "sonnet" }])
  })
})

describe("agent permissions", () => {
  const request = (toolCall: Record<string, unknown>) => ({
    sessionId: "s1",
    toolCall: { toolCallId: "t1", ...toolCall },
    options: [
      {
        optionId: "always",
        name: "Always allow",
        kind: "allow_always" as const,
      },
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    ],
  })

  it("recognises a QuestDB tool only by its structured name, never by a title the agent writes", () => {
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        name: "mcp__questdb_console__get_tables",
      }),
    ).toBe(true)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        name: "mcp.questdb_console.run_query",
      }),
    ).toBe(true)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "grep -r questdb_console .",
        kind: "execute",
      }),
    ).toBe(false)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "mcp__questdb_console__get_tables",
      }),
    ).toBe(false)
    expect(
      isQuestdbToolCall({
        toolCallId: "t",
        title: "mcp.questdb_console.get_tables",
        name: "Bash",
        kind: "execute",
      }),
    ).toBe(false)
  })

  it("allows QuestDB tools for the session and the agent's own tools one call at a time", () => {
    expect(
      autoApprovalOf(request({ name: "mcp__questdb_console__get_tables" })),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "always" },
    })
    expect(
      autoApprovalOf(request({ title: "rm -rf build", kind: "execute" })),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
  })

  it("narrows QuestDB tools to allow_once when allow_always is absent, and approves nothing that is not offered", () => {
    const onlyOnce = [
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    ]

    expect(
      autoApprovalOf({
        sessionId: "s1",
        toolCall: {
          toolCallId: "t1",
          name: "mcp__questdb_console__get_tables",
        },
        options: onlyOnce,
      }),
    ).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    expect(
      autoApprovalOf({
        sessionId: "s1",
        toolCall: {
          toolCallId: "t2",
          name: "mcp__questdb_console__get_tables",
        },
        options: [
          { optionId: "deny", name: "Reject once", kind: "reject_once" },
        ],
      }),
    ).toBeNull()
  })
})

describe("agent models outside config options", () => {
  it("deduplicates the session's models field by model ID too", () => {
    // Given the same model ID twice in the legacy list
    const models = {
      currentModelId: "auto",
      availableModels: [
        { modelId: "auto", name: "Auto", description: "Pick a model" },
        { modelId: "auto", name: "Auto" },
      ],
    }

    // When
    const config = toAgentConfig({ models })

    // Then
    expect(config.model?.choices).toEqual([
      { value: "auto", name: "Auto", description: "Pick a model", group: null },
    ])
  })

  it("offers the models of a session's models field, switched with session/set_model", () => {
    // Given a session that lists its models the way Gemini CLI does
    const config = toAgentConfig({
      configOptions: [],
      models: {
        currentModelId: "auto",
        availableModels: [
          { modelId: "auto", name: "Auto" },
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        ],
      },
    })

    // When
    const changes = configChanges(config, {
      model: "gemini-2.5-pro",
      effort: null,
    })

    // Then
    expect(config.model?.choices.map((choice) => choice.name)).toEqual([
      "Auto",
      "Gemini 2.5 Pro",
    ])
    expect(changes).toEqual([
      { configId: SESSION_MODEL_ID, value: "gemini-2.5-pro" },
    ])
  })
})

describe("agent errors", () => {
  const launch = (id: string, label: string) => ({
    id,
    label,
    command: "agent",
    args: [],
    env: {},
  })

  it("tells the user how to sign in to each agent, and when the account may not use it", () => {
    // When
    const gemini = describeAgentError(
      Object.assign(new Error("Gemini API key is missing or not configured."), {
        code: -32000,
      }),
      launch("gemini", "Gemini CLI"),
    )
    const copilot = describeAgentError(
      new Error(
        '403 "unauthorized: not authorized to use this Copilot feature"',
      ),
      launch("copilot", "GitHub Copilot"),
    )

    // Then
    expect(gemini).toBe(
      "Open Gemini CLI in your terminal and sign in, then try again.",
    )
    expect(copilot).toMatch(/cannot use Copilot CLI/)
  })

  it("tells Antigravity users how to recover for their chosen sign-in method", () => {
    // Given
    const agent = launch("antigravity", "Antigravity")
    const error = Object.assign(new Error("Authentication required"), {
      code: -32000,
    })

    // When
    const signedOut = describeAgentError(error, agent)
    const keyRejected = describeAgentError(error, {
      ...agent,
      authMethodId: "gemini-api-key",
    })

    // Then
    expect(signedOut).toContain("Sign in with agy")
    expect(keyRejected).toContain(
      "Check your Google AI Studio API key in GEMINI_API_KEY",
    )
  })

  // What an ACP SDK sends for a thrown exception, and what the adapters add.
  const internalError = (data: unknown, message = "Internal error") =>
    new acp.RequestError(-32603, message, data)

  it.each([
    ["text", "The model is not available."],
    ["an object with details", { details: "The model is not available." }],
    ["an object with a message", { message: "The model is not available." }],
    [
      "an API error",
      { error: { code: 404, message: "The model is not available." } },
    ],
    [
      "a list of errors",
      [{ error: { message: "The model is not available." } }],
    ],
    [
      "a message beside its category",
      { error: "Bad Request", message: "The model is not available." },
    ],
    [
      "a description beside its category",
      {
        error: "invalid_request",
        error_description: "The model is not available.",
      },
    ],
    [
      "a nested protocol error",
      {
        error: {
          message: "Internal error",
          data: { details: "The model is not available." },
        },
      },
    ],
    [
      "JSON in text",
      { details: '{"error":{"message":"The model is not available."}}' },
    ],
  ])(
    "shows the reason that an internal error carries as %s",
    (_shape, data) => {
      // When
      const message = describeAgentError(
        internalError(data),
        launch("claude", "Claude Code"),
      )

      // Then
      expect(message).toBe("The model is not available.")
    },
  )

  it.each([
    ["has no reason", internalError(undefined), "Internal error"],
    [
      "has only a category",
      internalError({ errorKind: "rate_limit" }),
      "Internal error",
    ],
    [
      "already says why",
      internalError({ details: "raw" }, "Internal error: The session ended."),
      "Internal error: The session ended.",
    ],
    [
      "is JSON with a category",
      new Error('{"error":"Bad Request","message":"Pick another model."}'),
      "Pick another model.",
    ],
    ["is empty", new Error(""), "Pi failed without an error message."],
  ])("keeps an error's own message when it %s", (_case, error, expected) => {
    // When
    const message = describeAgentError(error, launch("pi", "Pi"))

    // Then
    expect(message).toBe(expected)
  })

  it.each([
    "Not logged in. Please log in.",
    "workspace routing discovery unauthorized (401)",
    "Please log out and sign in again.\n\nYou have been logged out. Please try again.",
  ])("recognizes the sign-in failure %j in an internal error", (reason) => {
    // Given
    const error = internalError({ details: reason })

    // When
    const message = describeAgentError(error, launch("codex", "Codex"))

    // Then
    expect(message).toBe(
      "Open Codex in your terminal and sign in, then try again.",
    )
    expect(needsFreshProcess(error)).toBe(true)
  })

  it.each([
    [
      "Proxy http://user:pass@proxy.test:8080/ refused the connection",
      "Proxy http://[redacted]@proxy.test:8080/ refused the connection",
    ],
    [
      "Invalid proxy http://user:pa/ss@proxy.test, https://a.test/?to=http://u:p@b.test/@c/d",
      "Invalid proxy http://[redacted]@proxy.test, https://a.test/?to=http://[redacted]@b.test/@c/d",
    ],
    [
      "GET https://api.test/v1?key=abc123&alt=sse failed",
      "GET https://api.test/v1?key=[redacted]&alt=sse failed",
    ],
    [
      "Incorrect API key provided: sk-proj-abcdefghijklmnop1234",
      "Incorrect API key provided: [redacted]",
    ],
    [
      "Rejected header Authorization: Bearer abcdef123456",
      "Rejected header Authorization: Bearer [redacted]",
    ],
    [
      "Rejected header Authorization: Basic dXNlcjpwYXNz",
      "Rejected header Authorization: Basic [redacted]",
    ],
    [
      'config.toml:3: experimental_bearer_token = "abc" is not allowed',
      'config.toml:3: experimental_bearer_token = "[redacted]" is not allowed',
    ],
    [
      'Rejected {"api_key":"abcdef123456","password": "hunter"}',
      'Rejected {"api_key":"[redacted]","password": "[redacted]"}',
    ],
    ["AWS_SECRET_ACCESS_KEY=a/b+c", "AWS_SECRET_ACCESS_KEY=[redacted]"],
    [
      "Cannot read x\n    at open (node:fs:1:2)\n    at new Promise (<anonymous>)\n    at async file:///a/b.js:3:4\nTry again.",
      "Cannot read x\nTry again.",
    ],
    ["x".repeat(5_000), `${"x".repeat(1_000)}…`],
  ])("shows no secret, stack trace or endless text: %#", (reason, expected) => {
    // When
    const messages = [
      internalError({ details: reason }),
      new Error(reason),
    ].map((error) => describeAgentError(error, launch("claude", "Claude Code")))

    // Then
    expect(messages).toEqual([expected, expected])
  })

  it.each([
    "Install it from https://www.npmjs.com/package/@anthropic-ai/claude-code",
    "Cannot find module 'file:///opt/lib/node_modules/@google/gemini-cli/x.js'",
    "GET https://registry.test:4873/@scope%2fpkg 404",
    "Read https://docs.test/setup?lang=en, then run claude again",
    "Tried http://localhost:4873,http://localhost:4874/@scope/pkg",
    "Mirrors: https://a.test:443;https://b.test/@x/y",
    "Could not read settings.json:\n  at line 3, column 5: expected ,\n  at settings.json:3:5\nFix the file.",
    "max_token = 4096 is below thinking budget 8192",
    "Unexpected token = in JSON at position 4",
    "Unexpected token: }",
    "API key: check your settings",
    "The basic claude-3-haiku tier is not available",
  ])("shows a reason without secrets as it is: %j", (reason) => {
    // When
    const message = describeAgentError(
      new Error(reason),
      launch("claude", "Claude Code"),
    )

    // Then
    expect(message).toBe(reason)
  })

  it("shows the innermost message of an API error passed on as JSON", () => {
    // Given
    const apiError = JSON.stringify({
      error: {
        message: JSON.stringify({
          error: { code: 400, message: "API key not valid." },
        }),
      },
    })

    // When
    const message = describeAgentError(
      new Error(apiError),
      launch("gemini", "Gemini CLI"),
    )

    // Then
    expect(message).toBe("API key not valid.")
  })
})

describe("the Antigravity preset", () => {
  it.each([
    ["test-only-key", "gemini-api-key"],
    [undefined, undefined],
  ])(
    "uses the installed agy and selects API key authentication only with a key",
    async (key, expectedMethod) => {
      // Given a user-installed CLI, with or without an exported AI Studio key
      const bin = mkdtempSync(join(tmpdir(), "agy-bin-"))
      const command = join(
        bin,
        process.platform === "win32" ? "agy.exe" : "agy",
      )
      writeFileSync(command, "", { mode: 0o755 })
      vi.stubEnv("PATH", bin)
      vi.stubEnv("GEMINI_API_KEY", key)
      try {
        // When
        const launch = await resolveAgentLaunch(
          { kind: "preset", id: "antigravity" },
          { log: vi.fn(), notify: vi.fn() },
        )

        // Then the key stays in the inherited environment
        expect(launch.command).toBe(command)
        expect(launch.args).toEqual(["acp"])
        expect(launch.authMethodId).toBe(expectedMethod)
        expect(launch.env).toEqual({})
      } finally {
        vi.unstubAllEnvs()
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})

describe("the Cursor preset", () => {
  const folders: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  const emptyHome = () => {
    const home = mkdtempSync(join(tmpdir(), "cursor-home-"))
    folders.push(home)
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    return home
  }

  // A Cursor CLI in ~/.local/bin, where its installer puts it, answering
  // `help acp` with `helpAcp`.
  const installCursor = (home: string, helpAcp: string): string => {
    const bin = join(home, ".local", "bin")
    mkdirSync(bin, { recursive: true })
    const command = join(bin, "cursor-agent")
    writeFileSync(
      command,
      `#!/bin/sh\nif [ "$1 $2" = "help acp" ]; then\n${helpAcp}\nfi\n`,
    )
    chmodSync(command, 0o755)
    return command
  }

  const resolveCursor = (log = vi.fn()) =>
    resolveAgentLaunch(
      { kind: "preset", id: "cursor" },
      { log, notify: vi.fn() },
    )

  it.skipIf(process.platform === "win32")(
    "runs the user's own Cursor CLI from ~/.local/bin, signing in with cursor_login",
    async () => {
      // Given a Cursor CLI that has ACP
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installCursor(home, `echo "Usage: agent acp [options]"`)

      // When
      const resolved = await resolveCursor()

      // Then
      expect(resolved).toMatchObject({
        id: "cursor",
        label: "Cursor",
        command,
        args: ["acp"],
        authMethodId: "cursor_login",
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "asks to update a Cursor CLI too old to have ACP",
    async () => {
      // Given a Cursor CLI that answers `help acp` with its general help
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      installCursor(home, `echo "Usage: agent [options] [command] [prompt...]"`)

      // When
      const resolving = resolveCursor()

      // Then
      await expect(resolving).rejects.toThrow(
        "Your Cursor CLI is too old to work with the QuestDB Web Console. Update it with `cursor-agent update`, then run the connect command again.",
      )
    },
  )

  it.skipIf(process.platform === "win32")(
    "starts a Cursor CLI whose version cannot be checked, and logs why",
    async () => {
      // Given a Cursor CLI that fails to answer `help acp`
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installCursor(home, "exit 3")
      const log = vi.fn()

      // When
      const resolved = await resolveCursor(log)

      // Then
      expect(resolved.command).toBe(command)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`could not check ${command}`),
      )
    },
  )

  it("explains how to install the Cursor CLI when it is missing", async () => {
    // Given
    emptyHome()
    vi.stubEnv("PATH", "")

    // When
    const resolving = resolveCursor()

    // Then
    await expect(resolving).rejects.toThrow(/Could not find Cursor/)
  })
})

describe.skipIf(process.platform === "win32")("the Gemini preset", () => {
  let bin: string
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "gemini-bin-"))
    vi.stubEnv("PATH", bin)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(bin, { recursive: true, force: true })
  })

  // A Gemini CLI that answers `--version` with `answer`.
  const installGemini = (answer: string): string => {
    const command = join(bin, "gemini")
    writeFileSync(
      command,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n${answer}\nfi\n`,
    )
    chmodSync(command, 0o755)
    return command
  }

  const resolveGemini = (log = vi.fn()) =>
    resolveAgentLaunch(
      { kind: "preset", id: "gemini" },
      { log, notify: vi.fn() },
    )

  it.each([
    "0.61.0",
    "0.67.0",
    "0.67.0-nightly.20261104.g89e9d25d6",
    "0.68.0",
    "0.69.0",
    "0.69.0-preview.0",
    "0.71.0-nightly.20261119.g0000000",
    "0.9.0",
  ])("asks to update Gemini CLI %s", async (version) => {
    // Given
    installGemini(`echo ${version}`)

    // When
    const resolving = resolveGemini()

    // Then
    await expect(resolving).rejects.toThrow(
      `Your Gemini CLI is version ${version}, but the QuestDB Web Console needs 0.70.0 or later. Update it, for example with \`npm install -g @google/gemini-cli@latest\`, then run the connect command again.`,
    )
  })

  it.each([
    ["0.70.0", "echo 0.70.0"],
    ["0.70.0-preview.0", "echo 0.70.0-preview.0"],
    ["nightly of 2026-11-20", "echo 0.71.0-nightly.20261120.gd4cb1713f"],
    [
      "0.71.1 after a warning",
      "echo 'Warning: node 0.1.2 is old'; echo 0.71.1",
    ],
    ["1.0.0", "echo 1.0.0"],
  ])("starts Gemini CLI %s", async (_, answer) => {
    // Given
    const command = installGemini(answer)
    const log = vi.fn()

    // When
    const resolved = await resolveGemini(log)

    // Then
    expect(resolved).toMatchObject({ command, args: ["--acp"] })
    expect(log).not.toHaveBeenCalledWith("WARN", expect.anything())
  })

  it.each([
    ["prints no version", "echo unknown"],
    ["fails", "echo 0.61.0; exit 3"],
  ])("starts a Gemini CLI that %s, and logs why", async (_, answer) => {
    // Given
    const command = installGemini(answer)
    const log = vi.fn()

    // When
    const resolved = await resolveGemini(log)

    // Then
    expect(resolved.command).toBe(command)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining(`could not check ${command}`),
    )
  })
})

describe("the Pi preset", () => {
  const PI_PACKAGE = join("@earendil-works", "pi-coding-agent")
  const originalNodeVersion = Object.getOwnPropertyDescriptor(
    process.versions,
    "node",
  )
  const folders: string[] = []

  afterEach(() => {
    vi.mocked(ensureAgentInstalled).mockReset()
    if (originalNodeVersion) {
      Object.defineProperty(process.versions, "node", originalNodeVersion)
    }
    vi.unstubAllEnvs()
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  const tempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    folders.push(dir)
    return dir
  }

  const stubNodeVersion = (version: string): void => {
    Object.defineProperty(process.versions, "node", {
      value: version,
      writable: false,
      enumerable: true,
      configurable: true,
    })
  }

  // A Pi CLI on the PATH, and the pinned adapter as if it were installed.
  const setupPiEnvironment = (nodeVersion = "22.19.0") => {
    const home = tempDir("pi-home-")
    const root = tempDir("pi-root-")
    const bin = join(root, "bin")
    mkdirSync(bin, { recursive: true })
    const cli = join(bin, process.platform === "win32" ? "pi.exe" : "pi")
    writeFileSync(cli, "", { mode: 0o755 })
    if (process.platform !== "win32") chmodSync(cli, 0o755)

    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("APPDATA", "")
    vi.stubEnv("PI_CODING_AGENT_DIR", "")
    vi.stubEnv("PI_ACP_PI_PACKAGE_DIR", undefined)
    vi.stubEnv("PATH", bin)
    stubNodeVersion(nodeVersion)

    const adapterRoot = tempDir("pi-adapter-")
    const pkgDir = join(
      adapterRoot,
      "node_modules",
      agentInstallOf("pi").package,
    )
    const adapterEntry = join(pkgDir, "dist", "index.js")
    mkdirSync(join(pkgDir, "dist"), { recursive: true })
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ bin: { "pi-acp": "dist/index.js" } }),
    )
    writeFileSync(adapterEntry, "")
    vi.mocked(ensureAgentInstalled).mockResolvedValue(adapterRoot)

    const agentDir = join(home, ".pi", "agent")
    return { home, root, bin, cli, adapterEntry, agentDir }
  }

  const writePackageMarker = (pkgDir: string): string => {
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, "package.json"), "{}")
    return pkgDir
  }

  const resolvePi = () =>
    resolveAgentLaunch(
      { kind: "preset", id: "pi" },
      { log: vi.fn(), notify: vi.fn() },
    )

  it.each(["21.9.0", "21.20.0", "22.18.0"])(
    "rejects Node.js %s with AgentNotRunnable before starting the Pi adapter",
    async (version) => {
      // Given a runnable Pi CLI on a Node.js version below 22.19
      setupPiEnvironment(version)

      // When resolving the Pi preset
      const error = await resolvePi().catch((err: unknown) => err)

      // Then it fails with AgentNotRunnable and does not invoke adapter installation
      expect(error).toBeInstanceOf(AgentNotRunnable)
      expect(error instanceof Error ? error.message : "").toBe(
        "The Pi ACP adapter requires Node.js 22.19 or later. Update Node.js, then run connect again.",
      )
      expect(ensureAgentInstalled).not.toHaveBeenCalled()
    },
  )

  it.each(["22.19.0", "24.0.0"])(
    "accepts Node.js %s and launches the preinstalled Pi adapter",
    async (version) => {
      // Given a runnable Pi CLI on a supported Node.js release without a standalone or beside-bin SDK layout
      const { cli, adapterEntry, agentDir } = setupPiEnvironment(version)

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then Node runs the pinned adapter and falls back to the CLI path for PI_ACP_PI_PACKAGE_DIR
      expect(launch).toEqual({
        id: "pi",
        label: "Pi",
        command: process.execPath,
        args: [adapterEntry],
        env: {
          PI_ACP_PI_PACKAGE_DIR: cli,
          PI_ACP_QUIET_STARTUP: "1",
          PI_CODING_AGENT_DIR: agentDir,
        },
      })
    },
  )

  it.each([
    ["~/pi-work", (home: string) => join(home, "pi-work")],
    ["pi-work", () => resolve("pi-work")],
  ])(
    "gives the adapter the folder that PI_CODING_AGENT_DIR=%s means to Pi",
    async (value, expected) => {
      // Given a value the adapter would resolve inside the workspace
      const { home } = setupPiEnvironment()
      vi.stubEnv("PI_CODING_AGENT_DIR", value)

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then the adapter reads the folder that holds the user's Pi login
      expect(launch.env.PI_CODING_AGENT_DIR).toBe(expected(home))
    },
  )

  it("resolves PI_ACP_PI_PACKAGE_DIR from a standalone Pi install layout", async () => {
    // Given a standalone Pi layout (<root>/bin/pi + <root>/install/current-version + releases/<ver>/...)
    const { root, bin } = setupPiEnvironment()
    const version = "1.2.3-rc.1+build_2"
    const installs = join(root, "install")
    mkdirSync(installs, { recursive: true })
    writeFileSync(join(installs, "current-version"), `  ${version}\n`)
    const standalonePkg = writePackageMarker(
      join(installs, "releases", version, "node_modules", PI_PACKAGE),
    )
    // Also place a beside-bin package to verify the standalone release takes precedence
    writePackageMarker(join(bin, "node_modules", PI_PACKAGE))

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then PI_ACP_PI_PACKAGE_DIR points to the standalone release SDK directory
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(standalonePkg)
  })

  it.skipIf(process.platform === "win32")(
    "follows a symlinked Pi launcher when locating the standalone release SDK",
    async () => {
      // Given a standalone Pi layout whose launcher is invoked through a symlink on PATH
      const { root, cli } = setupPiEnvironment()
      const pathBin = tempDir("pi-symlink-bin-")
      symlinkSync(cli, join(pathBin, "pi"))
      vi.stubEnv("PATH", pathBin)
      const installs = join(root, "install")
      mkdirSync(installs, { recursive: true })
      writeFileSync(join(installs, "current-version"), "2.0.0\n")
      const standalonePkg = writePackageMarker(
        join(installs, "releases", "2.0.0", "node_modules", PI_PACKAGE),
      )

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then realpathSync resolves the standalone install relative to the link target
      expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(standalonePkg)
    },
  )

  it("resolves PI_ACP_PI_PACKAGE_DIR from a beside-bin npm layout", async () => {
    // Given a Pi CLI with @earendil-works/pi-coding-agent installed beside bin (Windows npm layout)
    const { bin } = setupPiEnvironment()
    const npmPkg = writePackageMarker(join(bin, "node_modules", PI_PACKAGE))

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then PI_ACP_PI_PACKAGE_DIR points to the beside-bin package directory
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(npmPkg)
  })

  it("lets an explicit PI_ACP_PI_PACKAGE_DIR override take precedence over discovered layouts", async () => {
    // Given both standalone and beside-bin Pi SDK layouts alongside an explicit env override
    const { root, bin } = setupPiEnvironment()
    const installs = join(root, "install")
    mkdirSync(installs, { recursive: true })
    writeFileSync(join(installs, "current-version"), "1.0.0\n")
    writePackageMarker(
      join(installs, "releases", "1.0.0", "node_modules", PI_PACKAGE),
    )
    writePackageMarker(join(bin, "node_modules", PI_PACKAGE))
    const overrideDir = join(root, "custom-pi-package")
    vi.stubEnv("PI_ACP_PI_PACKAGE_DIR", overrideDir)

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then the explicit override wins without interfering with Pi CLI discovery
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(overrideDir)
  })
})

describe("agent questions", () => {
  it.each([
    ["9007199254740991", "9007199254740991"],
    ["9007199254740992", "9007199254740992"],
    ["9007199254740993", undefined],
    ["-9.007199254740993e15", undefined],
    ["1000000000000000128", undefined],
    ["10e20", "1e+21"],
    ["+001.2300E-2", "0.0123"],
    [".100000000000000000", "0.1"],
    [".100000000000000001", undefined],
    ["-0.0e+42", "0"],
    ["1e-324", undefined],
  ] as const)(
    "accepts %s only if the agent receives the same decimal value",
    (text, expected) => {
      // Given a required number, not an integer
      const schema = {
        type: "object" as const,
        properties: { amount: { type: "number" as const } },
        required: ["amount"],
      }
      const [field] = questionFieldsOf(schema) ?? []
      const answers = { amount: text }

      // When the bridge validates the answer and converts it to ACP content
      const error = questionAnswerError(field, answers)
      const content = elicitationContentOf(schema, answers)

      // Then a lossy answer is refused, not just dropped from the form
      expect(JSON.stringify(content.amount)).toBe(expected)
      if (expected === undefined) expect(error).toMatch(/round/)
      else expect(error).toBeNull()
    },
  )

  it.each([
    ["table_alias", false],
    ["table_alias", true],
    ["table_custom", false],
    ["table_custom", true],
    ["table_note", true],
  ] as const)(
    "keeps %s independent of table (required: %s)",
    (name, required) => {
      // Given a choice and a separate text field with a shared prefix
      const schema = {
        type: "object" as const,
        properties: {
          table: { type: "string" as const, enum: ["trades", "quotes"] },
          [name]: { type: "string" as const },
        },
        required: required ? ["table", name] : ["table"],
      }

      // When the console asks for both values
      const fields = questionFieldsOf(schema)

      // Then the user can supply both
      expect(fields).toMatchObject([
        { id: "table", kind: "choice", required: true, otherFieldId: null },
        { id: name, kind: "text", required },
      ])
      expect(
        elicitationContentOf(schema, { table: "trades", [name]: "t" }),
      ).toEqual({
        table: "trades",
        [name]: "t",
      })
    },
  )

  it("turns Claude Code's per-question Other box into the question's own answer", () => {
    // Given a question the way Claude Code asks it
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Database",
          oneOf: [
            { const: "QuestDB", title: "QuestDB" },
            { const: "Postgres", title: "Postgres" },
          ],
        },
        question_0_custom: { type: "string" as const, title: "Other" },
      },
    }

    // When
    const fields = questionFieldsOf(schema)
    const content = elicitationContentOf(schema, {
      question_0_custom: "SQLite",
    })

    // Then
    expect(fields).toHaveLength(1)
    expect(fields?.[0]).toMatchObject({
      id: "question_0",
      otherFieldId: "question_0_custom",
    })
    expect(content).toEqual({ question_0_custom: "SQLite" })
  })

  it("replaces Codex's None of the above with the own answer and picks it when the user types one", () => {
    // Given a question the way Codex asks it
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Which database should we use?",
          oneOf: [
            { const: "QuestDB", title: "QuestDB" },
            { const: "None of the above", title: "None of the above" },
          ],
        },
        question_0_note: {
          type: "string" as const,
          title: "Additional answer or note",
        },
      },
      required: ["question_0"],
    }

    // When
    const fields = questionFieldsOf(schema)
    const ownAnswer = elicitationContentOf(schema, {
      question_0_note: "SQLite",
    })
    const pick = elicitationContentOf(schema, { question_0: "QuestDB" })

    // Then
    expect(fields).toHaveLength(1)
    expect(fields?.[0]).toMatchObject({
      otherFieldId: "question_0_note",
      options: [{ value: "QuestDB", label: "QuestDB", description: null }],
    })
    expect(ownAnswer).toEqual({
      question_0: "None of the above",
      question_0_note: "SQLite",
    })
    expect(pick).toEqual({ question_0: "QuestDB" })
  })

  it("writes a skip as an answer in every own-answer and free-text field", () => {
    // Given a choice the way Codex asks it, and a free-text question
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Which table should I analyze?",
          oneOf: [
            { const: "trades", title: "trades" },
            { const: "None of the above", title: "None of the above" },
          ],
        },
        question_0_note: {
          type: "string" as const,
          title: "Additional answer or note",
        },
        question_1: { type: "string" as const, title: "Anything else?" },
      },
      required: ["question_0"],
    }

    // When
    const content = skippedContentOf(schema)

    // Then nothing is chosen, and the agent reads that the user skipped
    expect(content).toEqual({
      question_0: "None of the above",
      question_0_note: SKIPPED_ANSWER,
      question_1: SKIPPED_ANSWER,
    })
  })

  it("rejects a form elicitation with no fields", () => {
    // Given an empty-property form schema
    const schema = { type: "object" as const, properties: {} }

    // When converting the schema into console fields
    const fields = questionFieldsOf(schema)

    // Then it returns null so the bridge cancels the unrenderable form
    expect(fields).toBeNull()
  })
})

describe("mcpAuthorizationFor", () => {
  const launchFor = (
    id: string,
    env: Record<string, string> = {},
  ): AgentLaunch => ({
    id,
    label: id,
    command: "agent",
    args: [],
    env,
  })

  it("passes the MCP token via QUESTDB_CONSOLE_AGENT_TOKEN for Claude without placing it in the header literal", () => {
    // Given a Claude launch with existing adapter env and an ephemeral MCP token
    const token = "0123456789abcdef0123456789abcdef"
    const launch = launchFor("claude", {
      CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude",
    })

    // When building the Authorization header for the QuestDB MCP server
    const authorization = mcpAuthorizationFor(launch, token)

    // Then the raw token is stored in launch.env and the header uses the unexpanded env-var literal
    expect(authorization).toBe("Bearer ${QUESTDB_CONSOLE_AGENT_TOKEN}")
    expect(authorization).not.toContain(token)
    expect(launch.env.QUESTDB_CONSOLE_AGENT_TOKEN).toBe(token)
    expect(launch.env).toEqual({
      CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude",
      QUESTDB_CONSOLE_AGENT_TOKEN: token,
    })
  })

  it.each([
    ...ALL_AGENT_IDS.filter((id) => id !== "claude"),
    "custom-0123456789abcdef",
  ])(
    "returns a direct Bearer token and leaves launch.env untouched for %s",
    (id) => {
      // Given a non-Claude preset or custom launch
      const token = "0123456789abcdef0123456789abcdef"
      const launch = launchFor(id, { EXISTING_VAR: "keep" })

      // When building the Authorization header for the QuestDB MCP server
      const authorization = mcpAuthorizationFor(launch, token)

      // Then the raw Bearer token is returned directly and launch.env is untouched
      expect(authorization).toBe(`Bearer ${token}`)
      expect(launch.env).toEqual({ EXISTING_VAR: "keep" })
      expect(Object.hasOwn(launch.env, "QUESTDB_CONSOLE_AGENT_TOKEN")).toBe(
        false,
      )
    },
  )
})
