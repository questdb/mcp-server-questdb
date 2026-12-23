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
  process.argv = [...argv.slice(0, 2), "connect", arg]
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
    throw new Error(`exit ${status}`)
  })
  try {
    // When
    await expect(import("../index.js")).rejects.toThrow(`exit ${code}`)

    // Then
    expect(writeSync).toHaveBeenCalledWith(
      fd,
      expect.stringContaining("connect [console-url] [options]"),
    )
    expect(openSync).not.toHaveBeenCalled()
    expect(appendFileSync).not.toHaveBeenCalled()
    expect(readdirSync).not.toHaveBeenCalled()
  } finally {
    exit.mockRestore()
    process.argv = argv
  }
})

it.each([
  ["--workspace", ""],
  ["--port", ""],
  ["--agent-name", ""],
])("connect %s %j exits 2 without logging", async (flag, value) => {
  // Given
  vi.resetModules()
  vi.clearAllMocks()
  const argv = process.argv
  process.argv = [...argv.slice(0, 2), "connect", flag, value]
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
    throw new Error(`exit ${status}`)
  })
  try {
    // When
    await expect(import("../index.js")).rejects.toThrow("exit 2")

    // Then
    expect(writeSync).toHaveBeenCalledWith(
      process.stderr.fd,
      expect.stringContaining(flag),
    )
    expect(openSync).not.toHaveBeenCalled()
    expect(appendFileSync).not.toHaveBeenCalled()
    expect(readdirSync).not.toHaveBeenCalled()
  } finally {
    exit.mockRestore()
    process.argv = argv
  }
})

it.each(ALL_AGENT_IDS)(
  "connect --agent %s without its CLI says how to install it and exits 1",
  async (id) => {
    // Given no agent CLI on PATH or in the home folder
    vi.resetModules()
    vi.clearAllMocks()
    const home = mkdtempSync(join(tmpdir(), "connect-home-"))
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("PATH", "")
    vi.stubEnv("APPDATA", "")
    vi.stubEnv("MCP_BRIDGE_PORT", "")
    for (const name of ["CLAUDE_CODE_EXECUTABLE", "CODEX_PATH"])
      vi.stubEnv(name, "")
    const argv = process.argv
    process.argv = [
      ...argv.slice(0, 2),
      "connect",
      "--agent",
      agentFlag(id),
      "--no-open",
    ]
    const exit = vi.spyOn(process, "exit").mockImplementation((status) => {
      throw new Error(`exit ${status}`)
    })
    try {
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
