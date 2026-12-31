import { execFileSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Logger } from "../logger.js"

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: vi.fn(),
}))

const stderrLines = (): string[] =>
  vi
    .mocked(writeSync)
    .mock.calls.filter(([fd]) => fd === process.stderr.fd)
    .map(([, line]) => String(line).replace(/^\S+ /, "").trimEnd())

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "questdb-log-level-"))
  vi.stubEnv("QUESTDB_MCP_SERVER_HOME", join(dir, "home"))
  vi.stubEnv("LOG_PATH", join(dir, "bridge.log"))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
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

it("redacts registered secret tokens in raw and URL-encoded forms across stderr and log file", () => {
  // Given a logger with active raw and URL-encodable secret tokens
  const logger = new Logger()
  const rawToken = "digitfreetoken"
  const encodedToken = "ab+cd/ef=="
  logger.addSecret(rawToken)
  logger.addSecret(encodedToken)

  // When log lines include those tokens directly or URL-encoded
  logger.log(
    "WARN",
    `failed with ${rawToken} and ${encodeURIComponent(encodedToken)} and ${encodeURIComponent(encodedToken).toLowerCase()}`,
  )

  // Then both stderr and the log file redact every variant
  const expected =
    "[WARN] failed with [redacted] and [redacted] and [redacted]"
  expect(stderrLines()).toEqual([expected])
  const fileText = readFileSync(join(dir, "bridge.log"), "utf8")
  expect(fileText).toContain(expected)
  expect(fileText).not.toContain(rawToken)
  expect(fileText).not.toContain(encodedToken)
  expect(fileText).not.toContain(encodeURIComponent(encodedToken))
})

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

    it("prunes only regular .log files beyond the limit and leaves symlinks untouched", () => {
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
        const st = lstatSync(join(logsDir, name))
        return name.endsWith(".log") && !st.isSymbolicLink() && st.isFile()
      })
      expect(regularLogs).toHaveLength(10)
      expect(logger.getFilePath()).not.toBeNull()
      expect(remaining).toContain(basename(logger.getFilePath()!))
    })

    it("rejects a symlink LOG_PATH at startup and falls back to bridgeHome/logs", () => {
      // Given a LOG_PATH symlink pointing to a loose regular file
      const target = join(dir, "target.txt")
      writeFileSync(target, "untouched")
      chmodSync(target, 0o644)
      const link = join(dir, "link.log")
      symlinkSync(target, link)
      vi.stubEnv("LOG_PATH", link)

      // When the logger initializes and writes a log entry
      const logger = new Logger()
      logger.log("INFO", "via-fallback")

      // Then target content and mode stay unchanged and logging falls back to bridgeHome/logs
      expect(readFileSync(target, "utf8")).toBe("untouched")
      expect(statSync(target).mode & 0o777).toBe(0o644)
      const fallbackPath = logger.getFilePath()
      expect(fallbackPath).not.toBeNull()
      expect(fallbackPath).not.toBe(link)
      expect(dirname(fallbackPath!)).toBe(join(dir, "home", "logs"))
      expect(readFileSync(fallbackPath!, "utf8")).toContain(
        "[INFO] via-fallback",
      )
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("[WARN] log file fallback"),
      )
    })

    it("disables file logging when a live LOG_PATH is replaced with a symlink", () => {
      // Given an active logger whose log file is replaced with a symlink to a loose target file
      const target = join(dir, "target.txt")
      writeFileSync(target, "untouched")
      chmodSync(target, 0o644)
      const livePath = join(dir, "live.log")
      vi.stubEnv("LOG_PATH", livePath)
      const logger = new Logger({ stderrLevel: "WARN" })
      expect(logger.getFilePath()).toBe(livePath)
      unlinkSync(livePath)
      symlinkSync(target, livePath)

      // When the logger writes a new entry
      logger.log("INFO", "after-replace")

      // Then file logging disables to stderr without writing to or chmodding the target
      expect(readFileSync(target, "utf8")).toBe("untouched")
      expect(statSync(target).mode & 0o777).toBe(0o644)
      expect(logger.getFilePath()).toBeNull()
      expect(stderrLines()).toEqual([
        expect.stringContaining(`log file ${livePath} write failed`),
        "[INFO] after-replace",
      ])
    })

    it("rejects a hard-linked LOG_PATH at startup without writing to or chmodding the target", () => {
      // Given a LOG_PATH hard link pointing to a loose regular file
      const target = join(dir, "target.txt")
      writeFileSync(target, "untouched")
      chmodSync(target, 0o644)
      const hardLink = join(dir, "hardlink.log")
      linkSync(target, hardLink)
      vi.stubEnv("LOG_PATH", hardLink)

      // When the logger initializes and writes a log entry
      const logger = new Logger()
      logger.log("INFO", "via-hardlink-fallback")

      // Then target content and mode stay unchanged and logging falls back to bridgeHome/logs
      expect(readFileSync(target, "utf8")).toBe("untouched")
      expect(statSync(target).mode & 0o777).toBe(0o644)
      const fallbackPath = logger.getFilePath()
      expect(fallbackPath).not.toBeNull()
      expect(fallbackPath).not.toBe(hardLink)
      expect(dirname(fallbackPath!)).toBe(join(dir, "home", "logs"))
      expect(readFileSync(fallbackPath!, "utf8")).toContain(
        "[INFO] via-hardlink-fallback",
      )
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("must not be a hard link"),
      )
    })

    it("rejects a FIFO LOG_PATH without blocking and refuses non-regular files", () => {
      // Given a loose POSIX FIFO at LOG_PATH
      const fifo = join(dir, "events.fifo")
      execFileSync("mkfifo", [fifo])
      chmodSync(fifo, 0o644)
      vi.stubEnv("LOG_PATH", fifo)

      // When the logger initializes with no FIFO reader
      const withoutReader = new Logger()

      // Then O_NONBLOCK prevents blocking and logging falls back without changing FIFO permissions
      const fallbackNoReader = withoutReader.getFilePath()
      expect(fallbackNoReader).not.toBeNull()
      expect(fallbackNoReader).not.toBe(fifo)
      expect(dirname(fallbackNoReader!)).toBe(join(dir, "home", "logs"))
      expect(statSync(fifo).mode & 0o777).toBe(0o644)
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("[WARN] log file fallback"),
      )
      expect(stderrLines()).toContainEqual(expect.stringContaining("ENXIO"))

      // And when a reader holds the FIFO open so openSync succeeds, fstat rejects the non-regular file
      const readerFd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
      try {
        vi.mocked(writeSync).mockClear()
        const withReader = new Logger()
        withReader.log("INFO", "after-fifo")

        const fallbackWithReader = withReader.getFilePath()
        expect(fallbackWithReader).not.toBeNull()
        expect(fallbackWithReader).not.toBe(fifo)
        expect(dirname(fallbackWithReader!)).toBe(join(dir, "home", "logs"))
        expect(readFileSync(fallbackWithReader!, "utf8")).toContain(
          "[INFO] after-fifo",
        )
        expect(statSync(fifo).mode & 0o777).toBe(0o644)
        expect(readSync(readerFd, Buffer.alloc(64), 0, 64, null)).toBe(0)
        expect(stderrLines()).toContainEqual(
          expect.stringContaining("is not a regular file"),
        )
      } finally {
        closeSync(readerFd)
      }
    })

    it("rejects foreign-owned LOG_PATH files and default log directories without changing permissions", () => {
      // Given a loose regular LOG_PATH file whose owner uid does not match process.getuid()
      const existing = join(dir, "foreign.log")
      writeFileSync(existing, "keep")
      chmodSync(existing, 0o644)
      vi.stubEnv("LOG_PATH", existing)
      const foreignUid = (process.getuid?.() ?? 0) + 1
      const getuid = vi.spyOn(process, "getuid")
      getuid.mockReturnValueOnce(foreignUid)

      // When the logger initializes and logs
      const fallback = new Logger()
      fallback.log("INFO", "via-fallback")

      // Then the foreign file is neither chmodded nor written to, and logging falls back to bridgeHome/logs
      expect(statSync(existing).mode & 0o777).toBe(0o644)
      expect(readFileSync(existing, "utf8")).toBe("keep")
      const fallbackPath = fallback.getFilePath()
      expect(fallbackPath).not.toBeNull()
      expect(fallbackPath).not.toBe(existing)
      expect(dirname(fallbackPath!)).toBe(join(dir, "home", "logs"))
      expect(readFileSync(fallbackPath!, "utf8")).toContain(
        "[INFO] via-fallback",
      )
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("not owned by the current user"),
      )

      // And a foreign-owned loose default log directory disables file logging without chmod
      const foreignHome = join(dir, "foreign-home")
      const foreignLogsDir = join(foreignHome, "logs")
      mkdirSync(foreignLogsDir, { recursive: true })
      chmodSync(foreignLogsDir, 0o755)
      vi.stubEnv("QUESTDB_MCP_SERVER_HOME", foreignHome)
      vi.stubEnv("LOG_PATH", "")
      vi.mocked(writeSync).mockClear()
      getuid.mockReturnValue(foreignUid)

      const blocked = new Logger()
      expect(blocked.getFilePath()).toBeNull()
      expect(statSync(foreignLogsDir).mode & 0o777).toBe(0o755)
      expect(readdirSync(foreignLogsDir)).toEqual([])
      expect(stderrLines()).toContainEqual(
        expect.stringContaining("not owned by the current user"),
      )
    })
  },
)
