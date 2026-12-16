import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { AgentSessionStore } from "../agent/agentSessionStore.js"
import { customAgentLaunch } from "../agent/agentPresets.js"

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
    const first = { sessionId: "first", instructionsPending: true }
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
