import {
  appendFile,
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
import { expect, it, vi } from "vitest"
import { AgentSessionStore } from "../agent/agentSessionStore.js"
import { customAgentLaunch } from "../agent/agentPresets.js"
import type { Log } from "../types.js"

vi.mock("node:fs/promises", { spy: true })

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

it.each(["writeFile", "rename"] as const)(
  "keeps the saved sessions and leaves no file behind when %s fails",
  async (step) => {
    // Given a saved session
    const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
    const log = vi.fn<Log>()
    const path = join(folder, "sessions.json")
    const store = new AgentSessionStore(path, FAKE_LAUNCH, "/tmp", log)
    try {
      const existing = { sessionId: "existing", instructionsPending: false }
      await store.compareAndSet("keep", undefined, existing)

      // When the disk is full after a part of the next one was written
      vi.mocked({ writeFile, rename }[step]).mockImplementationOnce(
        async (staging: unknown) => {
          await appendFile(String(staging), "part")
          throw new Error("disk full")
        },
      )
      const next = { sessionId: "next", instructionsPending: true }
      expect(await store.compareAndSet("next", undefined, next)).toEqual({
        status: "failed",
      })

      // Then only the first is saved, until the next try
      expect(await readdir(folder)).toEqual(["sessions.json"])
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining("disk full"),
      )
      expect(await store.get("keep")).toEqual(existing)
      expect(await store.get("next")).toBeUndefined()
      expect(await store.compareAndSet("next", undefined, next)).toEqual({
        status: "saved",
      })
      expect(await store.get("next")).toEqual(next)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it.each(["is damaged", "cannot be read"])(
  "never replaces the sessions of other bridges when the file %s",
  async (problem) => {
    // Given
    const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
    const path = join(folder, "sessions.json")
    const saved =
      problem === "is damaged"
        ? '{"other-agent:/other":{"chat-1":"other-session"'
        : '{"other-agent:/other":{"chat-1":"other-session"}}'
    const log = vi.fn<Log>()
    const store = new AgentSessionStore(path, FAKE_LAUNCH, "/tmp", log)
    try {
      await writeFile(path, saved)
      if (problem === "cannot be read")
        vi.mocked(readFile).mockRejectedValueOnce(
          Object.assign(new Error("permission denied"), { code: "EACCES" }),
        )

      // When a session is saved
      const outcome = await store.compareAndSet("new", undefined, {
        sessionId: "new",
        instructionsPending: false,
      })

      // Then
      expect(outcome).toEqual({ status: "failed" })
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining("could not read agent sessions:"),
      )
      expect(await readdir(folder)).toEqual(["sessions.json"])
      expect(await readFile(path, "utf8")).toBe(saved)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it("distinguishes saved, conflict, and failed outcomes from compareAndSet", async () => {
  // Given a session store with an initial entry
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const path = join(folder, "sessions.json")
  const store = new AgentSessionStore(path, FAKE_LAUNCH, "/tmp", () => undefined)
  try {
    const first = { sessionId: "s1", instructionsPending: true }
    const second = { sessionId: "s2", instructionsPending: false }

    // When writing with matching and stale expectations
    const saved = await store.compareAndSet("c1", undefined, first)
    const conflict = await store.compareAndSet("c1", undefined, second)

    // Then saved and conflict carry distinct discriminated outcomes
    expect(saved).toEqual({ status: "saved" })
    expect(conflict).toEqual({ status: "conflict", current: first })
    expect(await store.get("c1")).toEqual(first)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("retries transient Windows EBUSY errors on readFile and rename", async () => {
  // Given a Windows platform and a store with an existing session
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const path = join(folder, "sessions.json")
  const store = new AgentSessionStore(path, FAKE_LAUNCH, "/tmp", () => undefined)
  const platformSpy = vi
    .spyOn(process, "platform", "get")
    .mockReturnValue("win32")
  try {
    const first = { sessionId: "s1", instructionsPending: false }
    expect(await store.compareAndSet("c1", undefined, first)).toEqual({
      status: "saved",
    })

    // When readFile and rename each hit a single transient EBUSY
    const second = { sessionId: "s2", instructionsPending: false }
    vi.mocked(readFile).mockRejectedValueOnce(
      Object.assign(new Error("busy read"), { code: "EBUSY" }),
    )
    vi.mocked(rename).mockRejectedValueOnce(
      Object.assign(new Error("busy rename"), { code: "EBUSY" }),
    )
    const outcome = await store.compareAndSet("c2", undefined, second)

    // Then both retries succeed and persist c2 without losing c1
    expect(outcome).toEqual({ status: "saved" })
    expect(await store.get("c1")).toEqual(first)
    expect(await store.get("c2")).toEqual(second)
  } finally {
    platformSpy.mockRestore()
    await rm(folder, { recursive: true, force: true })
  }
})
