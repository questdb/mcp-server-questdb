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

const mappingOf = (
  saved: StoredSession | undefined,
): SessionMapping | undefined =>
  typeof saved === "string"
    ? { sessionId: saved, instructionsPending: false }
    : saved

// The agent ID the console sees, so a session is the one the console's
// history marker names: each preset, and each custom command, has its own.
const sessionKeyOf = (launch: AgentLaunch, workspace: string): string =>
  `${launch.id}:${workspace}`

export class AgentSessionStore {
  private readonly agentKey: string
  private saving: Promise<SessionConflict | undefined> =
    Promise.resolve(undefined)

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
      return JSON.parse(await readFile(this.path, "utf8")) as StoreFile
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
  ): Promise<SessionConflict | undefined> {
    const apply = (sessions: Map<string, StoredSession>) => {
      const current = mappingOf(sessions.get(conversationId))
      if (
        current?.sessionId !== expected?.sessionId ||
        current?.instructionsPending !== expected?.instructionsPending ||
        current?.hasHistory !== expected?.hasHistory
      )
        return { current }

      sessions.delete(conversationId)
      if (!next) return
      const { sessionId, instructionsPending, hasHistory } = next
      sessions.set(
        conversationId,
        instructionsPending
          ? { sessionId, instructionsPending, hasHistory }
          : sessionId,
      )
      while (sessions.size > MAX_SESSIONS_PER_AGENT) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        sessions.delete(oldest)
      }
    }

    this.saving = this.saving.then(() => this.writeStore(apply))
    return this.saving
  }

  private async writeStore(
    apply: (
      sessions: Map<string, StoredSession>,
    ) => SessionConflict | undefined,
  ): Promise<SessionConflict | undefined> {
    try {
      const dir = dirname(this.path)
      await mkdir(dir, { recursive: true, mode: STORE_DIR_MODE })
      await tightenMode(dir, STORE_DIR_MODE, "dir")
      // Other connect processes can share both the file and the agent key.
      // Lock the whole read-modify-rename, including the first creation.
      const release = await lockfile.lock(this.path, {
        realpath: false,
        retries: {
          retries: 8,
          minTimeout: 50,
          maxTimeout: 300,
          randomize: true,
        },
      })
      try {
        const file = await this.readFile()
        if (!file) return
        const sessions = new Map(Object.entries(file[this.agentKey] ?? {}))
        const conflict = apply(sessions)
        if (conflict) return conflict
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
          await rename(staging, this.path)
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
        await release()
      }
    } catch (err) {
      this.log(
        "WARN",
        `could not save agent sessions: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
