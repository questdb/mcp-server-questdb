import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { AgentSessionStore } from "../agent/agentSessionStore.js"
import { customAgentLaunch } from "../agent/agentPresets.js"
import type { Log } from "../types.js"

const fsOriginals = vi.hoisted(() => ({
  readFile: null as typeof import("node:fs/promises").readFile | null,
  rename: null as typeof import("node:fs/promises").rename | null,
  writeFile: null as typeof import("node:fs/promises").writeFile | null,
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  fsOriginals.readFile = actual.readFile
  fsOriginals.rename = actual.rename
  fsOriginals.writeFile = actual.writeFile
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    rename: vi.fn(actual.rename),
    writeFile: vi.fn(actual.writeFile),
  }
})

afterEach(() => {
  if (fsOriginals.readFile) {
    vi.mocked(readFile).mockReset()
    vi.mocked(readFile).mockImplementation(fsOriginals.readFile)
  }
  if (fsOriginals.rename) {
    vi.mocked(rename).mockReset()
    vi.mocked(rename).mockImplementation(fsOriginals.rename)
  }
  if (fsOriginals.writeFile) {
    vi.mocked(writeFile).mockReset()
    vi.mocked(writeFile).mockImplementation(fsOriginals.writeFile)
  }
})

const FAKE_LAUNCH = {
  id: "fake",
  label: "Fake Agent",
  command: "fake",
  args: [],
  env: {},
}

it("resumes each custom launcher separately in the same workspace and conversation", async () => {
  // Given two profiles of the same executable and a second executable
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const open = (command: string, workspace = folder) =>
    new AgentSessionStore(
      join(folder, "sessions.json"),
      customAgentLaunch(command, "Agent"),
      workspace,
      () => undefined,
    )
  try {
    // When the user switches agents in the same conversation
    const first = {
      sessionId: "first",
      instructionsPending: true,
      hasHistory: true,
    }
    const second = { sessionId: "second", instructionsPending: false }
    const third = { sessionId: "third", instructionsPending: false }
    await open("/bin/a --one").compareAndSet("chat", undefined, first)
    await open("/bin/a --two").compareAndSet("chat", undefined, second)
    await open("/bin/b --one").compareAndSet("chat", undefined, third)

    // Then the original session and its pending instructions survive
    expect(await open("/bin/a --one").get("chat")).toEqual(first)
    expect(await open("/bin/a --two").get("chat")).toEqual(second)
    expect(await open("/bin/b --one").get("chat")).toEqual(third)
    expect(await open("/bin/a --one", "elsewhere").get("chat")).toBeUndefined()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("reads the entries of a file that an earlier version wrote", async () => {
  // Given sessions with and without the Console instructions
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  try {
    const path = join(folder, "sessions.json")
    const pending = { sessionId: "pending", instructionsPending: true }
    await writeFile(
      path,
      JSON.stringify({ "fake:/tmp": { a: "delivered", b: pending } }),
    )

    // When they are read
    const store = new AgentSessionStore(
      path,
      FAKE_LAUNCH,
      "/tmp",
      () => undefined,
    )

    // Then only what the file says is taken as received
    expect(await store.get("a")).toEqual({
      sessionId: "delivered",
      instructionsPending: false,
    })
    expect(await store.get("b")).toEqual(pending)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("keeps concurrent bridges' conversations without reviving deleted sessions", async () => {
  // Given two bridges sharing the same agent and workspace
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const open = () =>
    new AgentSessionStore(
      join(folder, "sessions.json"),
      { id: "fake", label: "Fake Agent", command: "fake", args: [], env: {} },
      "/tmp",
      () => undefined,
    )
  try {
    const first = open()
    const old = { sessionId: "retired", instructionsPending: false }
    await first.compareAndSet("old", undefined, old)
    const second = open()
    expect(await second.get("old")).toEqual(old)

    // When one removes a session and both save other conversations
    const one = { sessionId: "one", instructionsPending: true }
    const two = { sessionId: "two", instructionsPending: false }
    await first.compareAndSet("old", old, undefined)
    await Promise.all([
      first.compareAndSet("a", undefined, one),
      second.compareAndSet("b", undefined, two),
    ])

    // Then a restart recovers both mappings and only the pending instructions
    const restarted = open()
    expect(await restarted.get("a")).toEqual(one)
    expect(await restarted.get("b")).toEqual(two)
    expect(await restarted.get("old")).toBeUndefined()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === "win32")(
  "creates store directories with 0o700 and session files with 0o600, tightening loose permissions",
  async () => {
    const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
    try {
      // Given a nested store directory that does not exist yet
      const nestedParent = join(folder, "nested")
      const nestedDir = join(nestedParent, "store")
      const nestedFile = join(nestedDir, "sessions.json")
      const nestedStore = new AgentSessionStore(
        nestedFile,
        FAKE_LAUNCH,
        "/tmp",
        () => undefined,
      )

      // When saving a session mapping
      const saved = { sessionId: "first", instructionsPending: false }
      await nestedStore.compareAndSet("chat", undefined, saved)

      // Then the created directories are 0o700 and the session file is 0o600
      expect((await stat(nestedParent)).mode & 0o777).toBe(0o700)
      expect((await stat(nestedDir)).mode & 0o777).toBe(0o700)
      expect((await stat(nestedFile)).mode & 0o777).toBe(0o600)
      expect(await nestedStore.get("chat")).toEqual(saved)

      // And a pre-existing loose directory and world-readable file are tightened
      const looseDir = join(folder, "loose")
      const looseFile = join(looseDir, "sessions.json")
      await mkdir(looseDir, { mode: 0o755 })
      await chmod(looseDir, 0o755)
      await writeFile(looseFile, "{}")
      await chmod(looseFile, 0o644)

      const looseStore = new AgentSessionStore(
        looseFile,
        FAKE_LAUNCH,
        "/tmp",
        () => undefined,
      )
      await looseStore.compareAndSet("chat", undefined, saved)

      expect((await stat(looseDir)).mode & 0o777).toBe(0o700)
      expect((await stat(looseFile)).mode & 0o777).toBe(0o600)
      expect(await looseStore.get("chat")).toEqual(saved)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it("removes the staging .tmp file and logs a warning when rename fails", async () => {
  // Given a store with an existing session mapping
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const storePath = join(folder, "sessions.json")
  const log = vi.fn<Log>()
  const store = new AgentSessionStore(storePath, FAKE_LAUNCH, "/tmp", log)
  try {
    const existing = { sessionId: "existing", instructionsPending: false }
    await store.compareAndSet("keep", undefined, existing)

    // When rename fails after the staging file has been written
    let attemptedStaging = ""
    let stagingExistedBeforeRename = false
    let stagingModeBeforeRename: number | undefined
    vi.mocked(rename).mockImplementationOnce(async (from) => {
      if (typeof from !== "string") throw new Error("expected string path")
      attemptedStaging = from
      const stagingStat = await stat(from)
      stagingExistedBeforeRename = stagingStat.isFile()
      stagingModeBeforeRename = stagingStat.mode & 0o777
      throw new Error("simulated rename failure")
    })

    const next = { sessionId: "next", instructionsPending: true }
    await store.compareAndSet("next", undefined, next)

    // Then the staging .tmp file was created privately and cleaned up, leaving no leaks
    expect(attemptedStaging).toMatch(/\.tmp$/)
    expect(stagingExistedBeforeRename).toBe(true)
    if (process.platform !== "win32")
      expect(stagingModeBeforeRename).toBe(0o600)
    expect(await readdir(folder)).toEqual(["sessions.json"])
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("simulated rename failure"),
    )
    expect(await store.get("keep")).toEqual(existing)
    expect(await store.get("next")).toBeUndefined()

    // And a subsequent write recovers cleanly
    await store.compareAndSet("next", undefined, next)
    expect(await store.get("next")).toEqual(next)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("uses exclusive wx staging writes and cleans up partial staging files on writeFile failure", async () => {
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const storePath = join(folder, "sessions.json")
  const log = vi.fn<Log>()
  const store = new AgentSessionStore(storePath, FAKE_LAUNCH, "/tmp", log)
  const realWriteFile = fsOriginals.writeFile
  if (!realWriteFile) throw new Error("expected original writeFile")
  try {
    // When writeFile fails mid-write after creating the staging file
    vi.mocked(writeFile).mockImplementationOnce(
      async (target, _data, options) => {
        await realWriteFile(target, "partial", options)
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" })
      },
    )
    await store.compareAndSet("partial", undefined, {
      sessionId: "partial",
      instructionsPending: false,
    })

    // Then the partial staging .tmp file is removed
    expect(await readdir(folder)).toEqual([])
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("disk full"),
    )

    // And when a file already exists at the staging path, wx rejects without deleting it
    let collidingStaging = ""
    vi.mocked(writeFile).mockImplementationOnce(
      async (target, data, options) => {
        if (typeof target !== "string") throw new Error("expected string path")
        collidingStaging = target
        await realWriteFile(target, "sentinel")
        return realWriteFile(target, data, options)
      },
    )
    await store.compareAndSet("colliding", undefined, {
      sessionId: "colliding",
      instructionsPending: false,
    })

    expect(collidingStaging).toMatch(/\.tmp$/)
    expect(await readFile(collidingStaging, "utf8")).toBe("sentinel")
    expect(log).toHaveBeenCalledWith("WARN", expect.stringContaining("EEXIST"))
    expect(await store.get("colliding")).toBeUndefined()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("leaves malformed sessions.json untouched and logs a warning on read or write", async () => {
  // Given a sessions.json file containing truncated, malformed JSON
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const storePath = join(folder, "sessions.json")
  const malformed = '{"other-agent:/other":{"chat-1":"other-session"'
  const log = vi.fn<Log>()
  const store = new AgentSessionStore(storePath, FAKE_LAUNCH, "/tmp", log)
  const realReadFile = fsOriginals.readFile
  if (!realReadFile) throw new Error("expected original readFile")
  try {
    await writeFile(storePath, malformed, "utf8")
    vi.mocked(writeFile).mockClear()
    vi.mocked(rename).mockClear()

    // When reading from the corrupt store
    expect(await store.get("chat-1")).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("could not read agent sessions:"),
    )

    // And when compareAndSet tries to save a new conversation
    log.mockClear()
    const conflict = await store.compareAndSet("new-chat", undefined, {
      sessionId: "new-session",
      instructionsPending: false,
    })

    // Then the store fails closed without staging or overwriting sessions.json
    expect(conflict).toBeUndefined()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining("could not read agent sessions:"),
    )
    expect(writeFile).not.toHaveBeenCalled()
    expect(rename).not.toHaveBeenCalled()
    expect(await readdir(folder)).toEqual(["sessions.json"])
    expect(await realReadFile(storePath, "utf8")).toBe(malformed)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("preserves existing multi-bridge mappings when readFile fails with a non-ENOENT error", async () => {
  // Given a populated sessions.json shared by multiple bridges
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const storePath = join(folder, "sessions.json")
  const log = vi.fn<Log>()
  const otherStore = new AgentSessionStore(
    storePath,
    {
      id: "other-agent",
      label: "Other Agent",
      command: "other-agent",
      args: [],
      env: {},
    },
    "/other",
    () => undefined,
  )
  const store = new AgentSessionStore(storePath, FAKE_LAUNCH, "/tmp", log)
  const realReadFile = fsOriginals.readFile
  if (!realReadFile) throw new Error("expected original readFile")
  try {
    const otherExisting = {
      sessionId: "other-session",
      instructionsPending: false,
    }
    const ownExisting = {
      sessionId: "own-session",
      instructionsPending: true,
    }
    await otherStore.compareAndSet("other-chat", undefined, otherExisting)
    await store.compareAndSet("own-chat", undefined, ownExisting)
    const beforeBytes = await realReadFile(storePath, "utf8")

    // When readFile fails with non-ENOENT errors such as EACCES or EBUSY
    for (const [code, message] of [
      ["EACCES", "permission denied"],
      ["EBUSY", "resource busy"],
    ] as const) {
      vi.mocked(writeFile).mockClear()
      vi.mocked(rename).mockClear()
      log.mockClear()

      vi.mocked(readFile).mockRejectedValueOnce(
        Object.assign(new Error(message), { code }),
      )
      expect(await store.get("own-chat")).toBeUndefined()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`could not read agent sessions: ${message}`),
      )

      log.mockClear()
      vi.mocked(readFile).mockRejectedValueOnce(
        Object.assign(new Error(message), { code }),
      )
      const conflict = await store.compareAndSet(`new-${code}`, undefined, {
        sessionId: `session-${code}`,
        instructionsPending: false,
      })

      // Then the write aborts without staging or modifying sessions.json
      expect(conflict).toBeUndefined()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`could not read agent sessions: ${message}`),
      )
      expect(writeFile).not.toHaveBeenCalled()
      expect(rename).not.toHaveBeenCalled()
      expect(await readdir(folder)).toEqual(["sessions.json"])
      expect(await realReadFile(storePath, "utf8")).toBe(beforeBytes)
    }

    // And once reads succeed again, prior mappings survive and new writes recover cleanly
    expect(await otherStore.get("other-chat")).toEqual(otherExisting)
    expect(await store.get("own-chat")).toEqual(ownExisting)
    expect(await store.get("new-EACCES")).toBeUndefined()
    expect(await store.get("new-EBUSY")).toBeUndefined()

    const recovered = { sessionId: "recovered", instructionsPending: false }
    await store.compareAndSet("recovered-chat", undefined, recovered)
    expect(await otherStore.get("other-chat")).toEqual(otherExisting)
    expect(await store.get("own-chat")).toEqual(ownExisting)
    expect(await store.get("recovered-chat")).toEqual(recovered)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
