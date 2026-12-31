import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  agentInstallOf,
  ensureAgentInstalled,
} from "../agent/agentInstaller.js"
import {
  AgentNotRunnable,
  ALL_AGENT_IDS,
  resolveAgentLaunch,
  type AgentLaunch,
} from "../agent/agentPresets.js"
import {
  needsWindowsShell,
  spawnArgsOf,
  spawnCommandOf,
} from "../agent/acpAgentProcess.js"
import { mcpAuthorizationFor } from "../agent/connect.js"

vi.mock("../agent/agentInstaller.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent/agentInstaller.js")>()),
  ensureAgentInstalled: vi.fn(),
}))

describe("the Antigravity preset", () => {
  it.each([
    ["test-only-key", "gemini-api-key"],
    [undefined, undefined],
  ])(
    "uses the installed agy and selects API key authentication only with a key",
    async (key, expectedMethod) => {
      // Given a user-installed CLI, with or without an exported AI Studio key
      const bin = mkdtempSync(join(tmpdir(), "agy-bin-"))
      const command = join(
        bin,
        process.platform === "win32" ? "agy.exe" : "agy",
      )
      writeFileSync(command, "", { mode: 0o755 })
      vi.stubEnv("PATH", bin)
      vi.stubEnv("GEMINI_API_KEY", key)
      try {
        // When
        const launch = await resolveAgentLaunch(
          { kind: "preset", id: "antigravity" },
          { log: vi.fn(), notify: vi.fn() },
        )

        // Then the key stays in the inherited environment
        expect(launch.command).toBe(command)
        expect(launch.args).toEqual(["acp"])
        expect(launch.authMethodId).toBe(expectedMethod)
        expect(launch.env).toEqual({})
      } finally {
        vi.unstubAllEnvs()
        rmSync(bin, { recursive: true, force: true })
      }
    },
  )
})

describe("the Grok Build / Cursor preset", () => {
  const folders: string[] = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  const emptyHome = () => {
    const home = mkdtempSync(join(tmpdir(), "cursor-home-"))
    folders.push(home)
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("GROK_HOME", undefined)
    vi.stubEnv("GROK_BIN_DIR", undefined)
    vi.stubEnv("LOCALAPPDATA", undefined)
    return home
  }

  const writeExecutable = (
    dir: string,
    name: string,
    script: string,
  ): string => {
    mkdirSync(dir, { recursive: true })
    const command = join(dir, name)
    writeFileSync(command, `#!/bin/sh\n${script}\n`)
    chmodSync(command, 0o755)
    return command
  }

  // A classic Cursor CLI in ~/.local/bin, where its installer puts it,
  // answering `--version` with a date build and `help acp` with `helpAcp`.
  const installCursor = (
    home: string,
    helpAcp: string,
    version = `echo "2026.12.29-c9d2c23"`,
  ): string =>
    writeExecutable(
      join(home, ".local", "bin"),
      "cursor-agent",
      `if [ "$1" = "--version" ]; then\n${version}\nexit 0\nfi\nif [ "$1 $2" = "help acp" ]; then\n${helpAcp}\nfi`,
    )

  const installGrok = (
    dir: string,
    name = "grok",
    version = `echo "grok 1.0.122 (6601fc1d2a9d)"`,
  ): string =>
    writeExecutable(
      dir,
      name,
      `if [ "$1" = "--version" ]; then\n${version}\nexit 0\nfi`,
    )

  const resolveCursor = (log = vi.fn(), preferLegacy = false) =>
    resolveAgentLaunch(
      preferLegacy
        ? { kind: "preset", id: "cursor", preferLegacy: true }
        : { kind: "preset", id: "cursor" },
      { log, notify: vi.fn() },
    )

  it.skipIf(process.platform === "win32")(
    "runs the native Grok Build CLI from ~/.grok/bin with per-conversation process isolation",
    async () => {
      // Given the native Grok Build CLI in ~/.grok/bin
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installGrok(join(home, ".grok", "bin"))

      // When resolving the default preset
      const resolved = await resolveCursor()

      // Then it launches native Grok Build ACP with id "grok" and processPerConversation
      expect(resolved).toEqual({
        id: "grok",
        label: "Grok Build",
        command,
        args: ["agent", "--no-leader", "stdio"],
        env: {},
        processPerConversation: true,
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "honors GROK_HOME and GROK_BIN_DIR when discovering native Grok Build",
    async () => {
      // Given Grok Build installed under custom GROK_HOME/bin and later overridden by GROK_BIN_DIR
      const home = emptyHome()
      const customHome = join(home, "custom-grok-home")
      const homeBinCmd = installGrok(join(customHome, "bin"))
      vi.stubEnv("PATH", "")
      vi.stubEnv("GROK_HOME", customHome)

      // When resolving with GROK_HOME alone
      const fromGrokHome = await resolveCursor()

      // Then it finds <GROK_HOME>/bin/grok
      expect(fromGrokHome).toMatchObject({
        id: "grok",
        label: "Grok Build",
        command: homeBinCmd,
        args: ["agent", "--no-leader", "stdio"],
        processPerConversation: true,
      })

      // When GROK_BIN_DIR is also set
      const customBin = join(home, "custom-grok-bin")
      const binDirCmd = installGrok(customBin)
      vi.stubEnv("GROK_BIN_DIR", customBin)
      const fromBinDir = await resolveCursor()

      // Then GROK_BIN_DIR takes precedence over GROK_HOME/bin
      expect(fromBinDir).toMatchObject({
        id: "grok",
        label: "Grok Build",
        command: binDirCmd,
        args: ["agent", "--no-leader", "stdio"],
        processPerConversation: true,
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "prefers native Grok Build by default and classic Cursor CLI when preferLegacy is set",
    async () => {
      // Given both native Grok Build and classic Cursor CLI installed
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const grokCmd = installGrok(join(home, ".grok", "bin"))
      const cursorCmd = installCursor(home, `echo "Usage: agent acp [options]"`)

      // When resolving default vs preferLegacy (--agent cursor)
      const defaultLaunch = await resolveCursor()
      const legacyLaunch = await resolveCursor(vi.fn(), true)

      // Then default picks native Grok Build and preferLegacy picks classic Cursor
      expect(defaultLaunch).toMatchObject({
        id: "grok",
        label: "Grok Build",
        command: grokCmd,
        args: ["agent", "--no-leader", "stdio"],
        processPerConversation: true,
      })
      expect(legacyLaunch).toMatchObject({
        id: "cursor",
        label: "Grok Build",
        command: cursorCmd,
        args: ["acp"],
        authMethodId: "cursor_login",
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "falls back to native Grok Build when preferLegacy is set and only Grok Build is installed",
    async () => {
      // Given only native Grok Build installed
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const grokCmd = installGrok(join(home, ".grok", "bin"))

      // When resolving with preferLegacy (--agent cursor)
      const resolved = await resolveCursor(vi.fn(), true)

      // Then it falls back cleanly to native Grok Build
      expect(resolved).toMatchObject({
        id: "grok",
        label: "Grok Build",
        command: grokCmd,
        args: ["agent", "--no-leader", "stdio"],
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "detects a cursor-agent binary switched to the Grok channel via --version",
    async () => {
      // Given ~/.local/bin/cursor-agent reporting a Grok CLI version
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installGrok(join(home, ".local", "bin"), "cursor-agent")

      // When resolving with preferLegacy
      const resolved = await resolveCursor(vi.fn(), true)

      // Then it uses native Grok Build ACP arguments rather than classic `acp`
      expect(resolved).toMatchObject({
        id: "grok",
        label: "Grok Build",
        command,
        args: ["agent", "--no-leader", "stdio"],
        processPerConversation: true,
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "skips an unrelated grok tool on PATH and falls through to a real Grok Build or Cursor CLI",
    async () => {
      // Given an unrelated `grok` binary on PATH alongside a real classic Cursor CLI
      const home = emptyHome()
      const unrelatedBin = join(home, "unrelated")
      const unrelatedGrok = writeExecutable(
        unrelatedBin,
        "grok",
        `echo "grok-log-parser 0.9.0"`,
      )
      vi.stubEnv("PATH", unrelatedBin)
      const cursorCmd = installCursor(home, `echo "Usage: agent acp [options]"`)
      const log = vi.fn()

      // When resolving the preset
      const resolved = await resolveCursor(log)

      // Then the unrelated grok is skipped with a warning and classic Cursor is launched
      expect(resolved).toMatchObject({
        id: "cursor",
        label: "Grok Build",
        command: cursorCmd,
        args: ["acp"],
      })
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`skipping ${unrelatedGrok}`),
      )
    },
  )

  it.skipIf(process.platform === "win32")(
    "ignores generic agent on arbitrary PATH and desktop launchers",
    async () => {
      // Given arbitrary PATH executables named agent, cursor, grok-build, and code
      const home = emptyHome()
      const pathBin = join(home, "bin")
      for (const name of ["agent", "cursor", "grok-build", "code"]) {
        installGrok(pathBin, name)
      }
      vi.stubEnv("PATH", pathBin)

      // When resolving the preset
      const resolving = resolveCursor()

      // Then none of them are launched
      await expect(resolving).rejects.toThrow(
        /Could not find Grok Build \(grok or cursor-agent\)/,
      )
    },
  )

  it.skipIf(process.platform === "win32")(
    "runs the user's classic Cursor CLI from ~/.local/bin, signing in with cursor_login",
    async () => {
      // Given a classic Cursor CLI that has ACP
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installCursor(home, `echo "Usage: agent acp [options]"`)

      // When
      const resolved = await resolveCursor()

      // Then
      expect(resolved).toMatchObject({
        id: "cursor",
        label: "Grok Build",
        command,
        args: ["acp"],
        authMethodId: "cursor_login",
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "asks to update a classic Cursor CLI too old to have ACP",
    async () => {
      // Given a classic Cursor CLI that answers `help acp` with its general help
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      installCursor(home, `echo "Usage: agent [options] [command] [prompt...]"`)

      // When
      const resolving = resolveCursor()

      // Then
      await expect(resolving).rejects.toThrow(
        "Your Cursor CLI is too old to work with the QuestDB Web Console. Update it with `cursor-agent update` or install the Grok Build CLI, then run the connect command again.",
      )
    },
  )

  it.skipIf(process.platform === "win32")(
    "starts a classic Cursor CLI whose version cannot be checked, and logs why",
    async () => {
      // Given a classic Cursor CLI that fails to answer `help acp`
      const home = emptyHome()
      vi.stubEnv("PATH", "")
      const command = installCursor(home, "exit 3")
      const log = vi.fn()

      // When
      const resolved = await resolveCursor(log)

      // Then
      expect(resolved.command).toBe(command)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`could not check ${command}`),
      )
    },
  )

  it("explains how to install the Grok Build CLI when it is missing", async () => {
    // Given
    emptyHome()
    vi.stubEnv("PATH", "")

    // When
    const resolving = resolveCursor()

    // Then
    await expect(resolving).rejects.toThrow(
      /Could not find Grok Build \(grok or cursor-agent\)/,
    )
  })
})

describe.skipIf(process.platform === "win32")("the Gemini preset", () => {
  let bin: string
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "gemini-bin-"))
    vi.stubEnv("PATH", bin)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(bin, { recursive: true, force: true })
  })

  // A Gemini CLI that answers `--version` with `answer`.
  const installGemini = (answer: string): string => {
    const command = join(bin, "gemini")
    writeFileSync(
      command,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n${answer}\nfi\n`,
    )
    chmodSync(command, 0o755)
    return command
  }

  const resolveGemini = (log = vi.fn()) =>
    resolveAgentLaunch(
      { kind: "preset", id: "gemini" },
      { log, notify: vi.fn() },
    )

  it.each([
    "0.61.0",
    "0.67.0",
    "0.67.0-nightly.20261104.g89e9d25d6",
    "0.68.0",
    "0.69.0",
    "0.69.0-preview.0",
    "0.71.0-nightly.20261119.g0000000",
    "0.9.0",
  ])("asks to update Gemini CLI %s", async (version) => {
    // Given
    installGemini(`echo ${version}`)

    // When
    const resolving = resolveGemini()

    // Then
    await expect(resolving).rejects.toThrow(
      `Your Gemini CLI is version ${version}, but the QuestDB Web Console needs 0.70.0 or later. Update it, for example with \`npm install -g @google/gemini-cli@latest\`, then run the connect command again.`,
    )
  })

  it.each([
    ["0.70.0", "echo 0.70.0"],
    ["0.70.0-preview.0", "echo 0.70.0-preview.0"],
    ["nightly of 2026-11-20", "echo 0.71.0-nightly.20261120.gd4cb1713f"],
    [
      "0.71.1 after a warning",
      "echo 'Warning: node 0.1.2 is old'; echo 0.71.1",
    ],
    ["1.0.0", "echo 1.0.0"],
  ])("starts Gemini CLI %s", async (_, answer) => {
    // Given
    const command = installGemini(answer)
    const log = vi.fn()

    // When
    const resolved = await resolveGemini(log)

    // Then
    expect(resolved).toMatchObject({ command, args: ["--acp"] })
    expect(log).not.toHaveBeenCalledWith("WARN", expect.anything())
  })

  it.each([
    ["prints no version", "echo unknown"],
    ["fails", "echo 0.61.0; exit 3"],
  ])("starts a Gemini CLI that %s, and logs why", async (_, answer) => {
    // Given
    const command = installGemini(answer)
    const log = vi.fn()

    // When
    const resolved = await resolveGemini(log)

    // Then
    expect(resolved.command).toBe(command)
    expect(log).toHaveBeenCalledWith(
      "WARN",
      expect.stringContaining(`could not check ${command}`),
    )
  })
})

describe("the Pi preset", () => {
  const PI_PACKAGE = join("@earendil-works", "pi-coding-agent")
  const originalNodeVersion = Object.getOwnPropertyDescriptor(
    process.versions,
    "node",
  )
  const folders: string[] = []

  afterEach(() => {
    vi.mocked(ensureAgentInstalled).mockReset()
    if (originalNodeVersion) {
      Object.defineProperty(process.versions, "node", originalNodeVersion)
    }
    vi.unstubAllEnvs()
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  const tempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
    folders.push(dir)
    return dir
  }

  const stubNodeVersion = (version: string): void => {
    Object.defineProperty(process.versions, "node", {
      value: version,
      writable: false,
      enumerable: true,
      configurable: true,
    })
  }

  // A Pi CLI on the PATH, and the pinned adapter as if it were installed.
  const setupPiEnvironment = (nodeVersion = "22.19.0") => {
    const home = tempDir("pi-home-")
    const root = tempDir("pi-root-")
    const bin = join(root, "bin")
    mkdirSync(bin, { recursive: true })
    const cli = join(bin, process.platform === "win32" ? "pi.exe" : "pi")
    writeFileSync(cli, "", { mode: 0o755 })
    if (process.platform !== "win32") chmodSync(cli, 0o755)

    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    vi.stubEnv("APPDATA", "")
    vi.stubEnv("PI_CODING_AGENT_DIR", "")
    vi.stubEnv("PI_ACP_PI_PACKAGE_DIR", undefined)
    vi.stubEnv("PATH", bin)
    stubNodeVersion(nodeVersion)

    const adapterRoot = tempDir("pi-adapter-")
    const pkgDir = join(
      adapterRoot,
      "node_modules",
      agentInstallOf("pi").package,
    )
    const adapterEntry = join(pkgDir, "dist", "index.js")
    mkdirSync(join(pkgDir, "dist"), { recursive: true })
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ bin: { "pi-acp": "dist/index.js" } }),
    )
    writeFileSync(adapterEntry, "")
    vi.mocked(ensureAgentInstalled).mockResolvedValue(adapterRoot)

    const agentDir = join(home, ".pi", "agent")
    return { home, root, bin, cli, adapterEntry, agentDir }
  }

  const writePackageMarker = (pkgDir: string): string => {
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, "package.json"), "{}")
    return pkgDir
  }

  const resolvePi = () =>
    resolveAgentLaunch(
      { kind: "preset", id: "pi" },
      { log: vi.fn(), notify: vi.fn() },
    )

  it.each(["21.9.0", "21.20.0", "22.18.0"])(
    "rejects Node.js %s with AgentNotRunnable before starting the Pi adapter",
    async (version) => {
      // Given a runnable Pi CLI on a Node.js version below 22.19
      setupPiEnvironment(version)

      // When resolving the Pi preset
      const error = await resolvePi().catch((err: unknown) => err)

      // Then it fails with AgentNotRunnable and does not invoke adapter installation
      expect(error).toBeInstanceOf(AgentNotRunnable)
      expect(error instanceof Error ? error.message : "").toBe(
        "The Pi ACP adapter requires Node.js 22.19 or later. Update Node.js, then run connect again.",
      )
      expect(ensureAgentInstalled).not.toHaveBeenCalled()
    },
  )

  it.each(["22.19.0", "24.0.0"])(
    "accepts Node.js %s and launches the preinstalled Pi adapter",
    async (version) => {
      // Given a runnable Pi CLI on a supported Node.js release without a standalone or beside-bin SDK layout
      const { cli, adapterEntry, agentDir } = setupPiEnvironment(version)

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then Node runs the pinned adapter and falls back to the CLI path for PI_ACP_PI_PACKAGE_DIR
      expect(launch).toEqual({
        id: "pi",
        label: "Pi",
        command: process.execPath,
        args: [adapterEntry],
        env: {
          PI_ACP_PI_PACKAGE_DIR: cli,
          PI_ACP_QUIET_STARTUP: "1",
          PI_CODING_AGENT_DIR: agentDir,
        },
      })
    },
  )

  it.each([
    ["~/pi-work", (home: string) => join(home, "pi-work")],
    ["pi-work", () => resolve("pi-work")],
  ])(
    "gives the adapter the folder that PI_CODING_AGENT_DIR=%s means to Pi",
    async (value, expected) => {
      // Given a value the adapter would resolve inside the workspace
      const { home } = setupPiEnvironment()
      vi.stubEnv("PI_CODING_AGENT_DIR", value)

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then the adapter reads the folder that holds the user's Pi login
      expect(launch.env.PI_CODING_AGENT_DIR).toBe(expected(home))
    },
  )

  it("resolves PI_ACP_PI_PACKAGE_DIR from a standalone Pi install layout", async () => {
    // Given a standalone Pi layout (<root>/bin/pi + <root>/install/current-version + releases/<ver>/...)
    const { root, bin } = setupPiEnvironment()
    const version = "1.2.3-rc.1+build_2"
    const installs = join(root, "install")
    mkdirSync(installs, { recursive: true })
    writeFileSync(join(installs, "current-version"), `  ${version}\n`)
    const standalonePkg = writePackageMarker(
      join(installs, "releases", version, "node_modules", PI_PACKAGE),
    )
    // Also place a beside-bin package to verify the standalone release takes precedence
    writePackageMarker(join(bin, "node_modules", PI_PACKAGE))

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then PI_ACP_PI_PACKAGE_DIR points to the standalone release SDK directory
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(standalonePkg)
  })

  it.skipIf(process.platform === "win32")(
    "follows a symlinked Pi launcher when locating the standalone release SDK",
    async () => {
      // Given a standalone Pi layout whose launcher is invoked through a symlink on PATH
      const { root, cli } = setupPiEnvironment()
      const pathBin = tempDir("pi-symlink-bin-")
      symlinkSync(cli, join(pathBin, "pi"))
      vi.stubEnv("PATH", pathBin)
      const installs = join(root, "install")
      mkdirSync(installs, { recursive: true })
      writeFileSync(join(installs, "current-version"), "2.0.0\n")
      const standalonePkg = writePackageMarker(
        join(installs, "releases", "2.0.0", "node_modules", PI_PACKAGE),
      )

      // When resolving the Pi preset
      const launch = await resolvePi()

      // Then realpathSync resolves the standalone install relative to the link target
      expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(standalonePkg)
    },
  )

  it("resolves PI_ACP_PI_PACKAGE_DIR from a beside-bin npm layout", async () => {
    // Given a Pi CLI with @earendil-works/pi-coding-agent installed beside bin (Windows npm layout)
    const { bin } = setupPiEnvironment()
    const npmPkg = writePackageMarker(join(bin, "node_modules", PI_PACKAGE))

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then PI_ACP_PI_PACKAGE_DIR points to the beside-bin package directory
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(npmPkg)
  })

  it("lets an explicit PI_ACP_PI_PACKAGE_DIR override take precedence over discovered layouts", async () => {
    // Given both standalone and beside-bin Pi SDK layouts alongside an explicit env override
    const { root, bin } = setupPiEnvironment()
    const installs = join(root, "install")
    mkdirSync(installs, { recursive: true })
    writeFileSync(join(installs, "current-version"), "1.0.0\n")
    writePackageMarker(
      join(installs, "releases", "1.0.0", "node_modules", PI_PACKAGE),
    )
    writePackageMarker(join(bin, "node_modules", PI_PACKAGE))
    const overrideDir = join(root, "custom-pi-package")
    vi.stubEnv("PI_ACP_PI_PACKAGE_DIR", overrideDir)

    // When resolving the Pi preset
    const launch = await resolvePi()

    // Then the explicit override wins without interfering with Pi CLI discovery
    expect(launch.env.PI_ACP_PI_PACKAGE_DIR).toBe(overrideDir)
  })
})

describe("spawnCommandOf", () => {
  it("quotes a command run through the shell, so a path with a space stays whole", () => {
    const command =
      "C:\\Users\\John Doe\\AppData\\Local\\cursor-agent\\cursor-agent.cmd"
    expect(spawnCommandOf({ command, shell: true })).toBe(`"${command}"`)
    expect(spawnCommandOf({ command: `"${command}"`, shell: true })).toBe(
      `"${command}"`,
    )
    expect(spawnCommandOf({ command: "/usr/bin/node" })).toBe("/usr/bin/node")
  })

  it("quotes shell arguments, rejects % and ! through cmd.exe, and matches Windows .cmd/.bat case-insensitively", () => {
    // Given a Windows batch launcher path and args with spaces, trailing backslash, and empty string
    const command = "C:\\Users\\My (Work)\\agent.cmd"
    const args = ["--dir", "C:\\Program Files\\My Workspace\\", ""]
    const unsafeArgs = ["%APPDATA%", "!APPDATA!"]

    // When preparing the command and arguments for shell vs direct spawn
    const quotedCommand = spawnCommandOf({ command, shell: true })
    const quotedArgs = spawnArgsOf({ args, shell: true })
    const rawArgs = spawnArgsOf({ args: unsafeArgs, shell: false })

    // Then shell launches quote safe pieces, reject %/! fail-closed, and .cmd/.bat match regardless of case
    expect(quotedCommand).toBe('"C:\\Users\\My (Work)\\agent.cmd"')
    expect(quotedArgs).toEqual([
      "--dir",
      '"C:\\Program Files\\My Workspace\\\\"',
      '""',
    ])
    expect(() =>
      spawnCommandOf({ command: "C:\\Users\\My %TEMP%\\agent.cmd", shell: true }),
    ).toThrow()
    expect(() =>
      spawnCommandOf({ command: "C:\\Users\\My !TEMP!\\agent.cmd", shell: true }),
    ).toThrow()
    expect(() =>
      spawnArgsOf({ args: ["%APPDATA%"], shell: true }),
    ).toThrow()
    expect(() =>
      spawnArgsOf({ args: ["!APPDATA!"], shell: true }),
    ).toThrow()
    expect(rawArgs).toEqual(unsafeArgs)
    expect(needsWindowsShell("C:\\bin\\AGENT.CMD", "win32")).toBe(true)
    expect(needsWindowsShell("C:\\bin\\agent.bat", "win32")).toBe(true)
    expect(needsWindowsShell("C:\\bin\\agent.exe", "win32")).toBe(false)
    expect(needsWindowsShell("/usr/bin/agent.cmd", "linux")).toBe(false)
  })
})

describe("mcpAuthorizationFor", () => {
  const launchFor = (
    id: string,
    env: Record<string, string> = {},
  ): AgentLaunch => ({
    id,
    label: id,
    command: "agent",
    args: [],
    env,
  })

  it("passes the MCP token via QUESTDB_CONSOLE_AGENT_TOKEN for Claude without placing it in the header literal", () => {
    // Given a Claude launch with existing adapter env and an ephemeral MCP token
    const token = "0123456789abcdef0123456789abcdef"
    const launch = launchFor("claude", {
      CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude",
    })

    // When building the Authorization header for the QuestDB MCP server
    const authorization = mcpAuthorizationFor(launch, token)

    // Then the raw token is stored in launch.env and the header uses the unexpanded env-var literal
    expect(authorization).toBe("Bearer ${QUESTDB_CONSOLE_AGENT_TOKEN}")
    expect(authorization).not.toContain(token)
    expect(launch.env.QUESTDB_CONSOLE_AGENT_TOKEN).toBe(token)
    expect(launch.env).toEqual({
      CLAUDE_CODE_EXECUTABLE: "/usr/local/bin/claude",
      QUESTDB_CONSOLE_AGENT_TOKEN: token,
    })
  })

  it.each([
    ...ALL_AGENT_IDS.filter((id) => id !== "claude"),
    "custom-0123456789abcdef",
  ])(
    "returns a direct Bearer token and leaves launch.env untouched for %s",
    (id) => {
      // Given a non-Claude preset or custom launch
      const token = "0123456789abcdef0123456789abcdef"
      const launch = launchFor(id, { EXISTING_VAR: "keep" })

      // When building the Authorization header for the QuestDB MCP server
      const authorization = mcpAuthorizationFor(launch, token)

      // Then the raw Bearer token is returned directly and launch.env is untouched
      expect(authorization).toBe(`Bearer ${token}`)
      expect(launch.env).toEqual({ EXISTING_VAR: "keep" })
      expect(Object.hasOwn(launch.env, "QUESTDB_CONSOLE_AGENT_TOKEN")).toBe(
        false,
      )
    },
  )
})
