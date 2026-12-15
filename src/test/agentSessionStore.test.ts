import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { AgentSessionStore } from "../agent/agentSessionStore.js"

it("keeps concurrent bridges' conversations without reviving deleted sessions", async () => {
  // Given two bridges sharing the same agent and workspace
  const folder = await mkdtemp(join(tmpdir(), "agent-sessions-"))
  const open = async () => {
    const store = new AgentSessionStore(
      join(folder, "sessions.json"),
      "fake:/tmp",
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
