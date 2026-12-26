import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  codexNotFoundError,
  findSetupCodex,
  getCodexServer,
  isCodexNotFound,
  isWindowsCommandNotFound,
  putCodexServer,
  sameCodexEntry,
  stringEnv,
  winQuote,
  type ExecFn,
  type ExecResult,
} from "../setup/codexCli.js"

const fakeExec = (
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

// The exact shape codex 0.137 prints for `mcp get questdb --json`.
const GET_JSON = JSON.stringify({
  name: "questdb",
  enabled: true,
  disabled_reason: null,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@questdb/mcp-bridge@0.1.0"],
    env: { CONSOLE_ORIGIN: "http://x" },
    env_vars: [],
    cwd: null,
  },
  startup_timeout_sec: null,
})

describe("getCodexServer", () => {
  it("parses command, args, env, and keeps the transport text for reporting", async () => {
    const { exec, calls } = fakeExec([
      { code: 0, stdout: GET_JSON, stderr: "" },
    ])
    const server = await getCodexServer("questdb", exec)
    expect(calls[0]).toEqual(["mcp", "get", "questdb", "--json"])
    expect(server).not.toBeNull()
    expect(server?.command).toBe("npx")
    expect(server?.args).toEqual(["-y", "@questdb/mcp-bridge@0.1.0"])
    expect(server?.env).toEqual({ CONSOLE_ORIGIN: "http://x" })
    expect(server?.text).toContain("@questdb/mcp-bridge@0.1.0")
  })

  it("returns null for codex's missing-server error", async () => {
    const { exec } = fakeExec([
      {
        code: 1,
        stdout: "",
        stderr: "Error: No MCP server named 'questdb' found.\n",
      },
    ])
    expect(await getCodexServer("questdb", exec)).toBeNull()
  })

  it("throws on any other nonzero exit, quoting codex's first error line", async () => {
    const { exec } = fakeExec([
      {
        code: 1,
        stdout: "",
        stderr:
          "Error: failed to load configuration\n\nCaused by:\n  bad toml\n",
      },
    ])
    await expect(getCodexServer("questdb", exec)).rejects.toThrow(
      "failed to load configuration",
    )
  })

  it("throws on unparseable output (a codex too old for --json)", async () => {
    const { exec } = fakeExec([
      { code: 0, stdout: "questdb\n  command: npx\n", stderr: "" },
    ])
    await expect(getCodexServer("questdb", exec)).rejects.toThrow(
      "update codex",
    )
  })
})

describe("putCodexServer", () => {
  it("builds the add argv: env flags, then `--`, then the launch command", async () => {
    const { exec, calls } = fakeExec([
      { code: 0, stdout: "Added\n", stderr: "" },
    ])
    await putCodexServer(
      "questdb",
      {
        command: "npx",
        args: ["-y", "@questdb/mcp-bridge@0.2.0"],
        env: { CONSOLE_ORIGIN: "http://x", MCP_BRIDGE_PORT: "9123" },
      },
      exec,
    )
    expect(calls[0]).toEqual([
      "mcp",
      "add",
      "questdb",
      "--env",
      "CONSOLE_ORIGIN=http://x",
      "--env",
      "MCP_BRIDGE_PORT=9123",
      "--",
      "npx",
      "-y",
      "@questdb/mcp-bridge@0.2.0",
    ])
  })

  it("omits env flags when the entry has no env", async () => {
    const { exec, calls } = fakeExec([
      { code: 0, stdout: "Added\n", stderr: "" },
    ])
    await putCodexServer(
      "questdb",
      { command: "npx", args: ["-y", "@questdb/mcp-bridge@0.2.0"] },
      exec,
    )
    expect(calls[0]).toEqual([
      "mcp",
      "add",
      "questdb",
      "--",
      "npx",
      "-y",
      "@questdb/mcp-bridge@0.2.0",
    ])
  })

  it("throws when codex refuses the add", async () => {
    const { exec } = fakeExec([
      { code: 1, stdout: "", stderr: "Error: invalid server name\n" },
    ])
    await expect(
      putCodexServer("questdb", { command: "npx", args: [] }, exec),
    ).rejects.toThrow("codex mcp add")
  })
})

describe("isCodexNotFound", () => {
  it("recognizes the marker error by code, not message", () => {
    expect(isCodexNotFound(codexNotFoundError())).toBe(true)
    expect(isCodexNotFound(new Error("codex CLI not found on PATH"))).toBe(
      false,
    )
    expect(isCodexNotFound(null)).toBe(false)
  })
})

describe("isWindowsCommandNotFound", () => {
  it("recognizes cmd.exe's missing-command exit and message on every CI OS", () => {
    expect(isWindowsCommandNotFound(9009, "", "win32")).toBe(true)
    expect(
      isWindowsCommandNotFound(
        1,
        "'codex' is not recognized as an internal or external command",
        "win32",
      ),
    ).toBe(true)
  })

  it("does not reinterpret ordinary failures or non-Windows exits", () => {
    expect(isWindowsCommandNotFound(1, "invalid config", "win32")).toBe(false)
    expect(isWindowsCommandNotFound(9009, "", "linux")).toBe(false)
  })
})

describe("winQuote", () => {
  it("doubles percent signs so cmd.exe does not expand env references", () => {
    expect(winQuote("LOG_PATH=%TEMP%\\bridge.log")).toBe(
      '"LOG_PATH=%%TEMP%%\\bridge.log"',
    )
  })

  it("quotes paths containing parentheses", () => {
    expect(winQuote("C:\\QuestDB(test)\\mcp-server-questdb-0.4.0.mjs")).toBe(
      '"C:\\QuestDB(test)\\mcp-server-questdb-0.4.0.mjs"',
    )
  })

  it("leaves simple args unquoted", () => {
    expect(winQuote("questdb")).toBe("questdb")
    expect(winQuote("C:\\QuestDB\\mcp-server-questdb-0.4.0.mjs")).toBe(
      "C:\\QuestDB\\mcp-server-questdb-0.4.0.mjs",
    )
  })

  it("quotes arguments containing cmd.exe batch separators", () => {
    expect(winQuote("CONSOLE_ORIGIN=http://127.0.0.1:9000")).toBe(
      '"CONSOLE_ORIGIN=http://127.0.0.1:9000"',
    )
    expect(winQuote("a,b;c")).toBe('"a,b;c"')
  })

  it.each([
    ["LF", "line1\nline2"],
    ["CR", "line1\rline2"],
    ["NUL", "a\0b"],
    ["literal quote", 'a"b'],
    ["backslash-quote", 'a\\"b'],
    ["leading uneven quote", '"a'],
    ["trailing uneven quote", 'a"'],
  ])("rejects %s that cmd.exe cannot quote safely", (_label, value) => {
    expect(() => winQuote(value)).toThrow()
  })
})

describe("sameCodexEntry", () => {
  const existing = {
    command: "npx",
    args: ["-y", "@questdb/mcp-bridge@0.2.0"],
    env: { CONSOLE_ORIGIN: "http://x" },
    enabled: true,
    settings: [],
    text: "",
  }

  it("matches an identical launch spec", () => {
    expect(
      sameCodexEntry(existing, {
        command: "npx",
        args: ["-y", "@questdb/mcp-bridge@0.2.0"],
        env: { CONSOLE_ORIGIN: "http://x" },
      }),
    ).toBe(true)
  })

  it("treats missing env and empty env as equal", () => {
    expect(
      sameCodexEntry(
        { ...existing, env: undefined },
        { command: "npx", args: ["-y", "@questdb/mcp-bridge@0.2.0"] },
      ),
    ).toBe(true)
  })

  it.each([
    [
      "different spec",
      {
        command: "npx",
        args: ["-y", "@questdb/mcp-bridge@0.1.0"],
        env: { CONSOLE_ORIGIN: "http://x" },
      },
    ],
    [
      "different command",
      {
        command: "node",
        args: ["-y", "@questdb/mcp-bridge@0.2.0"],
        env: { CONSOLE_ORIGIN: "http://x" },
      },
    ],
    [
      "different env",
      {
        command: "npx",
        args: ["-y", "@questdb/mcp-bridge@0.2.0"],
        env: { CONSOLE_ORIGIN: "http://y" },
      },
    ],
    [
      "missing env",
      { command: "npx", args: ["-y", "@questdb/mcp-bridge@0.2.0"] },
    ],
  ])("rejects a %s", (_label, entry) => {
    expect(sameCodexEntry(existing, entry)).toBe(false)
  })
})

describe("stringEnv", () => {
  it("keeps strings and coerces scalars, dropping everything else", () => {
    expect(
      stringEnv({ A: "x", B: 9, C: true, D: null, E: { a: 1 }, F: [1] }),
    ).toEqual({ A: "x", B: "9", C: "true" })
  })

  it("returns undefined for empty or non-object input", () => {
    expect(stringEnv({})).toBeUndefined()
    expect(stringEnv(null)).toBeUndefined()
    expect(stringEnv("env")).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("findSetupCodex", () => {
  const touchExecutable = (path: string): string => {
    writeFileSync(path, "", { mode: 0o755 })
    return path
  }

  it("returns undefined when PATH is empty without resolving cwd or home fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-codex-path-"))
    const cwd = join(root, "cwd")
    const home = join(root, "home")
    const overrideDir = join(root, "override")
    try {
      mkdirSync(cwd, { recursive: true })
      mkdirSync(join(home, ".local", "bin"), { recursive: true })
      mkdirSync(overrideDir, { recursive: true })
      touchExecutable(join(cwd, "codex"))
      const homeCli = touchExecutable(join(home, ".local", "bin", "codex"))
      const overrideCli = touchExecutable(join(overrideDir, "codex"))

      expect(findSetupCodex({ PATH: "" }, cwd, home)).toBeUndefined()
      expect(
        findSetupCodex({ PATH: "", CODEX_PATH: overrideCli }, cwd, home),
      ).toBe(overrideCli)
      expect(findSetupCodex({}, cwd, home)).toBe(homeCli)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("ignores empty PATH segments instead of mapping them to cwd", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-codex-path-"))
    const cwd = join(root, "cwd")
    const home = join(root, "home")
    const emptyDir = join(root, "empty")
    const binDir = join(root, "bin")
    try {
      mkdirSync(cwd, { recursive: true })
      mkdirSync(home, { recursive: true })
      mkdirSync(emptyDir, { recursive: true })
      mkdirSync(binDir, { recursive: true })
      touchExecutable(join(cwd, "codex"))
      const binCli = touchExecutable(join(binDir, "codex"))

      for (const pathValue of [
        delimiter,
        `${delimiter}${emptyDir}`,
        `${emptyDir}${delimiter}`,
        `${emptyDir}${delimiter}${delimiter}${emptyDir}`,
      ]) {
        expect(findSetupCodex({ PATH: pathValue }, cwd, home)).toBeUndefined()
      }
      expect(findSetupCodex({ PATH: `${delimiter}${binDir}` }, cwd, home)).toBe(
        binCli,
      )
      expect(findSetupCodex({ PATH: `${binDir}${delimiter}` }, cwd, home)).toBe(
        binCli,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("preserves non-empty relative PATH directories in PATH order", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-codex-path-"))
    const cwd = join(root, "cwd")
    const relBin = join(cwd, "tools")
    const otherBin = join(root, "other")
    const home = join(root, "home")
    try {
      mkdirSync(relBin, { recursive: true })
      mkdirSync(otherBin, { recursive: true })
      mkdirSync(home, { recursive: true })
      const relCli = touchExecutable(join(relBin, "codex"))
      touchExecutable(join(otherBin, "codex"))

      expect(
        findSetupCodex({ PATH: `tools${delimiter}${otherBin}` }, cwd, home),
      ).toBe(relCli)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["a quoted entry", (dir: string) => `C:\\Windows;"${dir}"`, true],
    ["a relative entry", () => "tools;bin", false],
    ["an empty PATH", () => "", false],
  ] as const)("looks up %s on Windows", async (_label, pathOf, found) => {
    // Given codex.cmd in a folder whose name holds the PATH separator
    const root = mkdtempSync(join(tmpdir(), "qdb-codex-path-"))
    const bin = join(root, "bin;1")
    const platform = vi.spyOn(process, "platform", "get")
    try {
      for (const dir of [bin, join(root, "tools"), join(root, "npm")])
        mkdirSync(dir)
      const cli = touchExecutable(join(bin, "codex.cmd"))
      touchExecutable(join(root, "tools", "codex.cmd"))

      // When setup or upgrade looks for Codex on Windows
      platform.mockReturnValue("win32")
      vi.resetModules()
      const windows = await import("../setup/codexCli.js")
      const env = { PATH: pathOf(bin), APPDATA: root }
      if (env.PATH === "") touchExecutable(join(root, "npm", "codex.cmd"))

      // Then quotes are not part of the folder, and nothing under the current
      // folder runs
      expect(windows.findSetupCodex(env, root, root)).toBe(
        found ? cli : undefined,
      )
    } finally {
      platform.mockRestore()
      vi.resetModules()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
