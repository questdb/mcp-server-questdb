import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest"
import { runConnect } from "../agent/connect.js"
import { Logger } from "../logger.js"
import * as agentPresets from "../agent/agentPresets.js"
import * as ports from "../sessionStore.js"
import {
  saveWorkspaceTrust,
  confirmGeminiWorkspaceTrust,
  geminiWorkspaceTrust,
} from "../agent/geminiWorkspaceTrust.js"

vi.mock("@inquirer/prompts", () => ({ select: vi.fn() }))

let home: string
let workspace: string
let rules: string
const settings = (enabled: boolean) =>
  JSON.stringify({ security: { folderTrust: { enabled } } })
const readRules = (path = rules): Record<string, string> =>
  JSON.parse(readFileSync(path, "utf8")) as Record<string, string>
const mockPlatform = (platform: NodeJS.Platform): void => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  })
  onTestFinished(() => {
    if (original) Object.defineProperty(process, "platform", original)
  })
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "gemini-trust-")))
  workspace = join(home, "work", "folder")
  mkdirSync(join(home, ".gemini"))
  mkdirSync(workspace, { recursive: true })
  rules = join(home, ".gemini", "trustedFolders.json")
  vi.stubEnv("GEMINI_CLI_HOME", home)
  vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", join(home, "system.json"))
  vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", join(home, "defaults.json"))
  for (const key of [
    "GEMINI_RESTRICTED_MODE",
    "GEMINI_CLI_TRUST_WORKSPACE",
    "GEMINI_CLI_TRUSTED_FOLDERS_PATH",
    "SANDBOX",
  ])
    vi.stubEnv(key, undefined)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("Gemini connect preflight", () => {
  it("exits connect before allocating a port or starting the selected agent", async () => {
    vi.stubEnv("LOG_PATH", join(home, "logs"))
    const findPort = vi
      .spyOn(ports, "findFreePort")
      .mockRejectedValue(new Error("unexpected port allocation"))
    vi.spyOn(agentPresets, "resolveAgentLaunch").mockResolvedValue({
      id: "gemini",
      label: "Gemini CLI",
      command: "gemini",
      args: ["--acp"],
      env: {},
    })
    const remember = vi.fn()
    await expect(
      runConnect(
        {
          agent: { kind: "preset", id: "gemini" },
          workspace,
          consoleOrigin: "http://localhost:9000",
          consoleUrl: "http://localhost:9000",
          pinnedPort: null,
          openBrowser: true,
        },
        new Logger(),
        remember,
      ),
    ).rejects.toThrow(`/permissions trust ${workspace}`)
    expect(findPort).not.toHaveBeenCalled()
    expect(remember).not.toHaveBeenCalled()
  })

  it("requires a trust decision for the actual workspace and rejects adjacent paths", () => {
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
    writeFileSync(
      rules,
      JSON.stringify({ [workspace.slice(0, -1)]: "TRUST_FOLDER" }),
    )
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
  })

  it("uses Gemini's most specific folder or parent rule, including an explicit denial", () => {
    const sibling = join(home, "work", "other")
    writeFileSync(rules, JSON.stringify({ [sibling]: "TRUST_PARENT" }))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    writeFileSync(
      rules,
      JSON.stringify({
        [join(home, "work")]: "TRUST_FOLDER",
        [workspace]: "DO_NOT_TRUST",
      }),
    )
    expect(geminiWorkspaceTrust(workspace)).toBe("denied")
  })

  it.each(["once", "always", "cancel", "interrupt"])(
    "handles a saved denial with the user's chosen scope (%s)",
    async (answer) => {
      const input = process.stdin.isTTY
      const output = process.stdout.isTTY
      process.stdin.isTTY = process.stdout.isTTY = true
      onTestFinished(() => {
        process.stdin.isTTY = input
        process.stdout.isTTY = output
      })
      const saved = JSON.stringify({ [workspace]: "DO_NOT_TRUST" })
      writeFileSync(rules, saved)
      const childEnv: Record<string, string> = {}
      const { select } = await import("@inquirer/prompts")
      const prompt = vi.mocked(select)
      prompt.mockClear()
      if (answer === "interrupt")
        prompt.mockRejectedValueOnce(
          Object.assign(new Error("User force closed the prompt"), {
            name: "ExitPromptError",
          }),
        )
      else prompt.mockResolvedValueOnce(answer)
      // Cancelling is not a failure: connect exits 130 without a log pointer.
      expect(await confirmGeminiWorkspaceTrust(workspace, childEnv)).toBe(
        answer === "always" || answer === "once",
      )
      expect(childEnv).toEqual(
        answer === "once" ? { GEMINI_CLI_TRUST_WORKSPACE: "true" } : {},
      )
      expect(prompt.mock.calls[0][0].message).toContain("Do not trust")
      expect(prompt.mock.calls[0][0].default).toBe("cancel")
      expect(process.env.GEMINI_CLI_TRUST_WORKSPACE).toBeUndefined()
      if (answer === "always") {
        expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
        await confirmGeminiWorkspaceTrust(workspace, {})
        expect(prompt).toHaveBeenCalledTimes(1)
      } else expect(readFileSync(rules, "utf8")).toBe(saved)
    },
  )

  it("saves concurrent workspace decisions while retaining an inherited denial and unrelated entries", async () => {
    const other = join(home, "work", "other")
    mkdirSync(other)
    writeFileSync(
      rules,
      `{
 // keep the parent decision
 "${join(home, "work").replaceAll("\\", "\\\\")}": "DO_NOT_TRUST"
}
`,
    )
    await Promise.all([
      saveWorkspaceTrust(workspace, "denied"),
      saveWorkspaceTrust(other, "denied"),
    ])
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    expect(geminiWorkspaceTrust(other)).toBe("trusted")
    expect(geminiWorkspaceTrust(join(home, "work", "sibling"))).toBe("denied")
    expect(readFileSync(rules, "utf8")).toContain("// keep the parent decision")
  })

  it("creates the trust file on first use and refuses to overwrite a new denial", async () => {
    const custom = join(home, "custom", "trust.json")
    vi.stubEnv("GEMINI_CLI_TRUSTED_FOLDERS_PATH", custom)
    await saveWorkspaceTrust(workspace, "unknown")
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    const denied = JSON.stringify({ [workspace]: "DO_NOT_TRUST" })
    writeFileSync(custom, denied)
    await expect(saveWorkspaceTrust(workspace, "unknown")).rejects.toThrow(
      "rule changed",
    )
    expect(readFileSync(custom, "utf8")).toBe(denied)
  })

  it.skipIf(process.platform === "win32")(
    "resolves workspace symlinks using Gemini's trust-file override",
    () => {
      const alias = join(home, "alias")
      symlinkSync(workspace, alias)
      const custom = join(home, "trust.json")
      vi.stubEnv("GEMINI_CLI_TRUSTED_FOLDERS_PATH", custom)
      writeFileSync(custom, JSON.stringify({ [workspace]: "TRUST_FOLDER" }))
      expect(geminiWorkspaceTrust(alias)).toBe("trusted")
    },
  )

  it("honors session-only trust and restricted mode in Gemini's order", () => {
    vi.stubEnv("GEMINI_CLI_TRUST_WORKSPACE", "true")
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    vi.stubEnv("GEMINI_RESTRICTED_MODE", "true")
    expect(() => geminiWorkspaceTrust(workspace)).toThrow(
      "GEMINI_RESTRICTED_MODE=true",
    )
    vi.stubEnv("GEMINI_RESTRICTED_MODE", undefined)
    vi.stubEnv("GEMINI_CLI_TRUST_WORKSPACE", "false")
    writeFileSync(rules, JSON.stringify({ [workspace]: "TRUST_FOLDER" }))
    expect(() => geminiWorkspaceTrust(workspace)).toThrow(
      "GEMINI_CLI_TRUST_WORKSPACE=false",
    )
  })

  it("uses user settings, and only reads project settings after initial trust", () => {
    mkdirSync(join(workspace, ".gemini"))
    const local = join(workspace, ".gemini", "settings.json")
    writeFileSync(local, settings(false))
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
    writeFileSync(join(home, ".gemini", "settings.json"), settings(false))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    writeFileSync(local, settings(true))
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
  })

  it("reports a malformed trust file instead of pairing", () => {
    writeFileSync(rules, "not JSON")
    expect(() => geminiWorkspaceTrust(workspace)).toThrow(rules)
    writeFileSync(rules, JSON.stringify({ [workspace]: "yes" }))
    expect(() => geminiWorkspaceTrust(workspace)).toThrow(
      "Invalid Gemini CLI folder trust rule",
    )
  })

  it("preserves exact native path casing for fresh workspaces and child overrides", async () => {
    const parent = join(home, "MyWork")
    const child = join(parent, "SubDir")
    mkdirSync(child, { recursive: true })

    await saveWorkspaceTrust(child, "unknown")
    expect(readRules()).toEqual({ [child]: "TRUST_FOLDER" })
    expect(geminiWorkspaceTrust(child)).toBe("trusted")

    writeFileSync(rules, JSON.stringify({ [parent]: "DO_NOT_TRUST" }))
    expect(geminiWorkspaceTrust(child)).toBe("denied")
    await saveWorkspaceTrust(child, "denied")
    expect(readRules()).toEqual({
      [parent]: "DO_NOT_TRUST",
      [child]: "TRUST_FOLDER",
    })
    expect(geminiWorkspaceTrust(child)).toBe("trusted")
    expect(geminiWorkspaceTrust(join(parent, "OtherDir"))).toBe("denied")
  })

  it.skipIf(process.platform === "win32")(
    "updates symlink aliases in place and writes real native paths for fresh symlinks",
    async () => {
      const realMixed = join(home, "MyWork", "SubDir")
      mkdirSync(realMixed, { recursive: true })
      const alias = join(home, "WorkLink")
      symlinkSync(realMixed, alias)

      await saveWorkspaceTrust(alias, "unknown")
      expect(readRules()).toEqual({ [realMixed]: "TRUST_FOLDER" })
      expect(geminiWorkspaceTrust(alias)).toBe("trusted")
      expect(geminiWorkspaceTrust(realMixed)).toBe("trusted")

      writeFileSync(rules, JSON.stringify({ [alias]: "DO_NOT_TRUST" }))
      expect(geminiWorkspaceTrust(realMixed)).toBe("denied")
      await saveWorkspaceTrust(realMixed, "denied")
      expect(readRules()).toEqual({ [alias]: "TRUST_FOLDER" })
      expect(geminiWorkspaceTrust(realMixed)).toBe("trusted")
      expect(geminiWorkspaceTrust(alias)).toBe("trusted")

      writeFileSync(rules, JSON.stringify({ [realMixed]: "DO_NOT_TRUST" }))
      expect(geminiWorkspaceTrust(alias)).toBe("denied")
      await saveWorkspaceTrust(alias, "denied")
      expect(readRules()).toEqual({ [realMixed]: "TRUST_FOLDER" })

      const otherDir = join(home, "OtherLinks")
      mkdirSync(otherDir)
      const otherAlias = join(otherDir, "LinkToWork")
      symlinkSync(realMixed, otherAlias)
      writeFileSync(rules, JSON.stringify({ [otherAlias]: "TRUST_PARENT" }))
      expect(geminiWorkspaceTrust(realMixed)).toBe("unknown")
      await saveWorkspaceTrust(realMixed, "unknown")
      expect(readRules()).toEqual({
        [otherAlias]: "TRUST_PARENT",
        [realMixed]: "TRUST_FOLDER",
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "does not match or reuse lowercased keys on darwin",
    async () => {
      mockPlatform("darwin")
      const input = process.stdin.isTTY
      const output = process.stdout.isTTY
      process.stdin.isTTY = process.stdout.isTTY = true
      onTestFinished(() => {
        process.stdin.isTTY = input
        process.stdout.isTTY = output
      })

      const mixed = join(home, "MyWork", "SubDir")
      mkdirSync(mixed, { recursive: true })
      const lowered = mixed.toLowerCase()
      expect(lowered).not.toBe(mixed)

      writeFileSync(rules, JSON.stringify({ [lowered]: "TRUST_FOLDER" }))
      expect(geminiWorkspaceTrust(mixed)).toBe("unknown")

      const { select } = await import("@inquirer/prompts")
      const prompt = vi.mocked(select)
      prompt.mockClear()
      prompt.mockResolvedValueOnce("always")

      const childEnv: Record<string, string> = {}
      expect(await confirmGeminiWorkspaceTrust(mixed, childEnv)).toBe(true)
      expect(prompt).toHaveBeenCalledTimes(1)
      expect(childEnv).toEqual({})
      expect(readRules()).toEqual({
        [lowered]: "TRUST_FOLDER",
        [mixed]: "TRUST_FOLDER",
      })
      expect(geminiWorkspaceTrust(mixed)).toBe("trusted")
      expect(await confirmGeminiWorkspaceTrust(mixed, {})).toBe(true)
      expect(prompt).toHaveBeenCalledTimes(1)
    },
  )

  it("matches case-insensitively on win32 while still persisting exact native casing", async () => {
    mockPlatform("win32")
    const mixed = join(home, "MyWork", "SubDir")
    mkdirSync(mixed, { recursive: true })
    const lowered = mixed.toLowerCase()
    expect(lowered).not.toBe(mixed)

    await saveWorkspaceTrust(mixed, "unknown")
    expect(readRules()).toEqual({ [mixed]: "TRUST_FOLDER" })

    writeFileSync(rules, JSON.stringify({ [lowered]: "TRUST_FOLDER" }))
    expect(geminiWorkspaceTrust(mixed)).toBe("trusted")

    writeFileSync(rules, JSON.stringify({ [lowered]: "DO_NOT_TRUST" }))
    expect(geminiWorkspaceTrust(mixed)).toBe("denied")
    await saveWorkspaceTrust(mixed, "denied")
    expect(readRules()).toEqual({ [lowered]: "TRUST_FOLDER" })
    expect(geminiWorkspaceTrust(mixed)).toBe("trusted")
  })
})
