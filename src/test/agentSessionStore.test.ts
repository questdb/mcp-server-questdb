import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { AgentSessionStore } from "../agent/agentSessionStore.js"
import { customAgentLaunch } from "../agent/agentPresets.js"

it("resumes each custom launcher separately in the same workspace and conversation", async () => {
  // Given two profiles of the same executable and a second executable
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const open = async (command: string, workspace = folder) => {
    const store = new AgentSessionStore(
      join(folder, "sessions.json"),
      customAgentLaunch(command, "Agent"),
      workspace,
      () => undefined,
    )
    await store.load()
    return store
  }
  try {
    // When the user switches agents in the same conversation
    await (await open("/bin/a --one")).set("chat", "first", true)
    await (await open("/bin/a --two")).set("chat", "second")
    await (await open("/bin/b --one")).set("chat", "third")

    // Then the original session and its pending instructions survive
    const first = await open("/bin/a --one")
    expect(first.get("chat")).toBe("first")
    expect(first.instructionsPending("chat")).toBe(true)
    expect((await open("/bin/a --two")).get("chat")).toBe("second")
    expect((await open("/bin/b --one")).get("chat")).toBe("third")
    expect(
      (await open("/bin/a --one", "elsewhere")).get("chat"),
    ).toBeUndefined()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it("keeps concurrent bridges' conversations without reviving deleted sessions", async () => {
  // Given two bridges sharing the same agent and workspace
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const open = async () => {
    const store = new AgentSessionStore(
      join(folder, "sessions.json"),
      { id: "fake", label: "Fake Agent", command: "fake", args: [], env: {} },
      "/tmp",
      () => undefined,
    )
    await store.load()
    return store
  }
  try {
    const first = await open()
    await first.set("old", "retired")
    const second = await open()

    // When one removes a session and both save from different snapshots
    await first.delete("old")
    await Promise.all([first.set("a", "one", true), second.set("b", "two")])

    // Then a restart recovers both mappings and only the pending instructions
    const restarted = await open()
    expect(restarted.get("a")).toBe("one")
    expect(restarted.instructionsPending("a")).toBe(true)
    expect(restarted.get("b")).toBe("two")
    expect(restarted.instructionsPending("b")).toBe(false)
    expect(restarted.get("old")).toBeUndefined()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
