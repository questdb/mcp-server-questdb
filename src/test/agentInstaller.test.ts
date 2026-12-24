import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build as esbuild } from "esbuild"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  agentInstallOf,
  ensureAgentInstalled,
  isAgentInstalled,
  NPM_MISSING,
  npmFailureReason,
  type AgentInstall,
} from "../agent/agentInstaller.js"
import {
  AGENT_PRESETS,
  ALL_AGENT_IDS,
  resolveAgentLaunch,
} from "../agent/agentPresets.js"

const folders: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

const tempFolder = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "agent-installer-"))
  folders.push(folder)
  return folder
}

// The MCP server's home in a temporary folder, with only `npm` from `bin` on
// the PATH, beside the system's own tools.
const isolate = (bin: string): void => {
  vi.stubEnv("HOME", tempFolder())
  vi.stubEnv("QUESTDB_MCP_SERVER_HOME", tempFolder())
  vi.stubEnv("PATH", [bin, "/bin", "/usr/bin"].join(delimiter))
}

const readRecordedCalls = (callsFile: string): string[] =>
  existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").trim().split("\n")
    : []

const expectNpmCiCall = (call: string): void => {
  const args = call.split(" ")
  expect(args[0]).toBe("ci")
  expect(args).toEqual(
    expect.arrayContaining([
      "ci",
      "--ignore-scripts",
      "--omit=optional",
      "--no-audit",
      "--no-fund",
    ]),
  )
}

const expectCodexPackCall = (call: string, install: AgentInstall): void => {
  const args = call.split(" ")
  expect(args[0]).toBe("pack")
  expect(args).toEqual(
    expect.arrayContaining([
      "pack",
      "--ignore-scripts",
      `${install.package}@${install.version}`,
    ]),
  )
}

// An `npm` that runs `script` in the folder it installs into, and records
// each run in the returned file.
const fakeNpm = (script: string): { calls: () => string[] } => {
  const bin = tempFolder()
  const callsFile = join(bin, "calls")
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\necho "$*" >> "${callsFile}"\n${script}\n`,
  )
  chmodSync(join(bin, "npm"), 0o755)
  writeFileSync(join(bin, "claude"), "", { mode: 0o755 })
  isolate(bin)
  return {
    calls: () => readRecordedCalls(callsFile),
  }
}

const CLAUDE_PACKAGE = "node_modules/@agentclientprotocol/claude-agent-acp"

const INSTALLS_CLAUDE = [
  `mkdir -p ${CLAUDE_PACKAGE}/dist`,
  `printf '{"bin":{"claude-agent-acp":"dist/index.js"}}' > ${CLAUDE_PACKAGE}/package.json`,
  `printf '' > ${CLAUDE_PACKAGE}/dist/index.js`,
].join("\n")

const resolveClaude = (notify = vi.fn()) =>
  resolveAgentLaunch(
    { kind: "preset", id: "claude" },
    { log: () => undefined, notify },
  )

const createCodexFixture = (): {
  archivePath: string
  archiveName: string
  install: AgentInstall
} => {
  const work = tempFolder()
  const pkgRoot = join(work, "package")
  mkdirSync(join(pkgRoot, "dist"), { recursive: true })
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({ bin: { "codex-acp": "dist/index.js" } }),
  )
  writeFileSync(join(pkgRoot, "dist", "index.js"), "console.log('ok')\n")
  const base = agentInstallOf("codex")
  const archiveName = `agentclientprotocol-codex-acp-${base.version}.tgz`
  const archivePath = join(work, archiveName)
  const packed = spawnSync("tar", ["-czf", archiveName, "package"], {
    cwd: work,
    encoding: "utf8",
    env: { ...process.env, PATH: ["/bin", "/usr/bin"].join(delimiter) },
  })
  if (packed.status !== 0) {
    throw new Error(
      `failed to create test tarball: ${packed.error?.message ?? packed.stderr}`,
    )
  }
  const integrity = `sha512-${createHash("sha512")
    .update(readFileSync(archivePath))
    .digest("base64")}`
  return {
    archivePath,
    archiveName,
    install: {
      ...base,
      packageLock: {
        ...base.packageLock,
        packages: {
          [`node_modules/${base.package}`]: { integrity },
        },
      },
    },
  }
}

const writeCodexFakeNpm = (
  bin: string,
  archivePath: string,
  archiveName: string,
): { calls: () => string[] } => {
  const callsFile = join(bin, "calls")
  writeFileSync(
    join(bin, "npm"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${callsFile}"`,
      `"${process.execPath}" -e 'require("node:fs").copyFileSync(process.argv[1], process.argv[2])' "${archivePath}" "./${archiveName}"`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  )
  return {
    calls: () => readRecordedCalls(callsFile),
  }
}

describe("npmFailureReason", () => {
  it("keeps npm's own reason, without its codes and log notice", () => {
    // Given
    const output = [
      "npm error code ENOTFOUND",
      "npm error syscall getaddrinfo",
      "npm error errno ENOTFOUND",
      "npm error network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org",
      "npm error network This is a problem related to network connectivity.",
      "npm error A complete log of this run can be found in: /tmp/npm.log",
    ].join("\n")

    // When
    const reason = npmFailureReason(output)

    // Then
    expect(reason).toBe(
      "network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org network This is a problem related to network connectivity.",
    )
  })

  it("falls back to the last line of output", () => {
    expect(npmFailureReason("something\nwent wrong\n")).toBe("went wrong")
  })
})

describe("agentInstallOf standalone guard", () => {
  const AGENT_INSTALLER_ENTRY = fileURLToPath(
    new URL("../agent/agentInstaller.ts", import.meta.url),
  )

  it("tree-shakes relative agent-installs require and fails closed when inlined manifest is missing", async () => {
    // Given a standalone esbuild bundle built without __BUNDLED_AGENT_INSTALLS__
    const banner =
      'import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'
    const result = await esbuild({
      entryPoints: [AGENT_INSTALLER_ENTRY],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      write: false,
      define: {
        __BRIDGE_DISTRIBUTION__: JSON.stringify("standalone"),
      },
      banner: { js: banner },
    })
    const code = result.outputFiles[0].text
    const body = code
      .split("\n")
      .filter((line) => line !== banner)
      .join("\n")

    // Then the npm relative require is tree-shaken out of the bundle
    expect(code).not.toContain("agent-installs.json")
    expect(code).not.toMatch(/\bloadNpmAgentInstalls\s*=/)
    expect(body).not.toContain("createRequire")

    // And resolving an agent install fails closed instead of reading beside the bundle
    const outFile = join(tempFolder(), "agentInstaller.mjs")
    writeFileSync(outFile, code)
    const mod = (await import(pathToFileURL(outFile).href)) as {
      agentInstallOf: (id: string) => AgentInstall
    }
    expect(() => mod.agentInstallOf("claude")).toThrow(
      "standalone bundle is missing its inlined agent installs",
    )
  })
})

it.each(
  ALL_AGENT_IDS.flatMap((id) => {
    const preset = AGENT_PRESETS[id]
    if (!("adapterEnv" in preset) || id === "pi") return []
    return [{ id, ...preset }]
  }),
)("diagnoses a stale $adapterEnv", async ({ id, label, adapterEnv }) => {
  // Given a CLI that moved after its path was set
  const bin = tempFolder()
  isolate(bin)
  vi.stubEnv(adapterEnv, join(bin, "missing"))

  // When
  const resolving = resolveAgentLaunch(
    { kind: "preset", id },
    { log: vi.fn(), notify: vi.fn() },
  )

  // Then
  await expect(resolving).rejects.toThrow(
    `${adapterEnv} does not point to a runnable ${label} CLI. Set it to the absolute path of the executable or unset it to use PATH, then run connect again.`,
  )
})

describe.skipIf(process.platform === "win32")("agent installs", () => {
  it("says that npm is missing, and where to get it", async () => {
    // Given a PATH without npm
    isolate(tempFolder())

    // When
    const installing = ensureAgentInstalled(
      "claude",
      agentInstallOf("claude"),
      () => undefined,
    )

    // Then
    await expect(installing).rejects.toThrow(NPM_MISSING)
  })

  it("says why npm could not install the agent", async () => {
    // Given an npm that cannot reach the registry
    fakeNpm(
      [
        `echo "npm error code E404" >&2`,
        `echo "npm error 404 Not Found - GET https://registry.npmjs.org/x - Not found" >&2`,
        "exit 1",
      ].join("\n"),
    )

    // When
    const installing = ensureAgentInstalled(
      "claude",
      agentInstallOf("claude"),
      () => undefined,
    )

    // Then
    await expect(installing).rejects.toThrow(
      "npm could not install the ACP adapter: 404 Not Found - GET https://registry.npmjs.org/x - Not found",
    )
  })

  it("installs an agent once, and tells the user while it does", async () => {
    // Given
    const npm = fakeNpm(INSTALLS_CLAUDE)
    const firstNotify = vi.fn()
    const secondNotify = vi.fn()

    // When the agent is started twice
    const first = await resolveClaude(firstNotify)
    const second = await resolveClaude(secondNotify)

    // Then
    expect(npm.calls()).toHaveLength(1)
    expectNpmCiCall(npm.calls()[0])
    expect(firstNotify).toHaveBeenCalledWith(
      `Installing the Claude Code ACP adapter (@agentclientprotocol/claude-agent-acp@${agentInstallOf("claude").version}).`,
    )
    expect(secondNotify).not.toHaveBeenCalled()
    expect(first.env.CLAUDE_CODE_EXECUTABLE).toEqual(
      join(process.env.PATH!.split(delimiter)[0], "claude"),
    )
    expect(second).toEqual(first)
  })

  it("removes the staging folder an interrupted install left, and keeps one still installing", async () => {
    // Given the staging folders of an MCP server that was stopped while it
    // installed, and of one that is still installing
    fakeNpm(INSTALLS_CLAUDE)
    const agents = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    const version = agentInstallOf("claude").version
    const stoppedPid = spawnSync(process.execPath, ["-e", ""]).pid
    const abandoned = join(
      agents,
      `claude-${version}.staging-${stoppedPid}-1`,
      "package.json",
    )
    const installing = join(
      agents,
      `claude-${version}.staging-${process.pid}-1`,
      "package.json",
    )
    for (const file of [abandoned, installing]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "{}")
    }

    // When connect starts the agent
    await resolveClaude()

    // Then
    expect(existsSync(dirname(abandoned))).toBe(false)
    expect(existsSync(installing)).toBe(true)
  })

  it("removes the agent's other versions after installing, except those a running connect uses", async () => {
    // Given the agent's old versions, one used by a running connect and one
    // by a connect that stopped, another agent's install, and saved state
    fakeNpm(INSTALLS_CLAUDE)
    const home = process.env.QUESTDB_MCP_SERVER_HOME!
    const agents = join(home, "agents")
    const stoppedPid = spawnSync(process.execPath, ["-e", ""]).pid
    const unused = join(agents, "claude-0.1.0", ".installed")
    const stopped = join(agents, "claude-0.2.0", `.in-use-${stoppedPid}`)
    const running = join(agents, "claude-0.3.0", `.in-use-${process.pid}`)
    const otherAgent = join(agents, "codex-0.1.0", ".installed")
    const saved = ["sessions.json", "last-agent", "workspace/notes.md"].map(
      (path) => join(home, path),
    )
    for (const file of [unused, stopped, running, otherAgent, ...saved]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "")
    }

    // When connect installs the pinned version
    const launch = await resolveClaude()

    // Then
    expect(existsSync(dirname(unused))).toBe(false)
    expect(existsSync(dirname(stopped))).toBe(false)
    expect(existsSync(running)).toBe(true)
    expect(existsSync(launch.args[0])).toBe(true)
    for (const file of [otherAgent, ...saved])
      expect(existsSync(file)).toBe(true)
  })

  it("installs an agent again when its files are missing", async () => {
    // Given an install whose entry script was deleted
    const npm = fakeNpm(INSTALLS_CLAUDE)
    const installed = await resolveClaude()
    const entry = installed.args[0]
    rmSync(entry)
    const notify = vi.fn()

    // When
    const resolved = await resolveClaude(notify)

    // Then
    expect(notify).toHaveBeenCalledWith(
      "Reinstalling the Claude Code ACP adapter because its executable is missing.",
    )
    expect(npm.calls()).toHaveLength(2)
    for (const call of npm.calls()) expectNpmCiCall(call)
    expect(resolved.args[0]).toBe(entry)
    expect(existsSync(entry)).toBe(true)
  })

  it("fails clearly when a fresh install still lacks the agent's program", async () => {
    // Given an npm that installs nothing
    fakeNpm("mkdir -p node_modules")

    // When
    const resolving = resolveClaude()

    // Then
    await expect(resolving).rejects.toThrow(
      "The Claude Code ACP adapter is missing its executable after installation.",
    )
  })

  it("serializes concurrent installs and keeps an install used by another live process", async () => {
    // Given a slow npm and an existing sibling process
    const npm = fakeNpm(`sleep 0.15\n${INSTALLS_CLAUDE}`)
    const install = agentInstallOf("claude")
    const log = vi.fn()

    // When two installs of the same version race
    const [first, second] = await Promise.all([
      ensureAgentInstalled("claude", install, log),
      ensureAgentInstalled("claude", install, log),
    ])

    // Then only one install ran
    expect(first).toBe(second)
    expect(npm.calls()).toHaveLength(1)
    expectNpmCiCall(npm.calls()[0])

    // And when another live process marks the install in use, replace refuses to delete it
    const sibling = spawn(process.execPath, [
      "-e",
      "setInterval(() => {}, 10_000)",
    ])
    try {
      const siblingMarker = join(first, `.in-use-${sibling.pid}`)
      const sentinel = join(first, "sentinel")
      writeFileSync(siblingMarker, "")
      writeFileSync(sentinel, "keep")

      await ensureAgentInstalled("claude", install, log, { replace: true })

      expect(existsSync(sentinel)).toBe(true)
      expect(existsSync(siblingMarker)).toBe(true)
      expect(npm.calls()).toHaveLength(1)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining("in use by another running process"),
      )
    } finally {
      sibling.kill()
    }
  })

  it.each(["claude", "codex"] as const)(
    "reports missing npm for %s when Windows cmd.exe reports npm.cmd is not recognized",
    async (id) => {
      // Given a Windows environment where cmd.exe reports npm.cmd is not recognized
      const bin = tempFolder()
      const fakeCmd = join(bin, "cmd")
      writeFileSync(
        fakeCmd,
        `#!/bin/sh\necho "'npm.cmd' is not recognized as an internal or external command," >&2\nexit 1\n`,
        { mode: 0o755 },
      )
      isolate(bin)
      vi.stubEnv("ComSpec", fakeCmd)
      vi.stubEnv("comspec", fakeCmd)
      vi.spyOn(process, "platform", "get").mockReturnValue("win32")

      // When
      const installing = ensureAgentInstalled(
        id,
        agentInstallOf(id),
        () => undefined,
      )

      // Then
      await expect(installing).rejects.toThrow(NPM_MISSING)
    },
  )

  it("unpacks the Codex adapter from its staging folder with relative tar paths", async () => {
    // Given a Codex tarball and a colon-containing home path, with a spy tar
    const { archivePath, archiveName, install } = createCodexFixture()
    const realTar = spawnSync("sh", ["-c", "command -v tar"], {
      encoding: "utf8",
      env: { ...process.env, PATH: ["/bin", "/usr/bin"].join(delimiter) },
    }).stdout.trim()
    expect(realTar).not.toBe("")
    const bin = tempFolder()
    const tarCwdFile = join(bin, "tar-cwd")
    const tarArgsFile = join(bin, "tar-args")
    const npm = writeCodexFakeNpm(bin, archivePath, archiveName)
    writeFileSync(
      join(bin, "tar"),
      [
        "#!/bin/sh",
        `pwd > "${tarCwdFile}"`,
        `printf '%s\\n' "$@" > "${tarArgsFile}"`,
        `exec "${realTar}" "$@"`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    )
    isolate(bin)
    const colonHome = join(realpathSync(tempFolder()), "C:questdb-home")
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", colonHome)

    // When
    const root = await ensureAgentInstalled("codex", install, vi.fn())

    // Then tar ran inside the staging directory with relative paths (no colons)
    expect(npm.calls()).toHaveLength(1)
    expectCodexPackCall(npm.calls()[0], install)
    const tarCwd = readFileSync(tarCwdFile, "utf8").trim()
    const tarArgs = readFileSync(tarArgsFile, "utf8").trim().split("\n")
    expect(tarCwd).toContain("C:questdb-home")
    expect(realpathSync(dirname(tarCwd))).toBe(
      realpathSync(join(colonHome, "agents")),
    )
    expect(basename(tarCwd)).toMatch(
      new RegExp(
        `^codex-${install.version.replaceAll(".", "\\.")}\\.staging-\\d+-\\d+$`,
      ),
    )
    expect(tarArgs).toEqual([
      "-xf",
      archiveName,
      "-C",
      join("node_modules", install.package),
      "--strip-components=1",
      "package/package.json",
      "package/dist/index.js",
    ])
    expect(tarArgs.every((arg) => !arg.includes(":"))).toBe(true)
    expect(
      existsSync(join(root, "node_modules", install.package, "package.json")),
    ).toBe(true)
    expect(
      existsSync(
        join(root, "node_modules", install.package, "dist", "index.js"),
      ),
    ).toBe(true)
    expect(existsSync(join(root, archiveName))).toBe(false)
    expect(isAgentInstalled("codex", install)).toBe(true)
  })

  it("rejects the Codex adapter when the downloaded tarball fails its SHA-512 integrity check", async () => {
    // Given a Codex fixture whose pinned SHA-512 integrity does not match the archive
    const { archivePath, archiveName, install } = createCodexFixture()
    const wrongIntegrity = `sha512-${createHash("sha512")
      .update("mismatched archive contents")
      .digest("base64")}`
    const mismatchedInstall: AgentInstall = {
      ...install,
      packageLock: {
        ...install.packageLock,
        packages: {
          [`node_modules/${install.package}`]: { integrity: wrongIntegrity },
        },
      },
    }
    const bin = tempFolder()
    const tarCalledFile = join(bin, "tar-called")
    const npm = writeCodexFakeNpm(bin, archivePath, archiveName)
    writeFileSync(
      join(bin, "tar"),
      ["#!/bin/sh", `echo called > "${tarCalledFile}"`, "exit 0"].join("\n") +
        "\n",
      { mode: 0o755 },
    )
    isolate(bin)

    // When
    const installing = ensureAgentInstalled("codex", mismatchedInstall, vi.fn())

    // Then the mismatch fails before tar runs and leaves the adapter uninstalled
    await expect(installing).rejects.toThrow(
      "The Codex ACP adapter download failed its integrity check. Try again.",
    )
    expect(npm.calls()).toHaveLength(1)
    expectCodexPackCall(npm.calls()[0], mismatchedInstall)
    expect(existsSync(tarCalledFile)).toBe(false)
    expect(isAgentInstalled("codex", mismatchedInstall)).toBe(false)
    expect(
      existsSync(
        join(
          process.env.QUESTDB_MCP_SERVER_HOME!,
          "agents",
          `codex-${mismatchedInstall.version}`,
          ".installed",
        ),
      ),
    ).toBe(false)
  })

  it("logs tar stderr and preserves error cause when unpacking the Codex adapter fails", async () => {
    // Given a tar binary that fails with diagnostic stderr
    const { archivePath, archiveName, install } = createCodexFixture()
    const bin = tempFolder()
    writeCodexFakeNpm(bin, archivePath, archiveName)
    writeFileSync(
      join(bin, "tar"),
      [
        "#!/bin/sh",
        'echo "tar: Error opening archive: simulated failure" >&2',
        "exit 1",
      ].join("\n") + "\n",
      { mode: 0o755 },
    )
    isolate(bin)
    const log = vi.fn()

    // When
    let caught: unknown
    try {
      await ensureAgentInstalled("codex", install, log)
    } catch (err) {
      caught = err
    }

    // Then the error is logged and rethrown with its cause preserved
    expect(caught).toBeInstanceOf(Error)
    const error = caught as Error
    expect(error.message).toBe(
      "Could not unpack the Codex ACP adapter. Make sure tar is available on PATH and try again.",
    )
    expect(error.cause).toBeInstanceOf(Error)
    expect((error.cause as { stderr?: string }).stderr).toContain(
      "tar: Error opening archive: simulated failure",
    )
    expect(log).toHaveBeenCalledWith(
      "ERROR",
      expect.stringContaining("tar: Error opening archive: simulated failure"),
    )
  })

  it("logs tar spawn error and preserves cause when tar is missing from PATH", async () => {
    // Given a PATH with npm but without tar
    const { archivePath, archiveName, install } = createCodexFixture()
    const bin = tempFolder()
    writeCodexFakeNpm(bin, archivePath, archiveName)
    vi.stubEnv("HOME", tempFolder())
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", tempFolder())
    vi.stubEnv("PATH", bin)
    const log = vi.fn()

    // When
    let caught: unknown
    try {
      await ensureAgentInstalled("codex", install, log)
    } catch (err) {
      caught = err
    }

    // Then the spawn error is logged and rethrown with ENOENT cause preserved
    expect(caught).toBeInstanceOf(Error)
    const error = caught as Error
    expect(error.message).toBe(
      "Could not unpack the Codex ACP adapter. Make sure tar is available on PATH and try again.",
    )
    expect(error.cause).toBeInstanceOf(Error)
    expect((error.cause as NodeJS.ErrnoException).code).toBe("ENOENT")
    expect(log).toHaveBeenCalledWith("ERROR", expect.stringContaining("ENOENT"))
  })
})
