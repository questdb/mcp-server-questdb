import { execFileSync } from "node:child_process"
import { createServer } from "node:net"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type PathLike,
  type Stats,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, parse } from "node:path"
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

const { realFs, realChildProcess } = vi.hoisted(() => ({
  realFs: {} as {
    -readonly [K in "lstatSync" | "statSync"]: (typeof import("node:fs"))[K]
  },
  realChildProcess: {} as {
    -readonly [K in "execFileSync"]: (typeof import("node:child_process"))[K]
  },
}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  realFs.lstatSync = actual.lstatSync
  realFs.statSync = actual.statSync
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    statSync: vi.fn(actual.statSync),
  }
})

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  realChildProcess.execFileSync = actual.execFileSync
  return {
    ...actual,
    execFileSync: vi.fn(actual.execFileSync),
  }
})

vi.mock("@inquirer/prompts", () => ({ select: vi.fn() }))

type StatOverride = {
  lstatUid?: number
  statUid?: number
  mode?: number
}

const cloneStats = (
  stats: Stats,
  overrides: Partial<Pick<Stats, "uid" | "mode">>,
): Stats =>
  Object.assign(
    Object.create(Object.getPrototypeOf(stats) as object) as Stats,
    stats,
    overrides,
  )

const mockRootOwnedPosixStats = (
  overrides: Record<string, StatOverride> = {},
): void => {
  vi.mocked(statSync).mockImplementation((target: PathLike) => {
    const actual = realFs.statSync(target)
    const override = overrides[String(target)]
    return cloneStats(actual, {
      uid: override?.statUid ?? 0,
      mode: override?.mode ?? actual.mode & ~0o022,
    })
  })
  vi.mocked(lstatSync).mockImplementation((target: PathLike) => {
    const actual = realFs.lstatSync(target)
    const override = overrides[String(target)]
    return cloneStats(actual, {
      uid: override?.lstatUid ?? 0,
      mode: override?.mode ?? actual.mode & ~0o022,
    })
  })
}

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
  vi.mocked(lstatSync).mockReset().mockImplementation(realFs.lstatSync)
  vi.mocked(statSync).mockReset().mockImplementation(realFs.statSync)
  vi.mocked(execFileSync)
    .mockReset()
    .mockImplementation(realChildProcess.execFileSync)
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
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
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

  it("fails immediately on a taken pinned port for gemini without creating the workspace or prompting trust", async () => {
    // Given an occupied loopback TCP port and a workspace directory that does not exist yet
    vi.stubEnv("LOG_PATH", join(home, "logs"))
    const blocker = createServer()
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve))
    onTestFinished(
      () => new Promise<void>((resolve) => blocker.close(() => resolve())),
    )
    const address = blocker.address()
    if (!address || typeof address === "string") throw new Error("no port")
    const freshWorkspace = join(home, "uncreated-workspace")
    const resolveSpy = vi.spyOn(agentPresets, "resolveAgentLaunch")
    const { select } = await import("@inquirer/prompts")
    vi.mocked(select).mockClear()
    const remember = vi.fn()

    // When connect runs for gemini pinned to the occupied port
    let caught: (Error & { code?: string }) | null = null
    try {
      await runConnect(
        {
          agent: { kind: "preset", id: "gemini" },
          workspace: freshWorkspace,
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
          pinnedPort: {
            port: address.port,
            by: { name: "--port", unpin: "leave out --port" },
          },
          openBrowser: false,
        },
        new Logger(),
        remember,
      )
    } catch (err) {
      caught = err as Error & { code?: string }
    }

    // Then it fails immediately with port-pinned-in-use and leaves zero preflight side effects
    expect(caught?.code).toBe("port-pinned-in-use")
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(existsSync(freshWorkspace)).toBe(false)
    expect(select).not.toHaveBeenCalled()
    expect(existsSync(rules)).toBe(false)
    expect(remember).not.toHaveBeenCalled()
  })

  it("releases a free pinned port when gemini preflight fails after bind", async () => {
    // Given a free loopback port and an untrusted workspace in non-TTY mode
    vi.stubEnv("LOG_PATH", join(home, "logs"))
    const freePort = await ports.findFreePort()
    vi.spyOn(agentPresets, "resolveAgentLaunch").mockResolvedValue({
      id: "gemini",
      label: "Gemini CLI",
      command: "gemini",
      args: ["--acp"],
      env: {},
    })
    const remember = vi.fn()

    // When connect runs for gemini on that pinned port and preflight rejects
    await expect(
      runConnect(
        {
          agent: { kind: "preset", id: "gemini" },
          workspace,
          isDefaultWorkspace: false,
          consoleUrl: "http://localhost:9000",
          isDefaultConsoleUrl: false,
          pinnedPort: {
            port: freePort,
            by: { name: "--port", unpin: "leave out --port" },
          },
          openBrowser: false,
        },
        new Logger(),
        remember,
      ),
    ).rejects.toThrow(`/permissions trust ${workspace}`)

    // Then the bound WS server is closed and the port can be bound again immediately
    expect(remember).not.toHaveBeenCalled()
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject)
      probe.listen(freePort, "127.0.0.1", resolve)
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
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

  it("matches case-insensitively on win32 only, while still persisting exact native casing", async () => {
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

    mockPlatform("darwin")
    expect(geminiWorkspaceTrust(mixed)).toBe("unknown")
  })

  it("rejects non-root-owned or group/world-writable managed files and ancestors on POSIX", () => {
    mockPlatform("linux")
    const managedParent = join(home, "managed")
    const managedDir = join(managedParent, "nested")
    const managedFile = join(managedDir, "settings.json")
    mkdirSync(managedDir, { recursive: true })
    writeFileSync(managedFile, settings(false))
    vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", managedFile)

    mockRootOwnedPosixStats({
      [managedFile]: { mode: 0o100644 },
      [managedDir]: { mode: 0o040755 },
      [managedParent]: { mode: 0o040755 },
    })
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    mockRootOwnedPosixStats({ [managedFile]: { lstatUid: 0, statUid: 1000 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [managedFile]: { lstatUid: 1000, statUid: 0 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [managedFile]: { mode: 0o100664 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [managedFile]: { mode: 0o100646 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({
      [managedParent]: { lstatUid: 1000, statUid: 1000 },
    })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [managedParent]: { mode: 0o040775 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [managedDir]: { mode: 0o040757 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    mockRootOwnedPosixStats({ [parse(managedFile).root]: { mode: 0o040777 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
  })

  it.skipIf(process.platform === "win32")(
    "checks both sides of a symlinked managed settings file on POSIX",
    () => {
      mockPlatform("linux")
      const realDir = join(home, "real-policy")
      const realFile = join(realDir, "settings.json")
      const linkDir = join(home, "link-policy")
      const linkFile = join(linkDir, "settings.json")
      mkdirSync(realDir)
      mkdirSync(linkDir)
      writeFileSync(realFile, settings(false))
      symlinkSync(realFile, linkFile)
      vi.stubEnv("GEMINI_CLI_SYSTEM_SETTINGS_PATH", linkFile)

      mockRootOwnedPosixStats()
      expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

      mockRootOwnedPosixStats({ [linkDir]: { mode: 0o040775 } })
      expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

      mockRootOwnedPosixStats({ [linkFile]: { lstatUid: 1000, statUid: 0 } })
      expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

      mockRootOwnedPosixStats({ [realDir]: { mode: 0o040757 } })
      expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

      mockRootOwnedPosixStats({ [realFile]: { lstatUid: 0, statUid: 1000 } })
      expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
    },
  )

  it("lets managed settings.json override both user and workspace folderTrust settings", () => {
    mockPlatform("linux")
    const systemFile = join(home, "system.json")
    const userFile = join(home, ".gemini", "settings.json")
    const localDir = join(workspace, ".gemini")
    const localFile = join(localDir, "settings.json")
    mkdirSync(localDir)
    mockRootOwnedPosixStats()

    // Managed false overrides both user true and workspace true.
    writeFileSync(systemFile, settings(false))
    writeFileSync(userFile, settings(true))
    writeFileSync(localFile, settings(true))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    // Even without user settings, workspace true cannot override a managed false policy.
    rmSync(userFile)
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    // Managed true overrides both user false and workspace false.
    writeFileSync(systemFile, settings(true))
    writeFileSync(userFile, settings(false))
    writeFileSync(localFile, settings(false))
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
    writeFileSync(rules, JSON.stringify({ [workspace]: "TRUST_FOLDER" }))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
  })

  it("falls back to managed system-defaults.json when user settings omit folderTrust", () => {
    mockPlatform("linux")
    const defaultsFile = join(home, "defaults.json")
    const userFile = join(home, ".gemini", "settings.json")
    const localDir = join(workspace, ".gemini")
    const localFile = join(localDir, "settings.json")
    mkdirSync(localDir)
    mockRootOwnedPosixStats()

    writeFileSync(defaultsFile, settings(false))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    // User settings without folderTrust still fall back to system-defaults.json.
    writeFileSync(userFile, JSON.stringify({ security: {} }))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    // Explicit user folderTrust beats system-defaults.json.
    writeFileSync(userFile, settings(true))
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    // Workspace settings can re-enable trust when disablement came from system-defaults.json.
    rmSync(userFile)
    writeFileSync(localFile, settings(true))
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")
    rmSync(localFile)
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

    // Untrusted system-defaults.json is rejected and defaults back to enabled.
    mockRootOwnedPosixStats({ [defaultsFile]: { mode: 0o100664 } })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    // When GEMINI_CLI_SYSTEM_DEFAULTS_PATH is unset, system-defaults.json sits beside system settings.
    const customSystemDir = join(home, "etc-gemini")
    mkdirSync(customSystemDir)
    writeFileSync(
      join(customSystemDir, "system-defaults.json"),
      settings(false),
    )
    vi.stubEnv(
      "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
      join(customSystemDir, "settings.json"),
    )
    vi.stubEnv("GEMINI_CLI_SYSTEM_DEFAULTS_PATH", undefined)
    mockRootOwnedPosixStats()
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
  })

  it("invokes PowerShell ACL checks and handles exit statuses under win32", () => {
    mockPlatform("win32")
    const systemFile = join(home, "system.json")
    const defaultsFile = join(home, "defaults.json")
    writeFileSync(systemFile, settings(false))

    vi.mocked(execFileSync).mockReturnValue(Buffer.alloc(0))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    expect(execFileSync).toHaveBeenCalledTimes(1)
    const checkedPaths = JSON.parse(
      vi.mocked(execFileSync).mock.calls[0][2]?.input as string,
    ) as string[]
    expect(checkedPaths).toContain(systemFile)
    expect(checkedPaths).toContain(home)
    expect(checkedPaths).not.toContain(parse(systemFile).root)

    // Non-zero PowerShell exit rejects the managed file without throwing.
    vi.mocked(execFileSync).mockImplementation(() => {
      throw Object.assign(new Error("Command failed"), { status: 1 })
    })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    // Spawn/timeout failure also rejects system-defaults.json safely.
    rmSync(systemFile)
    writeFileSync(defaultsFile, settings(false))
    vi.mocked(execFileSync).mockImplementation(() => {
      throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" })
    })
    expect(geminiWorkspaceTrust(workspace)).toBe("unknown")

    vi.mocked(execFileSync).mockReturnValue(Buffer.alloc(0))
    expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
  })

  it.skipIf(process.platform === "win32")(
    "preserves an existing-target trust-file symlink when updating rules",
    async () => {
      const dotfiles = join(home, "dotfiles")
      const target = join(dotfiles, "trustedFolders.json")
      const other = join(home, "work", "other")
      mkdirSync(dotfiles)
      mkdirSync(other)
      writeFileSync(target, JSON.stringify({ [other]: "TRUST_FOLDER" }))
      symlinkSync(target, rules)

      await saveWorkspaceTrust(workspace, "unknown")

      expect(lstatSync(rules).isSymbolicLink()).toBe(true)
      expect(readlinkSync(rules)).toBe(target)
      expect(readRules(target)).toEqual({
        [other]: "TRUST_FOLDER",
        [workspace]: "TRUST_FOLDER",
      })
      expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    },
  )

  it.skipIf(process.platform === "win32")(
    "creates the target and preserves dangling absolute, relative, and multi-hop trust-file symlinks",
    async () => {
      const input = process.stdin.isTTY
      const output = process.stdout.isTTY
      process.stdin.isTTY = process.stdout.isTTY = true
      onTestFinished(() => {
        process.stdin.isTTY = input
        process.stdout.isTTY = output
      })

      // Absolute dangling symlink at ~/.gemini/trustedFolders.json via interactive prompt.
      const dotfiles = join(home, "dotfiles")
      mkdirSync(dotfiles)
      const absTarget = join(dotfiles, "trustedFolders.json")
      symlinkSync(absTarget, rules)

      const { select } = await import("@inquirer/prompts")
      vi.mocked(select).mockClear()
      vi.mocked(select).mockResolvedValueOnce("always")

      expect(await confirmGeminiWorkspaceTrust(workspace, {})).toBe(true)
      expect(lstatSync(rules).isSymbolicLink()).toBe(true)
      expect(readlinkSync(rules)).toBe(absTarget)
      expect(existsSync(absTarget)).toBe(true)
      expect(readRules(absTarget)).toEqual({ [workspace]: "TRUST_FOLDER" })
      expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

      // Relative dangling symlink inside a symlinked parent directory resolves against realpath(dirname).
      const realGemini = join(home, "real-gemini")
      const linkGemini = join(home, "link-gemini")
      mkdirSync(realGemini)
      symlinkSync(realGemini, linkGemini)
      const relLink = join(linkGemini, "trustedFolders.json")
      const relLinkTarget = "../dotfiles/relative-trust.json"
      const relFinalTarget = join(dotfiles, "relative-trust.json")
      symlinkSync(relLinkTarget, join(realGemini, "trustedFolders.json"))
      vi.stubEnv("GEMINI_CLI_TRUSTED_FOLDERS_PATH", relLink)

      await saveWorkspaceTrust(workspace, "unknown")
      expect(lstatSync(relLink).isSymbolicLink()).toBe(true)
      expect(readlinkSync(relLink)).toBe(relLinkTarget)
      expect(existsSync(relFinalTarget)).toBe(true)
      expect(readRules(relFinalTarget)).toEqual({ [workspace]: "TRUST_FOLDER" })
      expect(geminiWorkspaceTrust(workspace)).toBe("trusted")

      // Multi-hop dangling symlink chain mixing absolute and relative links.
      const hopDir = join(home, "hops")
      const finalDir = join(home, "final")
      mkdirSync(hopDir)
      mkdirSync(finalDir)
      const hop1 = join(hopDir, "hop1.json")
      const chainEntry = join(home, "chain-entry.json")
      const chainFinal = join(finalDir, "chained.json")
      symlinkSync("../final/chained.json", hop1)
      symlinkSync(hop1, chainEntry)
      vi.stubEnv("GEMINI_CLI_TRUSTED_FOLDERS_PATH", chainEntry)

      await saveWorkspaceTrust(workspace, "unknown")
      expect(lstatSync(chainEntry).isSymbolicLink()).toBe(true)
      expect(readlinkSync(chainEntry)).toBe(hop1)
      expect(lstatSync(hop1).isSymbolicLink()).toBe(true)
      expect(readlinkSync(hop1)).toBe("../final/chained.json")
      expect(existsSync(chainFinal)).toBe(true)
      expect(readRules(chainFinal)).toEqual({ [workspace]: "TRUST_FOLDER" })
      expect(geminiWorkspaceTrust(workspace)).toBe("trusted")
    },
  )
})
