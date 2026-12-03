import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "../logger.js"

describe("log level by distribution", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "questdb-log-level-"))
    vi.stubEnv("LOG_PATH", join(dir, "bridge.log"))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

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
