import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { select } from "@inquirer/prompts"
import { render } from "@inquirer/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  agentOptionsOf,
  agentQuestionOf,
  installedAgents,
  readLastAgent,
  writeLastAgent,
} from "../agent/chooseAgent.js"

const tempDirs: string[] = []

const homeWith = (...folders: string[]): string => {
  const home = mkdtempSync(join(tmpdir(), "choose-agent-"))
  tempDirs.push(home)
  for (const folder of folders)
    mkdirSync(join(home, folder), { recursive: true })
  return home
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("choosing the agent connect runs", () => {
  it("finds runnable CLIs on PATH or in a user bin directory, including fresh installs", async () => {
    const home = homeWith(".gemini", ".local/bin", "tools")
    const windows = process.platform === "win32"
    for (const file of [
      join(home, "tools", windows ? "codex.cmd" : "codex"),
      join(home, ".local/bin", windows ? "claude.exe" : "claude"),
    ]) {
      writeFileSync(file, "", { mode: 0o755 })
    }
    expect([
      ...(await installedAgents(home, { PATH: join(home, "tools") })),
    ]).toEqual(["claude", "codex"])
  })

  it.skipIf(process.platform === "win32")(
    "ignores non-executable files and stale config folders",
    async () => {
      const home = homeWith(".codex", "bin")
      const file = join(home, "bin", "codex")
      writeFileSync(file, "")
      chmodSync(file, 0o644)
      expect(
        (await installedAgents(home, { PATH: join(home, "bin") })).size,
      ).toBe(0)
    },
  )

  it.skipIf(process.platform === "win32")(
    "does not mark Grok Build installed for an unrelated grok binary on PATH",
    async () => {
      // Given an unrelated executable named `grok` on PATH
      const home = homeWith("bin")
      const unrelated = join(home, "bin", "grok")
      writeFileSync(unrelated, '#!/bin/sh\necho "grok-log-parser 0.9.0"\n')
      chmodSync(unrelated, 0o755)

      // When checking installed agents
      const found = await installedAgents(home, { PATH: join(home, "bin") })

      // Then Grok Build is not falsely reported as installed
      expect(found.has("cursor")).toBe(false)

      // When replaced with a real Grok Build CLI
      writeFileSync(unrelated, '#!/bin/sh\necho "grok 1.0.122 (6601fc1d2a9d)"\n')
      chmodSync(unrelated, 0o755)
      const foundReal = await installedAgents(home, { PATH: join(home, "bin") })
      expect(foundReal.has("cursor")).toBe(true)
    },
  )

  it("runs the claude.exe behind an npm shim on Windows, never the shim", async () => {
    // Given npm's global folder, and a shim whose package is elsewhere
    const home = homeWith(
      "other",
      "npm/node_modules/@anthropic-ai/claude-code/bin",
    )
    const exe = join(
      home,
      "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
    )
    const shim = join(home, "npm", "claude.cmd")
    for (const file of [join(home, "other", "claude.cmd"), shim, exe])
      writeFileSync(file, "", { mode: 0o755 })
    const platform = vi.spyOn(process, "platform", "get")
    try {
      // When connect looks for Claude Code on Windows
      platform.mockReturnValue("win32")
      vi.resetModules()
      const { findAgentCli } = await import("../agent/agentPresets.js")
      const env = { PATH: join(home, "npm") }

      // Then it finds a file the adapter can spawn, unless the user names one
      expect(findAgentCli("claude", home, env)).toBe(exe)
      expect(
        findAgentCli("claude", home, { PATH: join(home, "other") }),
      ).toBeUndefined()
      expect(
        findAgentCli("claude", home, { ...env, CLAUDE_CODE_EXECUTABLE: shim }),
      ).toBe(shim)
    } finally {
      platform.mockRestore()
      vi.resetModules()
    }
  })

  it("asks for claude.exe when PATH has only a claude.cmd on Windows", async () => {
    // Given a shim whose package is elsewhere, as pnpm installs it
    const home = homeWith("pnpm")
    const shim = join(home, "pnpm", "claude.cmd")
    writeFileSync(shim, "", { mode: 0o755 })
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("APPDATA", "")
    vi.stubEnv("CLAUDE_CODE_EXECUTABLE", undefined)
    vi.stubEnv("PATH", join(home, "pnpm"))
    const platform = vi.spyOn(process, "platform", "get")
    try {
      platform.mockReturnValue("win32")
      vi.resetModules()
      const { resolveAgentLaunch } = await import("../agent/agentPresets.js")

      // When connect starts Claude Code
      const resolving = resolveAgentLaunch(
        { kind: "preset", id: "claude" },
        { log: vi.fn(), notify: vi.fn() },
      )

      // Then the user reads which file is missing and how to name it
      await expect(resolving).rejects.toThrow(
        `Found ${shim}, but connect needs the claude.exe of Claude Code. Set CLAUDE_CODE_EXECUTABLE to the absolute path of claude.exe, then run connect again. If you do not have a claude.exe, update Claude Code first.`,
      )
    } finally {
      platform.mockRestore()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it("offers the installed agents first, and preselects the last choice", () => {
    // When
    const firstRun = agentOptionsOf(new Set(["gemini", "codex"]), null)
    const later = agentOptionsOf(new Set(["gemini", "codex"]), "pi")

    // Then
    expect(firstRun.options.map((o) => o.id)).toEqual([
      "codex",
      "gemini",
      "claude",
      "cursor",
      "antigravity",
      "opencode",
      "pi",
      "copilot",
    ])
    expect(firstRun.options[0]).toEqual({
      id: "codex",
      label: "Codex",
      installed: true,
    })
    expect(firstRun.preselected).toBe("codex")
    expect(later.preselected).toBe("pi")
  })

  it("remembers the last agent, and ignores anything else in its file", async () => {
    // Given
    const path = join(homeWith(), "mcp-server", "last-agent")

    // When
    const before = await readLastAgent(path)
    await writeLastAgent("codex", path)
    const after = await readLastAgent(path)

    // Then
    expect(before).toBeNull()
    expect(after).toBe("codex")

    for (const invalid of [
      "not-an-agent\n",
      "",
      "   \n",
      "codex\nextra\n",
      "toString\n",
    ]) {
      writeFileSync(path, invalid, "utf8")
      expect(await readLastAgent(path)).toBeNull()
    }
  })

  it("asks with the installed agents first, and Enter takes the preselected one", async () => {
    // Given
    const { answer, events, getScreen } = await render(
      select,
      agentQuestionOf(new Set(["codex", "gemini"]), null),
    )

    // When
    const screen = getScreen()
    events.keypress("enter")

    // Then
    expect(screen).toContain("Select an agent to use in QuestDB Web Console")
    expect(screen.indexOf("Codex")).toBeLessThan(screen.indexOf("Claude Code"))
    expect(screen).toContain("installed")
    expect(await answer).toBe("codex")
  })
})
