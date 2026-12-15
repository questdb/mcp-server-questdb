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
  private sessions = new Map<string, StoredSession>()
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly path: string,
    launch: AgentLaunch,
    workspace: string,
    private readonly log: Log,
  ) {
    this.agentKey = sessionKeyOf(launch, workspace)
  }

  async load(): Promise<void> {
    const file = await this.readFile()
    this.sessions = new Map(Object.entries(file?.[this.agentKey] ?? {}))
  }

  get(conversationId: string): string | undefined {
    const saved = this.sessions.get(conversationId)
    return typeof saved === "string" ? saved : saved?.sessionId
  }

  instructionsPending(conversationId: string): boolean {
    const saved = this.sessions.get(conversationId)
    return typeof saved === "object" && saved?.instructionsPending === true
  }

  set(
    conversationId: string,
    sessionId: string,
    instructionsPending = false,
  ): Promise<void> {
    return this.save(
      conversationId,
      instructionsPending ? { sessionId, instructionsPending } : sessionId,
    )
  }

  delete(conversationId: string): Promise<void> {
    return this.save(conversationId, undefined)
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

  private save(conversationId: string, session: StoredSession | undefined) {
    const apply = (sessions: Map<string, StoredSession>) => {
      sessions.delete(conversationId)
      if (session === undefined) return
      sessions.set(conversationId, session)
      while (sessions.size > MAX_SESSIONS_PER_AGENT) {
        const oldest = sessions.keys().next().value
        if (oldest === undefined) break
        sessions.delete(oldest)
      }
    }

    // Keep local reads immediate, but queue only this conversation's change.
    apply(this.sessions)
    this.saving = this.saving.then(() => this.writeStore(apply))
    return this.saving
  }

  private async writeStore(
    apply: (sessions: Map<string, StoredSession>) => void,
  ): Promise<void> {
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
        apply(sessions)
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
