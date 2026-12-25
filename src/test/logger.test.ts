import {
  chmodSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "../logger.js"

const { realFs } = vi.hoisted(() => ({
  realFs: {} as {
    -readonly [K in
      | "chmodSync"
      | "fchmodSync"
      | "fstatSync"
      | "lstatSync"]: (typeof import("node:fs"))[K]
  },
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  realFs.chmodSync = actual.chmodSync
  realFs.fchmodSync = actual.fchmodSync
  realFs.fstatSync = actual.fstatSync
  realFs.lstatSync = actual.lstatSync
  return {
    ...actual,
    chmodSync: vi.fn(actual.chmodSync),
    fchmodSync: vi.fn(actual.fchmodSync),
    fstatSync: vi.fn(actual.fstatSync),
    lstatSync: vi.fn(actual.lstatSync),
    writeSync: vi.fn(),
  }
})

const stderrLines = (): string[] =>
  vi
    .mocked(writeSync)
    .mock.calls.filter(([fd]) => fd === process.stderr.fd)
    .map(([, line]) => String(line).replace(/^\S+ /, "").trimEnd())

const withUid = (stats: Stats, uid: number): Stats =>
  Object.assign(
    Object.create(Object.getPrototypeOf(stats) as object) as Stats,
    stats,
    { uid },
  )

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "questdb-log-level-"))
  vi.stubEnv("QUESTDB_MCP_SERVER_HOME", join(dir, "home"))
  vi.stubEnv("LOG_PATH", join(dir, "bridge.log"))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.mocked(chmodSync).mockReset().mockImplementation(realFs.chmodSync)
  vi.mocked(fchmodSync).mockReset().mockImplementation(realFs.fchmodSync)
  vi.mocked(fstatSync).mockReset().mockImplementation(realFs.fstatSync)
  vi.mocked(lstatSync).mockReset().mockImplementation(realFs.lstatSync)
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
    expect(stderrLines()).toEqual(onStderr)
    expect(readFileSync(join(dir, "bridge.log"), "utf8")).toMatch(
      /\[INFO\] paired\n.*\[WARN\] slow\n$/,
    )
  },
)

it.each([
  ["linux", "/dev/null"],
  ["win32", "NUL"],
] as const)(
  "on %s writes no log file for LOG_PATH=%s and keeps the stderr level",
  (platform, path) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform)
    vi.stubEnv("LOG_PATH", path)
    const logger = new Logger({ stderrLevel: "WARN" })
    logger.log("INFO", "paired")
    logger.log("WARN", "slow")
    expect(logger.getFilePath()).toBeNull()
    expect(readdirSync(dir)).toEqual([])
    expect(stderrLines()).toEqual(["[WARN] slow"])
  },
)

it.skipIf(process.platform === "win32")(
  "creates log directories with 0o700 and log files with 0o600",
  () => {
    // Given a nested log directory that does not exist yet and a pre-existing loose file
    const nestedDir = join(dir, "restricted")
    const logFile = join(nestedDir, "bridge.log")
    vi.stubEnv("LOG_PATH", logFile)

    // When the logger initializes and writes a log entry
    const logger = new Logger()
    logger.log("INFO", "started")

    // Then the created directory is 0o700 and the log file is 0o600
    expect(statSync(nestedDir).mode & 0o777).toBe(0o700)
    expect(statSync(logFile).mode & 0o777).toBe(0o600)

    // And a pre-existing world-readable log file is tightened to 0o600
    const existing = join(dir, "existing.log")
    writeFileSync(existing, "")
    chmodSync(existing, 0o644)
    vi.stubEnv("LOG_PATH", existing)
    new Logger()
    expect(statSync(existing).mode & 0o777).toBe(0o600)
  },
)

it("stores default logs under bridgeHome/logs and tightens a loose default directory", () => {
  // Given no LOG_PATH override
  vi.stubEnv("LOG_PATH", "")
  const expectedLogsDir = join(dir, "home", "logs")

  // When a logger initializes and writes a line
  const logger = new Logger()
  logger.log("INFO", "default-dir")

  // Then the file lives under bridgeHome()/logs
  const filePath = logger.getFilePath()
  expect(filePath).not.toBeNull()
  expect(dirname(filePath!)).toBe(expectedLogsDir)
  expect(readFileSync(filePath!, "utf8")).toContain("[INFO] default-dir")

  if (process.platform !== "win32") {
    expect(lstatSync(expectedLogsDir).mode & 0o777).toBe(0o700)
    expect(lstatSync(filePath!).mode & 0o777).toBe(0o600)

    // And a pre-existing loose default log directory is tightened back to 0o700
    chmodSync(expectedLogsDir, 0o755)
    const second = new Logger()
    expect(second.getFilePath()).not.toBeNull()
    expect(lstatSync(expectedLogsDir).mode & 0o777).toBe(0o700)
  }
})

describe.skipIf(process.platform === "win32")(
  "POSIX fail-closed logging",
  () => {
    it("disables file logging and skips pruning when the default log dir is a symlink", () => {
      // Given a symlink at bridgeHome()/logs pointing to a separate folder with 12 .log files
      vi.stubEnv("LOG_PATH", "")
      const targetDir = join(dir, "target")
      mkdirSync(targetDir)
      chmodSync(targetDir, 0o755)
      for (let i = 0; i < 12; i++) {
        writeFileSync(join(targetDir, `old-${i}.log`), `entry-${i}\n`)
      }
      mkdirSync(join(dir, "home"), { recursive: true })
      symlinkSync(targetDir, join(dir, "home", "logs"))

      // When the logger initializes and logs
      const logger = new Logger({ stderrLevel: "WARN" })
      logger.log("INFO", "stderr-only")

      // Then file logging is disabled, stderr gets the error and line, and targetDir is untouched
      expect(logger.getFilePath()).toBeNull()
      expect(statSync(targetDir).mode & 0o777).toBe(0o755)
      expect(readdirSync(targetDir)).toHaveLength(12)
      expect(stderrLines()).toEqual([
        expect.stringContaining("[ERROR] log file disabled"),
        "[INFO] stderr-only",
      ])
    })

    it("disables file logging and skips chmod and pruning for a foreign-owned default log dir", () => {
      // Given a default log dir whose lstat reports a different uid
      vi.stubEnv("LOG_PATH", "")
      const logsDir = join(dir, "home", "logs")
      mkdirSync(logsDir, { recursive: true })
      chmodSync(logsDir, 0o755)
      for (let i = 0; i < 12; i++) {
        writeFileSync(join(logsDir, `old-${i}.log`), `entry-${i}\n`)
      }
      const realStats = realFs.lstatSync(logsDir)
      const foreignUid = (process.getuid?.() ?? 0) + 1
      vi.mocked(chmodSync).mockClear()
      vi.mocked(lstatSync).mockImplementationOnce(() =>
        withUid(realStats, foreignUid),
      )

      // When the logger initializes
      const logger = new Logger()

      // Then file logging is disabled without chmod or pruning
      expect(logger.getFilePath()).toBeNull()
      expect(chmodSync).not.toHaveBeenCalled()
      expect(statSync(logsDir).mode & 0o777).toBe(0o755)
      expect(readdirSync(logsDir)).toHaveLength(12)
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("not owned by the current user"),
      )
    })

    it("disables file logging when default log dir permissions cannot be locked to 0o700", () => {
      // Given a loose default log dir where chmodSync leaves permissions unchanged
      vi.stubEnv("LOG_PATH", "")
      const logsDir = join(dir, "home", "logs")
      mkdirSync(logsDir, { recursive: true })
      chmodSync(logsDir, 0o755)
      vi.mocked(chmodSync).mockImplementationOnce(() => undefined)

      // When the logger initializes
      const logger = new Logger()

      // Then it fails closed instead of writing to the loose directory
      expect(logger.getFilePath()).toBeNull()
      expect(readdirSync(logsDir)).toEqual([])
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("permissions could not be locked to 0700"),
      )
    })

    it("refuses symlink log files on init and disables logging on post-init symlink replacement", () => {
      // Given a LOG_PATH pointing to a symlink over a regular file
      const target = join(dir, "target.txt")
      writeFileSync(target, "untouched")
      const link = join(dir, "link.log")
      symlinkSync(target, link)
      vi.stubEnv("LOG_PATH", link)

      // When the logger initializes and logs
      const logger = new Logger()
      logger.log("INFO", "via-fallback")

      // Then the symlink target is untouched and logging falls back to bridgeHome()/logs
      expect(readFileSync(target, "utf8")).toBe("untouched")
      expect(logger.getFilePath()).not.toBe(link)
      expect(dirname(logger.getFilePath()!)).toBe(join(dir, "home", "logs"))
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("[WARN] log file fallback"),
      )

      // And replacing an active log file with a symlink disables file logging without touching target
      const livePath = join(dir, "live.log")
      vi.stubEnv("LOG_PATH", livePath)
      vi.mocked(writeSync).mockClear()
      const live = new Logger({ stderrLevel: "WARN" })
      expect(live.getFilePath()).toBe(livePath)
      unlinkSync(livePath)
      symlinkSync(target, livePath)

      live.log("INFO", "after-replace")
      expect(readFileSync(target, "utf8")).toBe("untouched")
      expect(live.getFilePath()).toBeNull()
      expect(stderrLines()).toEqual([
        expect.stringContaining(`log file ${livePath} write failed`),
        "[INFO] after-replace",
      ])
    })

    it("refuses foreign-owned or non-tightenable log files without modifying them", () => {
      // Given an existing loose regular file at LOG_PATH
      const existing = join(dir, "existing.log")
      writeFileSync(existing, "keep")
      chmodSync(existing, 0o644)
      vi.stubEnv("LOG_PATH", existing)

      // When fstatSync reports a foreign uid on the opened fd
      const foreignUid = (process.getuid?.() ?? 0) + 1
      vi.mocked(fchmodSync).mockClear()
      vi.mocked(fstatSync).mockImplementationOnce((fd) =>
        withUid(realFs.fstatSync(fd), foreignUid),
      )
      const logger = new Logger()
      logger.log("INFO", "fallback")

      // Then the foreign file is neither chmod'd nor written to
      expect(fchmodSync).not.toHaveBeenCalled()
      expect(readFileSync(existing, "utf8")).toBe("keep")
      expect(statSync(existing).mode & 0o777).toBe(0o644)
      expect(logger.getFilePath()).not.toBe(existing)

      // And if fchmodSync fails to tighten mode to 0o600, the file is also rejected
      vi.mocked(fchmodSync).mockImplementationOnce(() => undefined)
      const second = new Logger()
      expect(second.getFilePath()).not.toBe(existing)
      expect(readFileSync(existing, "utf8")).toBe("keep")
    })

    it("prunes only owned regular .log files beyond the limit and leaves symlinks untouched", () => {
      // Given a verified default log directory with 12 older regular logs, a .log symlink, and a non-log file
      vi.stubEnv("LOG_PATH", "")
      const logsDir = join(dir, "home", "logs")
      mkdirSync(logsDir, { recursive: true, mode: 0o700 })
      const baseTime = Date.now() / 1000 - 1_000
      for (let i = 0; i < 12; i++) {
        const file = join(logsDir, `old-${String(i).padStart(2, "0")}.log`)
        writeFileSync(file, `log-${i}\n`)
        utimesSync(file, baseTime + i, baseTime + i)
      }
      const outside = join(dir, "outside.txt")
      writeFileSync(outside, "safe")
      symlinkSync(outside, join(logsDir, "alias.log"))
      writeFileSync(join(logsDir, "notes.txt"), "keep")

      // When a new logger initializes in the default log directory
      const logger = new Logger()

      // Then the 3 oldest regular .log files are pruned while 10 newest regular logs, the symlink, and notes.txt remain
      const remaining = readdirSync(logsDir)
      expect(remaining).toContain("alias.log")
      expect(remaining).toContain("notes.txt")
      expect(readFileSync(outside, "utf8")).toBe("safe")
      expect(remaining).not.toContain("old-00.log")
      expect(remaining).not.toContain("old-01.log")
      expect(remaining).not.toContain("old-02.log")
      expect(remaining).toContain("old-03.log")
      expect(remaining).toContain("old-11.log")
      const regularLogs = remaining.filter((name) => {
        const st = realFs.lstatSync(join(logsDir, name))
        return name.endsWith(".log") && !st.isSymbolicLink() && st.isFile()
      })
      expect(regularLogs).toHaveLength(10)
      expect(logger.getFilePath()).not.toBeNull()
      expect(remaining).toContain(basename(logger.getFilePath()!))
    })
  },
)
