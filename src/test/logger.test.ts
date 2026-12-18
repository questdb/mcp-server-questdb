import { mkdtempSync, readFileSync, rmSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "../logger.js"

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: vi.fn(),
}))

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "questdb-log-level-"))
  vi.stubEnv("LOG_PATH", join(dir, "bridge.log"))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.mocked(writeSync).mockClear()
  rmSync(dir, { recursive: true, force: true })
})

describe("log level by distribution", () => {
  it.each([
    ["1", "DEBUG", "INFO"],
    ["1", "debug", "INFO"],
    ["1", "WARN", "WARN"],
    ["1", "ERROR", "ERROR"],
    [undefined, "DEBUG", "DEBUG"],
  ])("plugin=%s with LOG_LEVEL=%s uses %s", (plugin, requested, expected) => {
    vi.stubEnv("QUESTDB_CHATGPT_PLUGIN", plugin)
    vi.stubEnv("LOG_LEVEL", requested)
    expect(new Logger().getLevelName()).toBe(expected)
  })
})

it.each([
  [undefined, ["[INFO] paired", "[WARN] slow"]],
  ["WARN", ["[WARN] slow"]],
] as const)(
  "with stderrLevel=%s writes %j to stderr and every line to the log file",
  (stderrLevel, onStderr) => {
    const logger = new Logger(stderrLevel ? { stderrLevel } : undefined)
    logger.log("INFO", "paired")
    logger.log("WARN", "slow")
    const stderr = vi
      .mocked(writeSync)
      .mock.calls.filter(([fd]) => fd === process.stderr.fd)
      .map(([, line]) => String(line).replace(/^\S+ /, "").trimEnd())
    expect(stderr).toEqual(onStderr)
    expect(readFileSync(join(dir, "bridge.log"), "utf8")).toMatch(
      /\[INFO\] paired\n.*\[WARN\] slow\n$/,
    )
  },
)
