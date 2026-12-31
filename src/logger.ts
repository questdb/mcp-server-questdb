import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join as joinPath, resolve } from "node:path"
import { bridgeHome } from "./agent/bridgeHome.js"
import { redactSecretVariants, secretVariantsOf } from "./redactSecrets.js"
import type { Log, LogLevel } from "./types.js"

const LOG_DIR_MODE = 0o700
const LOG_FILE_MODE = 0o600
const MAX_LOG_FILES = 10
const LOG_OPEN_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_APPEND |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0)

const defaultLogDir = (): string => joinPath(bridgeHome(), "logs")

const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  ERROR: 0,
  WARN: 1,
  INFO: 2,
  DEBUG: 3,
}

const safeISOTimestamp = (): string => {
  try {
    return new Date().toISOString().replace(/[:.]/g, "-")
  } catch {
    return `${Date.now()}`
  }
}

const isNullDevice = (path: string | undefined): boolean =>
  path === "/dev/null" ||
  (process.platform === "win32" && path?.toUpperCase() === "NUL")

export type LoggerOptions = {
  // The most detailed level also written to stderr; the log file gets every
  // enabled level. If the log file fails, stderr gets every enabled level.
  stderrLevel?: LogLevel
}

export class Logger {
  private filePath: string | null = null
  private requirePrivateDir = false
  private levelThreshold: number = LOG_LEVEL_ORDER.INFO
  private stderrThreshold: number
  private secretVariants: string[] = []

  constructor({ stderrLevel = "DEBUG" }: LoggerOptions = {}) {
    this.stderrThreshold = LOG_LEVEL_ORDER[stderrLevel]
    this.initLevel()
    this.initFile()
  }

  addSecret(secret: string): void {
    if (!secret) return
    const next = new Set(this.secretVariants)
    for (const variant of secretVariantsOf([secret])) next.add(variant)
    this.secretVariants = [...next].sort((a, b) => b.length - a.length)
  }

  log: Log = (level, ...args) => {
    if (!this.isLevelEnabled(level)) return
    const body = args.map(this.formatArg).join(" ")
    const line = this.formatLine(level, body)
    const toStderr = LOG_LEVEL_ORDER[level] <= this.stderrThreshold
    if (toStderr) this.writeStderrSync(line)
    if (this.filePath) {
      try {
        this.appendToFile(this.filePath, line)
      } catch (err) {
        this.fallBackToStderr(
          `log file ${this.filePath} write failed (${
            err instanceof Error ? err.message : String(err)
          }); disabled`,
        )
        if (!toStderr) this.writeStderrSync(line)
      }
    }
  }

  fatal = (msg: string, code = 1): never => {
    const line = this.formatLine("ERROR", `FATAL: ${msg}`)
    this.writeStderrSync(line)
    if (this.filePath) {
      try {
        this.appendToFile(this.filePath, line)
      } catch (err) {
        void err
      }
    }
    process.exit(code)
  }

  getFilePath(): string | null {
    return this.filePath
  }

  getLevelName(): LogLevel {
    for (const [name, ord] of Object.entries(LOG_LEVEL_ORDER) as [
      LogLevel,
      number,
    ][]) {
      if (ord === this.levelThreshold) return name
    }
    return "INFO"
  }

  private isLevelEnabled(level: LogLevel): boolean {
    return LOG_LEVEL_ORDER[level] <= this.levelThreshold
  }

  private formatLine(level: LogLevel, body: string): string {
    const safeBody = redactSecretVariants(body, this.secretVariants)
    return `${new Date().toISOString()} [${level}] ${safeBody}\n`
  }

  private formatArg = (a: unknown): string => {
    if (a instanceof Error) return a.stack ?? a.message
    if (typeof a === "string") return a
    try {
      return JSON.stringify(a)
    } catch {
      return String(a)
    }
  }

  private writeStderrSync(line: string): void {
    try {
      writeSync(process.stderr.fd, line)
    } catch (err) {
      void err
    }
  }

  private fallBackToStderr(reason: string): void {
    this.filePath = null
    this.requirePrivateDir = false
    this.stderrThreshold = LOG_LEVEL_ORDER.DEBUG
    this.writeStderrSync(this.formatLine("ERROR", reason))
  }

  private initLevel(): void {
    const raw = process.env.LOG_LEVEL
    if (raw === undefined || raw === "") return
    const upper = raw.toUpperCase()
    if (upper === "DEBUG" && process.env.QUESTDB_CHATGPT_PLUGIN === "1") return
    if (upper in LOG_LEVEL_ORDER) {
      this.levelThreshold = LOG_LEVEL_ORDER[upper as LogLevel]
      return
    }
    this.writeStderrSync(
      this.formatLine(
        "INFO",
        `LOG_LEVEL=${raw} is not a valid log level. Valid levels are: ${Object.keys(LOG_LEVEL_ORDER).join(", ")}. Defaulting to INFO`,
      ),
    )
  }

  private buildDefaultPath(defaultDir: string): string {
    return joinPath(defaultDir, `${safeISOTimestamp()}-${process.pid}.log`)
  }

  private verifyPrivateDir(dir: string): void {
    const stats = lstatSync(dir)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`log directory ${dir} is not a private directory`)
    }
    if (process.platform === "win32") return
    const uid = process.getuid?.()
    if (uid !== undefined && stats.uid !== uid) {
      throw new Error(`log directory ${dir} is not owned by the current user`)
    }
    if ((stats.mode & 0o777) !== LOG_DIR_MODE) {
      chmodSync(dir, LOG_DIR_MODE)
      const post = lstatSync(dir)
      if (
        post.isSymbolicLink() ||
        !post.isDirectory() ||
        (uid !== undefined && post.uid !== uid) ||
        post.dev !== stats.dev ||
        post.ino !== stats.ino ||
        (post.mode & 0o777) !== LOG_DIR_MODE
      ) {
        throw new Error(
          `log directory ${dir} permissions could not be locked to 0700`,
        )
      }
    }
  }

  private openVerifiedLogFile(path: string): number {
    const lacksNoFollow = typeof constants.O_NOFOLLOW !== "number"
    let preOpenStat: ReturnType<typeof lstatSync> | null = null
    if (lacksNoFollow) {
      try {
        const stat = lstatSync(path, { bigint: true })
        if (stat.isSymbolicLink()) {
          throw new Error(`log path ${path} must not be a symbolic link`)
        }
        preOpenStat = stat
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
      }
    }
    const fd = openSync(path, LOG_OPEN_FLAGS, LOG_FILE_MODE)
    try {
      const stats = fstatSync(fd)
      if (!stats.isFile()) {
        throw new Error(`log path ${path} is not a regular file`)
      }
      if (stats.nlink > 1) {
        throw new Error(`log path ${path} must not be a hard link`)
      }
      if (lacksNoFollow) {
        const openBig = fstatSync(fd, { bigint: true })
        const canonicalParent = realpathSync(dirname(path))
        const expectedPath = joinPath(canonicalParent, basename(path))
        const postLstat = lstatSync(expectedPath, { bigint: true })
        const resolvedPath = realpathSync(expectedPath)
        const pathChanged =
          process.platform === "win32"
            ? resolvedPath.toLowerCase() !== expectedPath.toLowerCase()
            : resolvedPath !== expectedPath
        if (
          postLstat.isSymbolicLink() ||
          postLstat.dev !== openBig.dev ||
          postLstat.ino !== openBig.ino ||
          (preOpenStat !== null &&
            (preOpenStat.dev !== openBig.dev ||
              preOpenStat.ino !== openBig.ino)) ||
          pathChanged
        ) {
          throw new Error(`log path ${path} changed during open`)
        }
      }
      if (process.platform !== "win32") {
        const uid = process.getuid?.()
        if (uid !== undefined && stats.uid !== uid) {
          throw new Error(`log file ${path} is not owned by the current user`)
        }
        if ((stats.mode & 0o777) !== LOG_FILE_MODE) {
          fchmodSync(fd, LOG_FILE_MODE)
          const post = fstatSync(fd)
          if (
            !post.isFile() ||
            post.nlink > 1 ||
            (uid !== undefined && post.uid !== uid) ||
            (post.mode & 0o777) !== LOG_FILE_MODE
          ) {
            throw new Error(
              `log file ${path} permissions could not be locked to 0600`,
            )
          }
        }
      }
      return fd
    } catch (err) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors while unwinding an open failure.
      }
      throw err
    }
  }

  private appendToFile(path: string, line: string): void {
    if (this.requirePrivateDir) {
      this.verifyPrivateDir(dirname(path))
    }
    const fd = this.openVerifiedLogFile(path)
    try {
      appendFileSync(fd, line)
    } finally {
      closeSync(fd)
    }
  }

  private tryOpenFile(path: string, requirePrivateDir: boolean): Error | null {
    try {
      const dir = dirname(path)
      mkdirSync(dir, { recursive: true, mode: LOG_DIR_MODE })
      if (requirePrivateDir) {
        this.verifyPrivateDir(dir)
      }
      const fd = this.openVerifiedLogFile(path)
      closeSync(fd)
      return null
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err))
    }
  }

  private pruneOldFiles(dir: string, currentPath: string): void {
    try {
      this.verifyPrivateDir(dir)
      const uid = process.platform === "win32" ? undefined : process.getuid?.()
      const resolvedCurrent = resolve(currentPath)
      const entries = readdirSync(dir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => {
          const full = joinPath(dir, name)
          try {
            const stats = lstatSync(full)
            if (stats.isSymbolicLink() || !stats.isFile()) return null
            if (uid !== undefined && stats.uid !== uid) return null
            return { full, resolved: resolve(full), mtime: stats.mtimeMs }
          } catch {
            return null
          }
        })
        .filter(
          (e): e is { full: string; resolved: string; mtime: number } =>
            e !== null,
        )
        .sort((a, b) => {
          if (a.resolved !== b.resolved) {
            if (a.resolved === resolvedCurrent) return -1
            if (b.resolved === resolvedCurrent) return 1
          }
          return b.mtime - a.mtime
        })
      for (const old of entries.slice(MAX_LOG_FILES)) {
        try {
          unlinkSync(old.full)
        } catch (err) {
          void err
        }
      }
    } catch (err) {
      void err
    }
  }

  private initFile(): void {
    const requested = process.env.LOG_PATH
    if (isNullDevice(requested)) return
    try {
      const defaultDir = defaultLogDir()
      const resolvedDefaultDir = resolve(defaultDir)
      const candidates: string[] = []
      if (requested && requested.length > 0) candidates.push(requested)
      candidates.push(this.buildDefaultPath(defaultDir))
      const failures: string[] = []
      for (const path of candidates) {
        const isDefaultDir = resolve(dirname(path)) === resolvedDefaultDir
        const err = this.tryOpenFile(path, isDefaultDir)
        if (!err) {
          if (failures.length > 0) {
            this.writeStderrSync(
              this.formatLine(
                "WARN",
                `log file fallback (${failures.join("; ")}) → using ${path}`,
              ),
            )
          }
          this.filePath = path
          this.requirePrivateDir = isDefaultDir
          if (isDefaultDir) {
            this.pruneOldFiles(defaultDir, path)
          }
          return
        }
        failures.push(`${path}: ${err.message}`)
      }
      this.fallBackToStderr(
        `log file disabled — all candidates failed: ${failures.join(
          "; ",
        )}; stderr only`,
      )
    } catch (err) {
      this.fallBackToStderr(
        `initFile crashed: ${
          err instanceof Error ? err.message : String(err)
        }; stderr only`,
      )
    }
  }
}
