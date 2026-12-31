import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { expect, it, onTestFinished, vi } from "vitest"
import { runSetup } from "../setup/runSetup.js"

const answers = vi.hoisted((): Record<string, string> => ({}))
vi.mock("@inquirer/prompts", () => ({
  checkbox: () => Promise.resolve(["cursor"]),
}))
vi.mock("../setup/prompts.js", () => ({
  BACK: Symbol("back"),
  armFastEscape: () => undefined,
  text: (config: { message: string; default: string }) =>
    Promise.resolve(answers[config.message] ?? config.default),
  confirmBack: () => Promise.resolve(true),
}))

it.each([
  [
    {},
    ["CONSOLE_ORIGIN not set", "MCP_BRIDGE_PORT not set"],
    { LOG_LEVEL: "DEBUG" },
  ],
  [
    { MCP_BRIDGE_PORT: "9200" },
    ["CONSOLE_ORIGIN not set", "MCP_BRIDGE_PORT = 9200"],
    { LOG_LEVEL: "DEBUG", MCP_BRIDGE_PORT: "9200" },
  ],
  [
    { CONSOLE_ORIGIN: "http://127.0.0.1:9000" },
    ["CONSOLE_ORIGIN = http://127.0.0.1:9000", "MCP_BRIDGE_PORT not set"],
    { LOG_LEVEL: "DEBUG", CONSOLE_ORIGIN: "http://127.0.0.1:9000" },
  ],
])(
  "shows what becomes of an entry's variables before it writes them: %j",
  async (typed, lines, env) => {
    // Given an entry with variables that setup asks about, and one it does not
    const home = mkdtempSync(join(tmpdir(), "qdb-run-setup-"))
    const path = join(home, ".cursor", "mcp.json")
    mkdirSync(join(home, ".cursor"))
    const old = {
      CONSOLE_ORIGIN: "http://old",
      MCP_BRIDGE_PORT: "9123",
      LOG_LEVEL: "DEBUG",
    }
    const entry = { command: "npx", args: ["old"], env: old }
    writeFileSync(path, JSON.stringify({ mcpServers: { questdb: entry } }))
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("GROK_HOME", undefined)
    const isTTY = process.stdin.isTTY
    process.stdin.isTTY = true
    let shown = ""
    const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
      shown += String(s)
      return true
    })
    onTestFinished(() => {
      write.mockRestore()
      process.stdin.isTTY = isTTY
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    })
    for (const name of Object.keys(answers)) delete answers[name]
    Object.assign(answers, typed)

    // When the user goes through setup
    expect(await runSetup()).toBe(0)

    // Then the review names both answers and says that the rest stays
    const screen = stripVTControlCharacters(shown)
    const review = screen.slice(
      screen.indexOf("Review"),
      screen.indexOf("configured"),
    )
    for (const line of lines) expect(review).toContain(line)
    expect(review).toContain("Other variables in an existing entry stay.")
    expect(screen).toContain("Grok Build configured (updated)")

    // And the address to give to connect is named when none was typed
    expect(screen.includes("your browser's address bar")).toBe(
      !("CONSOLE_ORIGIN" in typed),
    )
    expect(screen).toContain(
      "CONSOLE_ORIGIN" in typed
        ? `connect ${typed.CONSOLE_ORIGIN} --agent grok`
        : "`connect` uses CONSOLE_ORIGIN or http://localhost:9000.",
    )
    expect(screen).not.toContain("config.toml")

    // And that is what is written
    const config = JSON.parse(readFileSync(path, "utf8")) as {
      mcpServers: { questdb: { env: unknown } }
    }
    expect(config.mcpServers.questdb.env).toEqual(env)
  },
)

it("prints a non-fatal advisory when ~/.grok/config.toml exists without editing it", async () => {
  // Given a Grok Build home that has config.toml alongside ~/.cursor/mcp.json
  const home = mkdtempSync(join(tmpdir(), "qdb-run-setup-grok-"))
  const grokDir = join(home, ".grok")
  mkdirSync(grokDir, { recursive: true })
  const tomlPath = join(grokDir, "config.toml")
  const originalToml = '[mcp_servers.questdb]\ncommand = "custom"\n'
  writeFileSync(tomlPath, originalToml)
  vi.stubEnv("HOME", home)
  vi.stubEnv("USERPROFILE", home)
  vi.stubEnv("GROK_HOME", undefined)
  const isTTY = process.stdin.isTTY
  process.stdin.isTTY = true
  let shown = ""
  const write = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    shown += String(s)
    return true
  })
  onTestFinished(() => {
    write.mockRestore()
    process.stdin.isTTY = isTTY
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })
  for (const name of Object.keys(answers)) delete answers[name]

  // When setup configures Grok Build
  expect(await runSetup()).toBe(0)

  // Then it writes ~/.cursor/mcp.json, leaves config.toml untouched, and prints the precedence note
  const screen = stripVTControlCharacters(shown)
  expect(screen).toContain("Grok Build configured")
  expect(screen).toContain(tomlPath)
  expect(screen).toContain("was not edited")
  expect(readFileSync(tomlPath, "utf8")).toBe(originalToml)
})
