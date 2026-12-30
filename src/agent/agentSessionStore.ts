import { randomBytes } from "node:crypto"
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { dirname } from "node:path"
import lockfile from "proper-lockfile"
import type { Log } from "../types.js"
import type { AgentLaunch } from "./agentPresets.js"

const MAX_SESSIONS_PER_AGENT = 200
const STORE_DIR_MODE = 0o700
const STORE_FILE_MODE = 0o600
const WINDOWS_RETRY_DELAY_MS = 50
const WINDOWS_RENAME_RETRIES = 5
const WINDOWS_READ_RETRIES = 3

const isTransientWindowsFsError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  return code === "EPERM" || code === "EBUSY"
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const moveIntoPlace = async (staging: string, target: string): Promise<void> => {
  for (
    let retries = process.platform === "win32" ? WINDOWS_RENAME_RETRIES : 0;
    ;
    retries -= 1
  ) {
    try {
      return await rename(staging, target)
    } catch (err) {
      if (retries === 0 || !isTransientWindowsFsError(err)) throw err
      await delay(WINDOWS_RETRY_DELAY_MS)
    }
  }
}

const readStoreText = async (path: string): Promise<string> => {
  for (
    let retries = process.platform === "win32" ? WINDOWS_READ_RETRIES : 0;
    ;
    retries -= 1
  ) {
    try {
      return await readFile(path, "utf8")
    } catch (err) {
      if (retries === 0 || !isTransientWindowsFsError(err)) throw err
      await delay(WINDOWS_RETRY_DELAY_MS)
    }
  }
}

const tightenMode = async (
  path: string,
  mode: number,
  kind: "dir" | "file",
): Promise<void> => {
  if (process.platform === "win32") return
  try {
    const stats = await lstat(path)
    if (kind === "dir" ? !stats.isDirectory() : !stats.isFile()) return
    if (kind === "dir" && (stats.mode & 0o1000) !== 0) return
    const next = kind === "dir" ? stats.mode & mode : mode
    if ((stats.mode & 0o777) !== next) await chmod(path, next)
  } catch {
    // Ignore permission tightening failures on unsupported filesystems.
  }
}

export type SessionMapping = {
  sessionId: string
  instructionsPending: boolean
  // Whether the session got what the chat told this agent before. Only says
  // something while the instructions are pending: they go with a message that
  // brings the history along.
  hasHistory?: boolean
}
// Existing entries are plain session IDs. Only a session that still needs
// the Console instructions carries extra state.
type StoredSession = string | (SessionMapping & { instructionsPending: true })
type StoreFile = Record<string, Record<string, StoredSession>>
type SessionConflict = { current: SessionMapping | undefined }

export type SessionStoreOutcome =
  | { status: "saved" }
  | { status: "conflict"; current: SessionMapping | undefined }
  | { status: "failed" }

export const sameSessionMapping = (
  a: SessionMapping | undefined,
  b: SessionMapping | undefined,
): boolean =>
  a?.sessionId === b?.sessionId &&
  a?.instructionsPending === b?.instructionsPending &&
  Boolean(a?.hasHistory) === Boolean(b?.hasHistory)

const normalizeMapping = (
  mapping: SessionMapping | undefined,
): SessionMapping | undefined =>
  mapping
    ? {
        sessionId: mapping.sessionId,
        instructionsPending: mapping.instructionsPending,
        ...(mapping.instructionsPending && mapping.hasHistory
          ? { hasHistory: true }
          : {}),
      }
    : undefined

const mappingOf = (
  saved: StoredSession | undefined,
): SessionMapping | undefined =>
  typeof saved === "string"
    ? { sessionId: saved, instructionsPending: false }
    : normalizeMapping(saved)

// The agent ID the console sees, so a session is the one the console's
// history marker names: each preset, and each custom command, has its own.
const sessionKeyOf = (launch: AgentLaunch, workspace: string): string =>
  `${launch.id}:${workspace}`

export class AgentSessionStore {
  private readonly agentKey: string
  private saving: Promise<SessionStoreOutcome> = Promise.resolve({
    status: "saved",
  })

  constructor(
    private readonly path: string,
    launch: AgentLaunch,
    workspace: string,
    private readonly log: Log,
  ) {
    this.agentKey = sessionKeyOf(launch, workspace)
  }

  async get(conversationId: string): Promise<SessionMapping | undefined> {
    await this.saving
    const file = await this.readFile()
    const sessions = file?.[this.agentKey]
    return sessions && Object.hasOwn(sessions, conversationId)
      ? mappingOf(sessions[conversationId])
      : undefined
  }

  private async readFile(): Promise<StoreFile | null> {
    try {
      return JSON.parse(await readStoreText(this.path)) as StoreFile
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
      // Never replace other bridges' mappings when the read failed.
      this.log(
        "WARN",
        `could not read agent sessions: ${err instanceof Error ? err.message : String(err)}`,
      )
      return null
    }
  }

  // The agent may take time to open a session. Compare all fields under the
  // lock so neither a competing claim nor what a session got is lost.
  compareAndSet(
    conversationId: string,
    expected: SessionMapping | undefined,
    next: SessionMapping | undefined,
  ): Promise<SessionStoreOutcome> {
    const expectedSnapshot = normalizeMapping(expected)
    const nextSnapshot = normalizeMapping(next)
    const apply = (sessions: Map<string, StoredSession>) => {
      const current = mappingOf(sessions.get(conversationId))
      if (!sameSessionMapping(current, expectedSnapshot)) return { current }

      sessions.delete(conversationId)
      if (!nextSnapshot) return
      const { sessionId, instructionsPending, hasHistory } = nextSnapshot
      sessions.set(
        conversationId,
        instructionsPending
          ? hasHistory
            ? { sessionId, instructionsPending, hasHistory }
            : { sessionId, instructionsPending }
          : sessionId,
      )
      while (sessions.size > MAX_SESSIONS_PER_AGENT) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        sessions.delete(oldest)
      }
    }

    const nextWrite = this.saving.then(() => this.writeStore(apply))
    this.saving = nextWrite
    return nextWrite
  }

  private async writeStore(
    apply: (
      sessions: Map<string, StoredSession>,
    ) => SessionConflict | undefined,
  ): Promise<SessionStoreOutcome> {
    try {
      const dir = dirname(this.path)
      await mkdir(dir, { recursive: true, mode: STORE_DIR_MODE })
      await tightenMode(dir, STORE_DIR_MODE, "dir")
      // Other connect processes can share both the file and the agent key.
      // Lock the whole read-modify-rename, including the first creation.
      let compromised = false
      const release = await lockfile.lock(this.path, {
        realpath: false,
        onCompromised: (err) => {
          compromised = true
          this.log(
            "WARN",
            `agent sessions lock lost: ${err instanceof Error ? err.message : String(err)}`,
          )
        },
        retries: {
          retries: 8,
          minTimeout: 50,
          maxTimeout: 300,
          randomize: true,
        },
      })
      try {
        const file = await this.readFile()
        if (!file) return { status: "failed" }
        const sessions = new Map(Object.entries(file[this.agentKey] ?? {}))
        const conflict = apply(sessions)
        if (conflict) return { status: "conflict", current: conflict.current }
        file[this.agentKey] = Object.fromEntries(sessions)
        const staging = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
        let written = false
        try {
          await writeFile(staging, JSON.stringify(file), {
            flag: "wx",
            mode: STORE_FILE_MODE,
          })
          written = true
          await tightenMode(staging, STORE_FILE_MODE, "file")
          if (compromised) throw new Error("session store lock was lost")
          await moveIntoPlace(staging, this.path)
          return { status: "saved" }
        } catch (err) {
          if (
            written ||
            (err as NodeJS.ErrnoException | null | undefined)?.code !== "EEXIST"
          ) {
            await rm(staging, { force: true }).catch(() => undefined)
          }
          throw err
        }
      } finally {
        if (!compromised) {
          await release().catch((err: unknown) => {
            this.log(
              "WARN",
              `could not release agent sessions lock: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
        }
      }
    } catch (err) {
      this.log(
        "WARN",
        `could not save agent sessions: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { status: "failed" }
    }
  }
}
