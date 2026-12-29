import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs"
import { chmod, lstat, rename } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import lockfile from "proper-lockfile"
import { afterEach, describe, expect, it, vi } from "vitest"

const { realFsPromises } = vi.hoisted(() => ({
  realFsPromises: {} as {
    -readonly [K in
      | "chmod"
      | "lstat"
      | "rename"]: (typeof import("node:fs/promises"))[K]
  },
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  realFsPromises.chmod = actual.chmod
  realFsPromises.lstat = actual.lstat
  realFsPromises.rename = actual.rename
  return {
    ...actual,
    chmod: vi.fn(actual.chmod),
    lstat: vi.fn(actual.lstat),
    rename: vi.fn(actual.rename),
  }
})

type SpawnOverride = (
  command: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => unknown

let spawnOverride: SpawnOverride | null = null

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: (...callArgs: Parameters<typeof actual.spawn>) => {
      if (spawnOverride) {
        return spawnOverride(
          callArgs[0],
          callArgs[1],
          callArgs[2] as Record<string, unknown>,
        ) as ReturnType<typeof actual.spawn>
      }
      return actual.spawn(...callArgs)
    },
  }
})

import {
  agentInstallOf,
  ensureAgentInstalled,
  isAgentInstalled,
  NPM_MISSING,
  npmFailureReason,
  packageBinPath,
  type AgentInstall,
} from "../agent/agentInstaller.js"
import {
  AGENT_PRESETS,
  ALL_AGENT_IDS,
  resolveAgentLaunch,
} from "../agent/agentPresets.js"

const folders: string[] = []

afterEach(() => {
  spawnOverride = null
  vi.mocked(chmod).mockReset().mockImplementation(realFsPromises.chmod)
  vi.mocked(lstat).mockReset().mockImplementation(realFsPromises.lstat)
  vi.mocked(rename).mockReset().mockImplementation(realFsPromises.rename)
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

const fakeSpawnChild = (exitCode: number, stderrText: string) => {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter
    stderr: EventEmitter
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  queueMicrotask(() => {
    if (stderrText) {
      child.stderr.emit("data", Buffer.from(stderrText, "utf8"))
    }
    child.emit("close", exitCode)
  })
  return child
}

describe("Windows npm detection", () => {
  it("reports missing npm when a non-English Windows cmd.exe exits with 9009", async () => {
    // Given a German Windows host where cmd.exe exits 9009 for missing npm.cmd
    vi.stubEnv("HOME", tempFolder())
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", tempFolder())
    vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    const observed: Array<{ command: string; shell: unknown }> = []
    spawnOverride = (command, _args, options) => {
      observed.push({ command, shell: options.shell })
      return fakeSpawnChild(
        9009,
        'Der Befehl "npm.cmd" ist entweder falsch geschrieben oder\r\nkonnte nicht gefunden werden.\r\n',
      )
    }

    // When
    const installing = ensureAgentInstalled(
      "claude",
      agentInstallOf("claude"),
      () => undefined,
    )

    // Then
    await expect(installing).rejects.toThrow(NPM_MISSING)
    expect(observed).toEqual([{ command: "npm.cmd", shell: true }])
  })

  it("does not misclassify non-9009 Windows npm failures as missing npm", async () => {
    // Given Windows where npm.cmd runs and exits 1 with a registry failure
    vi.stubEnv("HOME", tempFolder())
    vi.stubEnv("QUESTDB_MCP_SERVER_HOME", tempFolder())
    vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    spawnOverride = () =>
      fakeSpawnChild(1, "npm error EAI_AGAIN registry.npmjs.org\n")

    // When / Then
    await expect(
      ensureAgentInstalled("codex", agentInstallOf("codex"), () => undefined),
    ).rejects.toThrow(
      "Could not download the Codex ACP adapter. Check your npm registry connection and try again.",
    )
    await expect(
      ensureAgentInstalled("claude", agentInstallOf("claude"), () => undefined),
    ).rejects.toThrow(
      "npm could not install the ACP adapter: EAI_AGAIN registry.npmjs.org",
    )
  })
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
    const staging = (pid: number, suffix: string) =>
      join(agents, `claude-${version}.staging-${pid}-${suffix}`, "package.json")
    const abandoned = staging(stoppedPid, "aB3xYz")
    const installing = staging(process.pid, "Ef9kLm")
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

  it("reinstalls and prunes the old cache dir when the lockfile changes under the same version", async () => {
    // Given an installed adapter whose prior process has exited
    const npm = fakeNpm("mkdir -p node_modules")
    const release1 = structuredClone(agentInstallOf("pi"))
    const root1 = await ensureAgentInstalled("pi", release1, () => undefined)
    rmSync(join(root1, `.in-use-${process.pid}`))

    // When the lockfile changes while the version stays identical
    const release2 = structuredClone(release1)
    const packages = release2.packageLock.packages as Record<
      string,
      Record<string, unknown>
    >
    packages["node_modules/@agentclientprotocol/sdk"] = {
      ...packages["node_modules/@agentclientprotocol/sdk"],
      version: "9.9.9",
      integrity: "sha512-updated-transitive-dep==",
    }
    expect(isAgentInstalled("pi", release2)).toBe(false)
    const root2 = await ensureAgentInstalled("pi", release2, () => undefined)

    // Then a fresh install runs in a new cache directory and the old one goes
    expect(npm.calls()).toHaveLength(2)
    expectNpmCiCall(npm.calls()[1])
    expect(isAgentInstalled("pi", release2)).toBe(true)
    expect(existsSync(root2)).toBe(true)
    expect(existsSync(root1)).toBe(false)
    expect(
      JSON.parse(readFileSync(join(root2, "package.json"), "utf8")),
    ).toEqual(release2.packageJson)
    expect(
      JSON.parse(readFileSync(join(root2, "package-lock.json"), "utf8")),
    ).toEqual(release2.packageLock)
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

  it("skips pruning an actively locked old adapter directory even before .in-use exists", async () => {
    // Given an old adapter directory with no .in-use marker yet, actively locked by another startup
    fakeNpm(INSTALLS_CLAUDE)
    const agents = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    const lockedOldRoot = join(agents, "claude-0.1.0")
    mkdirSync(lockedOldRoot, { recursive: true })
    writeFileSync(join(lockedOldRoot, ".installed"), "0.1.0")
    const release = await lockfile.lock(lockedOldRoot, { realpath: false })
    try {
      // When another version installs and prunes old versions
      await ensureAgentInstalled(
        "claude",
        agentInstallOf("claude"),
        () => undefined,
      )

      // Then the locked old directory is preserved
      expect(existsSync(lockedOldRoot)).toBe(true)
    } finally {
      await release()
    }

    // And once unlocked with no .in-use marker, pruning removes it cleanly
    await ensureAgentInstalled(
      "claude",
      agentInstallOf("claude"),
      () => undefined,
    )
    expect(existsSync(lockedOldRoot)).toBe(false)
  })

  it("writes the in-use marker before moving staging into place and surfaces ENOENT if root disappears before markInUse", async () => {
    // Given a fresh install whose rename is observed
    fakeNpm(INSTALLS_CLAUDE)
    const install = agentInstallOf("claude")
    let stagingHadMarkerBeforeMove = false
    vi.mocked(rename).mockImplementationOnce(async (src, dest) => {
      stagingHadMarkerBeforeMove = existsSync(
        join(String(src), `.in-use-${process.pid}`),
      )
      return realFsPromises.rename(src, dest)
    })

    // When installing the adapter
    const root = await ensureAgentInstalled("claude", install, () => undefined)

    // Then the staging directory already carries .in-use-<pid> at rename time
    expect(stagingHadMarkerBeforeMove).toBe(true)
    expect(existsSync(join(root, `.in-use-${process.pid}`))).toBe(true)

    // And when root disappears right before markInUse runs, ENOENT is surfaced instead of swallowed
    let rootLstatCalls = 0
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      const stats = await realFsPromises.lstat(target, options)
      if (target === root) {
        rootLstatCalls += 1
        if (rootLstatCalls === 3) {
          rmSync(root, { recursive: true, force: true })
        }
      }
      return stats
    })
    await expect(
      ensureAgentInstalled("claude", install, () => undefined, {
        replace: true,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" })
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

  it("reports why a finished install could not be moved into place, and retries the move on Windows", async () => {
    // Given an npm that succeeds, and a move the system refuses once
    fakeNpm("mkdir -p node_modules")
    const install = agentInstallOf("claude")
    const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    const refused = Object.assign(new Error("EPERM: rename refused"), {
      code: "EPERM",
    })
    const log = vi.fn()

    // Case 1: the refusal is reported, and the staging folder is removed
    vi.mocked(rename).mockRejectedValueOnce(refused)
    await expect(ensureAgentInstalled("claude", install, log)).rejects.toBe(
      refused,
    )
    expect(readdirSync(agentsDir)).toEqual([])

    // Case 2: on Windows the move is tried again, without a second download
    vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    let npmRuns = 0
    spawnOverride = () => {
      npmRuns += 1
      return fakeSpawnChild(0, "")
    }
    vi.mocked(rename).mockRejectedValueOnce(refused)
    await ensureAgentInstalled("claude", install, log)
    expect(isAgentInstalled("claude", install)).toBe(true)
    expect(npmRuns).toBe(1)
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

  it("waits for the connect that took its install lock, and uses that install", async () => {
    // Given two installs of the same version, each held back in npm
    const gates = tempFolder()
    const npm = fakeNpm(
      [
        `mkdir "${gates}/first" 2>/dev/null && run=first || run=second`,
        `echo > "${gates}/$run-started"`,
        `while [ -d "${gates}" ] && [ ! -e "${gates}/$run-go" ]; do sleep 0.05; done`,
        INSTALLS_CLAUDE,
      ].join("\n"),
    )
    const started = (run: string) =>
      vi.waitFor(() =>
        expect(existsSync(join(gates, `${run}-started`))).toBe(true),
      )
    const install = agentInstallOf("claude")
    const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    const log = vi.fn()
    const first = ensureAgentInstalled("claude", install, log)
    await started("first")

    // When the second one takes the lock, as it does while the first is paused
    const lock = readdirSync(agentsDir).find((name) => name.endsWith(".lock"))!
    rmSync(join(agentsDir, lock), { recursive: true })
    const second = ensureAgentInstalled("claude", install, vi.fn())
    await started("second")
    await vi.waitFor(
      () =>
        expect(log).toHaveBeenCalledWith(
          "INFO",
          expect.stringContaining("lost the lock"),
        ),
      { timeout: 10_000 },
    )
    writeFileSync(join(gates, "first-go"), "")
    const firstIsDone = vi.fn()
    void first.then(firstIsDone)
    await new Promise((resolve) => setTimeout(resolve, 500))

    // Then the first one neither writes the folder nor goes on without it
    expect(firstIsDone).not.toHaveBeenCalled()
    expect(isAgentInstalled("claude", install)).toBe(false)

    // And once the second one has finished, both use its install
    writeFileSync(join(gates, "second-go"), "")
    expect(await first).toBe(await second)
    expect(rename).toHaveBeenCalledTimes(1)
    expect(npm.calls()).toHaveLength(2)
    expect(readdirSync(agentsDir)).toEqual([basename(await second)])
  }, 20_000)

  it("says what to do when another connect installs the agent for too long", async () => {
    // Given
    fakeNpm(INSTALLS_CLAUDE)
    vi.spyOn(lockfile, "lock").mockRejectedValueOnce(
      Object.assign(new Error("Lock file is already being held"), {
        code: "ELOCKED",
      }),
    )

    // When
    const installing = resolveClaude()

    // Then
    await expect(installing).rejects.toThrow(
      "Another connect command is still installing this agent. Wait until it has finished, then run the connect command again.",
    )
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
        `^codex-${install.version.replaceAll(".", "\\.")}-[0-9a-f]{12}\\.staging-${process.pid}-[^/\\\\]+$`,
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
    const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    expect(
      existsSync(agentsDir)
        ? readdirSync(agentsDir).filter((name) => name.startsWith("codex-"))
        : [],
    ).toEqual([])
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

  it("enforces 0o700 on adapter install directories", async () => {
    // Given an agents directory that other users can read
    fakeNpm(INSTALLS_CLAUDE)
    const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    mkdirSync(agentsDir, { recursive: true })
    chmodSync(agentsDir, 0o755)

    // When an adapter is installed
    const root = await ensureAgentInstalled(
      "claude",
      agentInstallOf("claude"),
      vi.fn(),
    )

    // Then both the agents directory and the install are private
    expect(statSync(agentsDir).mode & 0o777).toBe(0o700)
    expect(statSync(root).mode & 0o777).toBe(0o700)
  })
})

const withStatsPatch = (stats: Stats, patch: Partial<Stats>): Stats =>
  Object.assign(
    Object.create(Object.getPrototypeOf(stats) as object) as Stats,
    stats,
    patch,
  )

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const record = v as Record<string, unknown>
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((k) => [k, record[k]]),
      )
    }
    return v
  })

const expectedInstallKey = (install: AgentInstall): string => {
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        package: install.package,
        version: install.version,
        packageJson: install.packageJson,
        packageLock: install.packageLock,
      }),
    )
    .digest("hex")
    .slice(0, 12)
  return `${install.version}-${digest}`
}

const seedAdapterRoot = (
  dir: string,
  install: AgentInstall,
  mode = 0o755,
): void => {
  const pkgDir = join(dir, "node_modules", install.package)
  mkdirSync(join(pkgDir, "dist"), { recursive: true })
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ bin: { adapter: "dist/index.js" } }),
  )
  writeFileSync(join(pkgDir, "dist", "index.js"), "console.log('ok')\n")
  writeFileSync(join(dir, ".installed"), expectedInstallKey(install))
  chmodSync(dir, mode)
}

describe.skipIf(process.platform === "win32")(
  "POSIX fail-closed directory hardening",
  () => {
    it("rejects a foreign-owned installsDir without calling chmod", async () => {
      // Given an installsDir whose lstat reports a different owner UID
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true })
      chmodSync(agentsDir, 0o755)
      const foreignUid = (process.getuid?.() ?? 0) + 1
      vi.mocked(chmod).mockClear()
      vi.mocked(lstat).mockImplementation(async (target, options) => {
        const stats = await realFsPromises.lstat(target, options)
        return target === agentsDir
          ? withStatsPatch(stats as Stats, { uid: foreignUid })
          : stats
      })

      // When installing an adapter
      const installing = ensureAgentInstalled(
        "claude",
        agentInstallOf("claude"),
        vi.fn(),
      )

      // Then it fails closed without calling chmod or running npm
      await expect(installing).rejects.toThrow(/not owned by the current user/)
      expect(chmod).not.toHaveBeenCalled()
      expect(statSync(agentsDir).mode & 0o777).toBe(0o755)
      expect(npm.calls()).toEqual([])
    })

    it("rejects a symlinked install root before trusting .installed or marking in use", async () => {
      // Given a valid installsDir containing a symlink at the expected install root
      // pointing to a pre-seeded directory with .installed
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
      const targetRoot = tempFolder()
      seedAdapterRoot(targetRoot, install, 0o755)
      const rootLink = join(agentsDir, `claude-${expectedInstallKey(install)}`)
      symlinkSync(targetRoot, rootLink)
      vi.mocked(chmod).mockClear()

      // When ensuring the adapter is installed
      const installing = ensureAgentInstalled("claude", install, vi.fn())

      // Then it fails closed before trusting .installed or writing .in-use-<pid>
      await expect(installing).rejects.toThrow(/is not a private directory/)
      expect(chmod).not.toHaveBeenCalled()
      expect(statSync(targetRoot).mode & 0o777).toBe(0o755)
      expect(existsSync(join(targetRoot, `.in-use-${process.pid}`))).toBe(false)
      expect(npm.calls()).toEqual([])
    })
  },
)

describe("packageBinPath", () => {
  const createPackageFixture = (
    packageName: string,
    manifest: unknown,
  ): { root: string; packageDir: string } => {
    const root = tempFolder()
    const packageDir = join(root, "node_modules", packageName)
    mkdirSync(join(packageDir, "dist"), { recursive: true })
    writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest))
    return { root, packageDir }
  }

  it("accepts a valid in-package regular file for string and object manifest.bin", async () => {
    // Given packages with string, relative ./, and object bin declarations pointing to regular files
    for (const [pkg, manifest] of [
      ["demo-str", { bin: "dist/index.js" }],
      ["demo-dot", { bin: "./dist/index.js" }],
      ["@scope/demo-obj", { bin: { "demo-cli": "dist/index.js" } }],
    ] as const) {
      const { root, packageDir } = createPackageFixture(pkg, manifest)
      const entry = join(packageDir, "dist", "index.js")
      writeFileSync(entry, "console.log('ok')\n")

      // When resolving packageBinPath
      const resolved = await packageBinPath(root, pkg)

      // Then it returns the canonical realpath inside packageDir
      expect(resolved).toBe(realpathSync(entry))
    }
  })

  it("throws when manifest.bin is absent or an empty object", async () => {
    for (const manifest of [{}, { bin: {} }]) {
      const { root } = createPackageFixture("demo-nobin", manifest)
      await expect(packageBinPath(root, "demo-nobin")).rejects.toThrow(
        "demo-nobin declares no executable",
      )
    }
  })
})
