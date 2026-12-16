import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import lockfile from "proper-lockfile"
import type { Log } from "../types.js"
import type { AgentLaunch } from "./agentPresets.js"

const MAX_SESSIONS_PER_AGENT = 200

// Existing entries are plain session IDs. Only a session that still needs
// the Console instructions carries extra state.
type StoredSession = string | { sessionId: string; instructionsPending: true }
type StoreFile = Record<string, Record<string, StoredSession>>

export type SessionMapping = { sessionId: string; instructionsPending: boolean }
type SessionConflict = { current: SessionMapping | undefined }

const mappingOf = (
  saved: StoredSession | undefined,
): SessionMapping | undefined =>
  typeof saved === "string"
    ? { sessionId: saved, instructionsPending: false }
    : saved

// Presets have stable IDs. Custom agents share one ID, so distinguish
// their resolved launchers without writing command arguments to disk.
const sessionKeyOf = (launch: AgentLaunch, workspace: string): string => {
  if (launch.id !== "custom") return `${launch.id}:${workspace}`
  const launcher = createHash("sha256")
    .update(JSON.stringify([launch.command, ...launch.args]))
    .digest("hex")
  return `custom:${launcher}:${workspace}`
}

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

  // The agent may take time to open a session. Compare both fields under
  // the lock so neither a competing claim nor delivered instructions are lost.
  compareAndSet(
    conversationId: string,
    expected: SessionMapping | undefined,
    next: SessionMapping | undefined,
  ): Promise<SessionConflict | undefined> {
    const apply = (sessions: Map<string, StoredSession>) => {
      const current = mappingOf(sessions.get(conversationId))
      if (
        current?.sessionId !== expected?.sessionId ||
        current?.instructionsPending !== expected?.instructionsPending
      )
        return { current }

      sessions.delete(conversationId)
      if (!next) return
      const { sessionId, instructionsPending } = next
      sessions.set(
        conversationId,
        instructionsPending ? { sessionId, instructionsPending } : sessionId,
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
      await mkdir(dirname(this.path), { recursive: true })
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
        await writeFile(staging, JSON.stringify(file))
        await rename(staging, this.path)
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
