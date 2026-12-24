import {
  appendFileSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  AGENT_PRESETS,
  agentFlag,
  ALL_AGENT_IDS,
} from "../agent/agentPresets.js"
import { parseCli, parsePort } from "../cli.js"

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  mkdirSync: vi.fn(),
  lstatSync: vi.fn(() => ({
    isSymbolicLink: () => false,
    isDirectory: () => true,
    isFile: () => false,
    uid: process.getuid?.() ?? 0,
    mode: 0o40700,
    dev: 1,
    ino: 1,
  })),
  chmodSync: vi.fn(),
  openSync: vi.fn(() => 99),
  fstatSync: vi.fn(() => ({
    isFile: () => true,
    uid: process.getuid?.() ?? 0,
    mode: 0o100600,
  })),
  fchmodSync: vi.fn(),
  closeSync: vi.fn(),
  appendFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  writeSync: vi.fn(),
}))

const HELP = () => "HELP TEXT BODY"

const PRESET_ADAPTER_ENVS = Object.values(AGENT_PRESETS).flatMap((preset) =>
  "adapterEnv" in preset ? [preset.adapterEnv] : [],
)

// Isolate CLI entrypoint tests from host environment variables read by
// parseConnectOptions, bridgeHome, Logger, and findAgentCli.
const stubConnectEnv = (home?: string): void => {
  vi.stubEnv("CONSOLE_ORIGIN", undefined)
  vi.stubEnv("MCP_BRIDGE_PORT", undefined)
  vi.stubEnv("QUESTDB_MCP_SERVER_HOME", undefined)
  vi.stubEnv("LOG_LEVEL", undefined)
  vi.stubEnv("LOG_PATH", undefined)
  vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", undefined)
  vi.stubEnv("NO_COLOR", undefined)
  vi.stubEnv("PI_CODING_AGENT_DIR", "")
  vi.stubEnv("GEMINI_API_KEY", undefined)
  for (const name of PRESET_ADAPTER_ENVS) vi.stubEnv(name, "")
  if (home !== undefined) {
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("PATH", "")
    vi.stubEnv("APPDATA", "")
  }
}

describe("parseCli", () => {
  it("starts on no command and on the explicit `start`", () => {
    expect(parseCli([], "1.2.3", HELP)).toEqual({ kind: "start" })
    expect(parseCli(["start"], "1.2.3", HELP)).toEqual({ kind: "start" })
  })

  it("passes everything after `connect` on to it, and knows no `serve`", () => {
    expect(
      parseCli(
        ["connect", "https://a.example", "--agent", "codex"],
        "1.2.3",
        HELP,
      ),
    ).toEqual({
      kind: "connect",
      args: ["https://a.example", "--agent", "codex"],
    })
    expect(parseCli(["serve"], "1.2.3", HELP)).toMatchObject({
      kind: "exit",
      code: 2,
    })
  })

  it("prints the version and exits 0 for --version and -v", () => {
    expect(parseCli(["--version"], "1.2.3", HELP)).toEqual({
      kind: "exit",
      code: 0,
      stdout: "1.2.3\n",
    })
    expect(parseCli(["-v"], "9.9.9", HELP)).toEqual({
      kind: "exit",
      code: 0,
      stdout: "9.9.9\n",
    })
  })

  it("prints help and exits 0 for --help and -h", () => {
    expect(parseCli(["--help"], "1.2.3", HELP)).toEqual({
      kind: "exit",
      code: 0,
      stdout: "HELP TEXT BODY",
    })
    expect(parseCli(["-h"], "1.2.3", HELP).kind).toBe("exit")
  })

  it("exits 2 with a stderr message on an unknown command", () => {
    const out = parseCli(["frobnicate"], "1.2.3", HELP)
    if (out.kind !== "exit") throw new Error("expected exit")
    expect(out.code).toBe(2)
    expect(out.stderr).toContain("unknown command 'frobnicate'")
    expect(out.stderr).toContain(
      "Run 'npx @questdb/mcp-server-questdb --help' for usage.",
    )
    expect(out.stdout).toBeUndefined()
  })

  it("uses the injected standalone help command for unknown commands", () => {
    const out = parseCli(
      ["frobnicate"],
      "1.2.3",
      HELP,
      "node mcp-server-questdb-1.2.3.mjs --help",
    )
    if (out.kind !== "exit") throw new Error("expected exit")
    expect(out.stderr).toContain(
      "Run 'node mcp-server-questdb-1.2.3.mjs --help' for usage.",
    )
    expect(out.stderr).not.toContain("npx")
  })
})

it.each([
  { arg: "--help", code: 0, fd: process.stdout.fd },
  { arg: "--unknown", code: 2, fd: process.stderr.fd },
])("connect $arg prints usage without logging", async ({ arg, code, fd }) => {
  // Given
  vi.resetModules()
  vi.clearAllMocks()
  const argv = process.argv
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
    throw new Error(`exit ${status}`)
  })
  try {
    stubConnectEnv()
    process.argv = [...argv.slice(0, 2), "connect", arg]

    // When
    await expect(import("../index.js")).rejects.toThrow(`exit ${code}`)

    // Then
    expect(writeSync).toHaveBeenCalledTimes(1)
    const [writtenFd, output] = vi.mocked(writeSync).mock.calls[0]
    expect(writtenFd).toBe(fd)
    if (typeof output !== "string") throw new Error("expected string output")
    if (arg === "--unknown") {
      expect(output.split("\n")[0]).toContain("--unknown")
    }
    expect(output).toContain("connect [console-url] [options]")
    expect(openSync).not.toHaveBeenCalled()
    expect(appendFileSync).not.toHaveBeenCalled()
    expect(readdirSync).not.toHaveBeenCalled()
  } finally {
    exit.mockRestore()
    process.argv = argv
    vi.unstubAllEnvs()
  }
})

it.each([
  ["--workspace", "", "--workspace must not be empty"],
  ["--port", "", "--port must be an integer"],
  ["--agent-name", "", "--agent-name must not be empty"],
  [
    "--agent-name",
    "My agent",
    "--agent-name can only be used with --agent-command",
  ],
])(
  "connect %s %j exits 2 without logging",
  async (flag, value, expectedError) => {
    // Given
    vi.resetModules()
    vi.clearAllMocks()
    const argv = process.argv
    const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
      throw new Error(`exit ${status}`)
    })
    try {
      stubConnectEnv()
      process.argv = [...argv.slice(0, 2), "connect", flag, value]

      // When
      await expect(import("../index.js")).rejects.toThrow("exit 2")

      // Then
      expect(writeSync).toHaveBeenCalledTimes(1)
      const [fd, output] = vi.mocked(writeSync).mock.calls[0]
      expect(fd).toBe(process.stderr.fd)
      if (typeof output !== "string") throw new Error("expected string output")
      expect(output.split("\n")[0]).toBe(expectedError)
      expect(output).toContain("connect [console-url] [options]")
      expect(openSync).not.toHaveBeenCalled()
      expect(appendFileSync).not.toHaveBeenCalled()
      expect(readdirSync).not.toHaveBeenCalled()
    } finally {
      exit.mockRestore()
      process.argv = argv
      vi.unstubAllEnvs()
    }
  },
)

it.each(ALL_AGENT_IDS)(
  "connect --agent %s without its CLI says how to install it and exits 1",
  async (id) => {
    // Given no agent CLI on PATH or in the home folder
    vi.resetModules()
    vi.clearAllMocks()
    const argv = process.argv
    const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
      throw new Error(`exit ${status}`)
    })
    const home = mkdtempSync(join(tmpdir(), "connect-home-"))
    try {
      stubConnectEnv(home)
      process.argv = [
        ...argv.slice(0, 2),
        "connect",
        "--agent",
        agentFlag(id),
        "--no-open",
      ]

      // When
      await expect(import("../index.js")).rejects.toThrow("exit 1")

      // Then the advice is the only output, not a FATAL line or a log file
      const { label, cli } = AGENT_PRESETS[id]
      expect(vi.mocked(writeSync).mock.calls).toEqual([
        [
          process.stderr.fd,
          `Could not find ${label} (${cli}). Make sure its CLI is installed and available on PATH, then run connect again.\n`,
        ],
      ])
    } finally {
      exit.mockRestore()
      process.argv = argv
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  },
)

it("connect without --agent exits 130 when askForAgent is cancelled with ExitPromptError", async () => {
  // Given a TTY connect invocation whose prompt is cancelled via Ctrl+C
  vi.resetModules()
  vi.clearAllMocks()
  const argv = process.argv
  const stdinIsTTY = process.stdin.isTTY
  const stdoutIsTTY = process.stdout.isTTY
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
    throw new Error(`exit ${status}`)
  })
  const cancelError = Object.assign(new Error("User force closed the prompt"), {
    name: "ExitPromptError",
  })
  vi.doMock("../agent/chooseAgent.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../agent/chooseAgent.js")>()),
    askForAgent: vi.fn().mockRejectedValue(cancelError),
  }))
  try {
    stubConnectEnv()
    process.stdin.isTTY = true
    process.stdout.isTTY = true
    process.argv = [...argv.slice(0, 2), "connect", "--no-open"]

    // When
    await expect(import("../index.js")).rejects.toThrow("exit 130")

    // Then it reports cancellation without creating a log file
    expect(vi.mocked(writeSync).mock.calls).toEqual([
      [process.stderr.fd, "Connection cancelled.\n"],
    ])
    expect(openSync).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock("../agent/chooseAgent.js")
    process.stdin.isTTY = stdinIsTTY
    process.stdout.isTTY = stdoutIsTTY
    exit.mockRestore()
    process.argv = argv
    vi.unstubAllEnvs()
  }
})

it("connect without --agent rethrows non-cancel errors from askForAgent instead of exiting 130", async () => {
  // Given a TTY connect invocation whose prompt fails unexpectedly
  vi.resetModules()
  vi.clearAllMocks()
  const argv = process.argv
  const stdinIsTTY = process.stdin.isTTY
  const stdoutIsTTY = process.stdout.isTTY
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
    throw new Error(`exit ${status}`)
  })
  vi.doMock("../agent/chooseAgent.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../agent/chooseAgent.js")>()),
    askForAgent: vi.fn().mockRejectedValue(new Error("terminal read failed")),
  }))
  try {
    stubConnectEnv()
    process.stdin.isTTY = true
    process.stdout.isTTY = true
    process.argv = [...argv.slice(0, 2), "connect", "--no-open"]

    // When
    await expect(import("../index.js")).rejects.toThrow("terminal read failed")

    // Then it is not swallowed as a Ctrl+C exit 130 cancellation
    expect(exit).not.toHaveBeenCalled()
    expect(writeSync).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock("../agent/chooseAgent.js")
    process.stdin.isTTY = stdinIsTTY
    process.stdout.isTTY = stdoutIsTTY
    exit.mockRestore()
    process.argv = argv
    vi.unstubAllEnvs()
  }
})

describe("parsePort", () => {
  it("auto-allocates when unset or when MCP_BRIDGE_PORT is empty", () => {
    expect(parsePort(undefined)).toEqual({ auto: true })
    expect(parsePort("")).toEqual({ auto: true })
    expect(parsePort("", "MCP_BRIDGE_PORT")).toEqual({ auto: true })
  })

  it("rejects empty or blank --port", () => {
    expect(parsePort("", "--port")).toEqual({
      error: "--port must be an integer",
    })
    expect(parsePort("   ", "--port")).toEqual({
      error: "--port must be an integer",
    })
  })

  it("pins a valid 1-65535 integer", () => {
    expect(parsePort("9000")).toEqual({ pinned: 9000 })
    expect(parsePort("1")).toEqual({ pinned: 1 })
    expect(parsePort("65535")).toEqual({ pinned: 65535 })
  })

  it("errors on a non-integer", () => {
    expect("error" in parsePort("12ab")).toBe(true)
    expect("error" in parsePort("9000.5")).toBe(true)
    expect("error" in parsePort("-1")).toBe(true)
  })

  it("errors on out-of-range ports", () => {
    expect("error" in parsePort("0")).toBe(true)
    expect("error" in parsePort("70000")).toBe(true)
  })

  it("names the setting the value came from", () => {
    expect(parsePort("abc")).toEqual({
      error: "MCP_BRIDGE_PORT=abc must be an integer",
    })
    expect(parsePort("abc", "--port")).toEqual({
      error: "--port abc must be an integer",
    })
    expect(parsePort("70000", "--port")).toEqual({
      error: "--port 70000 is out of range",
    })
  })
})
