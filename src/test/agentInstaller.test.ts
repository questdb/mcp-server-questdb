import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  chmodSync,
  existsSync,
  lstatSync,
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
import { chmod, lstat, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build as esbuild } from "esbuild"
import lockfile from "proper-lockfile"
import { afterEach, describe, expect, it, vi } from "vitest"

const { realFsPromises } = vi.hoisted(() => ({
  realFsPromises: {} as {
    -readonly [K in
      | "chmod"
      | "lstat"
      | "rename"
      | "rm"]: (typeof import("node:fs/promises"))[K]
  },
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  realFsPromises.chmod = actual.chmod
  realFsPromises.lstat = actual.lstat
  realFsPromises.rename = actual.rename
  realFsPromises.rm = actual.rm
  return {
    ...actual,
    chmod: vi.fn(actual.chmod),
    lstat: vi.fn(actual.lstat),
    rename: vi.fn(actual.rename),
    rm: vi.fn(actual.rm),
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
  vi.mocked(rm).mockReset().mockImplementation(realFsPromises.rm)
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
  it.each([
    [
      "claude",
      'Der Befehl "npm.cmd" ist entweder falsch geschrieben oder\r\nkonnte nicht gefunden werden.\r\n',
    ],
    [
      "codex",
      "'npm.cmd' n'est pas reconnu en tant que commande interne\r\nou externe, un programme exécutable ou un fichier de commandes.\r\n",
    ],
    [
      "pi",
      "'npm.cmd' は、内部コマンドまたは外部コマンド、\r\n操作可能なプログラムまたはバッチ ファイルとして認識されていません。\r\n",
    ],
  ] as const)(
    "reports missing npm for %s when Windows cmd.exe exits with 9009 and localized stderr",
    async (id, localizedStderr) => {
      // Given a non-English Windows host where cmd.exe exits 9009 for missing npm.cmd
      vi.stubEnv("HOME", tempFolder())
      vi.stubEnv("QUESTDB_MCP_SERVER_HOME", tempFolder())
      vi.spyOn(process, "platform", "get").mockReturnValue("win32")
      const observed: Array<{
        command: string
        args: readonly string[]
        shell: unknown
      }> = []
      spawnOverride = (command, args, options) => {
        observed.push({ command, args, shell: options.shell })
        return fakeSpawnChild(9009, localizedStderr)
      }

      // When
      const installing = ensureAgentInstalled(
        id,
        agentInstallOf(id),
        () => undefined,
      )

      // Then
      await expect(installing).rejects.toThrow(NPM_MISSING)
      expect(observed).toHaveLength(1)
      expect(observed[0]).toMatchObject({ command: "npm.cmd", shell: true })
    },
  )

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
    const abandoned = join(
      agents,
      `claude-${version}.staging-${stoppedPid}-1`,
      "package.json",
    )
    const abandonedRandom = join(
      agents,
      `claude-${version}.staging-${stoppedPid}-aB3xYz`,
      "package.json",
    )
    const installing = join(
      agents,
      `claude-${version}.staging-${process.pid}-1`,
      "package.json",
    )
    const installingRandom = join(
      agents,
      `claude-${version}.staging-${process.pid}-Ef9kLm`,
      "package.json",
    )
    for (const file of [
      abandoned,
      abandonedRandom,
      installing,
      installingRandom,
    ]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, "{}")
    }

    // When connect starts the agent
    await resolveClaude()

    // Then
    expect(existsSync(dirname(abandoned))).toBe(false)
    expect(existsSync(dirname(abandonedRandom))).toBe(false)
    expect(existsSync(installing)).toBe(true)
    expect(existsSync(installingRandom)).toBe(true)
  })

  it.each(["packageJson", "packageLock"] as const)(
    "reinstalls and prunes the old cache dir when %s changes under the same version",
    async (changedField) => {
      // Given an already-installed adapter whose prior process has exited, plus
      // a legacy unhashed cache directory for the same version
      const npm = fakeNpm("mkdir -p node_modules")
      const release1 = structuredClone(agentInstallOf("pi"))
      const root1 = await ensureAgentInstalled("pi", release1, () => undefined)
      const escapedVersion = release1.version.replaceAll(".", "\\.")
      expect(basename(root1)).toMatch(
        new RegExp(`^pi-${escapedVersion}-[0-9a-f]{12}$`),
      )
      expect(npm.calls()).toHaveLength(1)
      expectNpmCiCall(npm.calls()[0])

      // Reordering object keys without changing values reuses the same cache key
      const reorderedDeps = Object.fromEntries(
        Object.entries(
          release1.packageJson.dependencies as Record<string, string>,
        ).reverse(),
      )
      expect(
        isAgentInstalled("pi", {
          ...release1,
          packageJson: { ...release1.packageJson, dependencies: reorderedDeps },
        }),
      ).toBe(true)

      // Prior process exited, releasing its in-use marker
      rmSync(join(root1, `.in-use-${process.pid}`))
      const legacyDir = join(dirname(root1), `pi-${release1.version}`)
      mkdirSync(legacyDir, { recursive: true })
      writeFileSync(join(legacyDir, ".installed"), release1.version)

      // When packageJson or packageLock changes while install.version stays identical
      const release2 = structuredClone(release1)
      if (changedField === "packageJson") {
        ;(release2.packageJson.dependencies as Record<string, string>).zod =
          "9.9.9"
      } else {
        const packages = release2.packageLock.packages as Record<
          string,
          Record<string, unknown>
        >
        packages["node_modules/@agentclientprotocol/sdk"] = {
          ...packages["node_modules/@agentclientprotocol/sdk"],
          version: "9.9.9",
          integrity: "sha512-updated-transitive-dep==",
        }
      }

      expect(isAgentInstalled("pi", release2)).toBe(false)
      const root2 = await ensureAgentInstalled("pi", release2, () => undefined)

      // Then a fresh install runs in a new cache directory and old dirs are pruned
      expect(root2).not.toBe(root1)
      expect(basename(root2)).toMatch(
        new RegExp(`^pi-${escapedVersion}-[0-9a-f]{12}$`),
      )
      expect(npm.calls()).toHaveLength(2)
      expectNpmCiCall(npm.calls()[1])
      expect(isAgentInstalled("pi", release2)).toBe(true)
      expect(existsSync(root2)).toBe(true)
      expect(existsSync(root1)).toBe(false)
      expect(existsSync(legacyDir)).toBe(false)
      expect(
        JSON.parse(readFileSync(join(root2, "package.json"), "utf8")),
      ).toEqual(release2.packageJson)
      expect(
        JSON.parse(readFileSync(join(root2, "package-lock.json"), "utf8")),
      ).toEqual(release2.packageLock)
    },
  )

  it("keeps an in-use cache dir intact when installing an updated lockfile under the same version", async () => {
    // Given an installed adapter still marked in use by a running process
    const npm = fakeNpm("mkdir -p node_modules")
    const release1 = structuredClone(agentInstallOf("pi"))
    const root1 = await ensureAgentInstalled("pi", release1, () => undefined)

    // When a lockfile update arrives under the same version
    const release2 = structuredClone(release1)
    const packages = release2.packageLock.packages as Record<
      string,
      Record<string, unknown>
    >
    packages["node_modules/semver"] = {
      ...packages["node_modules/semver"],
      version: "9.9.9",
    }
    const root2 = await ensureAgentInstalled("pi", release2, () => undefined)

    // Then the updated spec installs freshly while the live install stays intact
    expect(root2).not.toBe(root1)
    expect(npm.calls()).toHaveLength(2)
    expect(existsSync(root1)).toBe(true)
    expect(existsSync(root2)).toBe(true)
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

    // Case 2: the refusal is reported even when the cleanup is refused too
    vi.mocked(rename).mockRejectedValueOnce(refused)
    vi.mocked(rm).mockImplementation(async (target, options) => {
      if (String(target).includes(".staging-")) throw new Error("EBUSY")
      return realFsPromises.rm(target, options)
    })
    await expect(ensureAgentInstalled("claude", install, log)).rejects.toBe(
      refused,
    )
    expect(log).toHaveBeenCalledWith("WARN", expect.stringContaining("EBUSY"))
    vi.mocked(rm).mockImplementation(realFsPromises.rm)

    // Case 3: on Windows the move is tried again, without a second download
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

  it("enforces 0o700 on adapter install directories and uses exclusive mkdtemp staging", async () => {
    // Given a pre-existing permissive agents directory and a Codex install fixture
    const { archivePath, archiveName, install } = createCodexFixture()
    const realTar = spawnSync("sh", ["-c", "command -v tar"], {
      encoding: "utf8",
      env: { ...process.env, PATH: ["/bin", "/usr/bin"].join(delimiter) },
    }).stdout.trim()
    expect(realTar).not.toBe("")
    const bin = tempFolder()
    const stagingInfoFile = join(bin, "staging-info")
    writeCodexFakeNpm(bin, archivePath, archiveName)
    writeFileSync(
      join(bin, "tar"),
      [
        "#!/bin/sh",
        `"${process.execPath}" -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify({ cwd: process.cwd(), cwdMode: fs.statSync(process.cwd()).mode & 0o777, destMode: fs.statSync(process.argv[2]).mode & 0o777 }))' "${stagingInfoFile}" "$4"`,
        `exec "${realTar}" "$@"`,
      ].join("\n") + "\n",
      { mode: 0o755 },
    )
    isolate(bin)
    const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
    mkdirSync(agentsDir, { recursive: true, mode: 0o755 })
    chmodSync(agentsDir, 0o755)
    expect(statSync(agentsDir).mode & 0o777).toBe(0o755)

    // When Codex adapter is installed
    const root = await ensureAgentInstalled("codex", install, vi.fn())

    // Then agentInstallsDir, staging dir, installed root, and Codex dest are all 0o700
    expect(statSync(agentsDir).mode & 0o777).toBe(0o700)
    expect(statSync(root).mode & 0o777).toBe(0o700)
    const dest = join(root, "node_modules", install.package)
    expect(statSync(dest).mode & 0o777).toBe(0o700)
    const stagingInfo = JSON.parse(readFileSync(stagingInfoFile, "utf8")) as {
      cwd: string
      cwdMode: number
      destMode: number
    }
    expect(stagingInfo.cwdMode).toBe(0o700)
    expect(stagingInfo.destMode).toBe(0o700)
    expect(basename(stagingInfo.cwd)).toMatch(
      new RegExp(
        `^codex-${install.version.replaceAll(".", "\\.")}-[0-9a-f]{12}\\.staging-${process.pid}-.{6}$`,
      ),
    )
    expect(existsSync(stagingInfo.cwd)).toBe(false)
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
    it("rejects a symlinked installsDir without modifying or pruning its target", async () => {
      // Given bridgeHome()/agents is a symlink to another folder with an abandoned staging dir
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const home = process.env.QUESTDB_MCP_SERVER_HOME!
      const targetDir = tempFolder()
      chmodSync(targetDir, 0o755)
      const stoppedPid = spawnSync(process.execPath, ["-e", ""]).pid
      const staged = join(targetDir, `claude-0.1.0.staging-${stoppedPid}-abc`)
      mkdirSync(staged, { recursive: true })
      symlinkSync(targetDir, join(home, "agents"))
      vi.mocked(chmod).mockClear()

      // When installing an adapter
      const installing = ensureAgentInstalled(
        "claude",
        agentInstallOf("claude"),
        vi.fn(),
      )

      // Then ensureAgentInstalled fails closed and leaves the symlink target untouched
      await expect(installing).rejects.toThrow(/is not a private directory/)
      expect(chmod).not.toHaveBeenCalled()
      expect(statSync(targetDir).mode & 0o777).toBe(0o755)
      expect(existsSync(staged)).toBe(true)
      expect(npm.calls()).toEqual([])
    })

    it("rejects a sticky-bit installsDir without calling chmod or installing", async () => {
      // Given a sticky-bit agents directory
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true })
      chmodSync(agentsDir, 0o1755)
      vi.mocked(chmod).mockClear()

      // When installing an adapter
      const installing = ensureAgentInstalled(
        "claude",
        agentInstallOf("claude"),
        vi.fn(),
      )

      // Then it fails closed without calling chmod or running npm
      await expect(installing).rejects.toThrow(/is not a private directory/)
      expect(chmod).not.toHaveBeenCalled()
      expect(lstatSync(agentsDir).mode & 0o1777).toBe(0o1755)
      expect(npm.calls()).toEqual([])
    })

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

    it("rejects an un-tightenable installsDir on no-op chmod, chmod error, and inode swap", async () => {
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true })
      chmodSync(agentsDir, 0o755)

      // Case 1: chmod succeeds as a no-op leaving mode 0o755
      vi.mocked(chmod).mockImplementation(async (target, mode) => {
        if (target === agentsDir) return undefined
        return realFsPromises.chmod(target, mode)
      })
      await expect(
        ensureAgentInstalled("claude", install, vi.fn()),
      ).rejects.toThrow(/permissions could not be locked to 0700/)
      expect(npm.calls()).toEqual([])

      // Case 2: chmod throws EPERM (not swallowed)
      vi.mocked(chmod).mockImplementation(async (target, mode) => {
        if (target === agentsDir) {
          const err = Object.assign(new Error("operation not permitted"), {
            code: "EPERM",
          })
          throw err
        }
        return realFsPromises.chmod(target, mode)
      })
      await expect(
        ensureAgentInstalled("claude", install, vi.fn()),
      ).rejects.toThrow(/operation not permitted/)
      expect(npm.calls()).toEqual([])

      // Case 3: post-chmod lstat reports a different inode
      vi.mocked(chmod).mockImplementation(realFsPromises.chmod)
      chmodSync(agentsDir, 0o755)
      let calls = 0
      vi.mocked(lstat).mockImplementation(async (target, options) => {
        const stats = await realFsPromises.lstat(target, options)
        if (target === agentsDir) {
          calls += 1
          if (calls === 2) {
            return withStatsPatch(stats as Stats, {
              ino: (stats as Stats).ino + 1,
            })
          }
        }
        return stats
      })
      await expect(
        ensureAgentInstalled("claude", install, vi.fn()),
      ).rejects.toThrow(/permissions could not be locked to 0700/)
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

    it("rejects a sticky-bit install root before trusting .installed or marking in use", async () => {
      // Given a pre-seeded install root with the sticky bit set
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
      const root = join(agentsDir, `claude-${expectedInstallKey(install)}`)
      seedAdapterRoot(root, install, 0o1755)
      vi.mocked(chmod).mockClear()

      // When ensuring the adapter is installed
      const installing = ensureAgentInstalled("claude", install, vi.fn())

      // Then it fails closed without calling chmod or writing .in-use-<pid>
      await expect(installing).rejects.toThrow(/is not a private directory/)
      expect(chmod).not.toHaveBeenCalled()
      expect(lstatSync(root).mode & 0o1777).toBe(0o1755)
      expect(existsSync(join(root, `.in-use-${process.pid}`))).toBe(false)
      expect(npm.calls()).toEqual([])
    })

    it("rejects a foreign-owned install root without calling chmod or marking in use", async () => {
      // Given a pre-seeded install root whose lstat reports a foreign owner UID
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
      const root = join(agentsDir, `claude-${expectedInstallKey(install)}`)
      seedAdapterRoot(root, install, 0o755)
      const foreignUid = (process.getuid?.() ?? 0) + 1
      vi.mocked(chmod).mockClear()
      vi.mocked(lstat).mockImplementation(async (target, options) => {
        const stats = await realFsPromises.lstat(target, options)
        return target === root
          ? withStatsPatch(stats as Stats, { uid: foreignUid })
          : stats
      })

      // When ensuring the adapter is installed
      const installing = ensureAgentInstalled("claude", install, vi.fn())

      // Then it rejects before calling chmod or writing .in-use-<pid>
      await expect(installing).rejects.toThrow(/not owned by the current user/)
      expect(chmod).not.toHaveBeenCalled()
      expect(statSync(root).mode & 0o777).toBe(0o755)
      expect(existsSync(join(root, `.in-use-${process.pid}`))).toBe(false)
      expect(npm.calls()).toEqual([])
    })

    it("rejects an un-tightenable install root on no-op chmod or chmod error", async () => {
      // Given a loose pre-seeded install root where chmod fails to lock to 0o700
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
      const root = join(agentsDir, `claude-${expectedInstallKey(install)}`)
      seedAdapterRoot(root, install, 0o755)

      vi.mocked(chmod).mockImplementation(async (target, mode) => {
        if (target === root) return undefined
        return realFsPromises.chmod(target, mode)
      })
      await expect(
        ensureAgentInstalled("claude", install, vi.fn()),
      ).rejects.toThrow(/permissions could not be locked to 0700/)
      expect(existsSync(join(root, `.in-use-${process.pid}`))).toBe(false)

      vi.mocked(chmod).mockImplementation(async (target, mode) => {
        if (target === root) {
          throw Object.assign(new Error("chmod blocked"), { code: "EPERM" })
        }
        return realFsPromises.chmod(target, mode)
      })
      await expect(
        ensureAgentInstalled("claude", install, vi.fn()),
      ).rejects.toThrow(/chmod blocked/)
      expect(existsSync(join(root, `.in-use-${process.pid}`))).toBe(false)
      expect(npm.calls()).toEqual([])
    })

    it("refuses symlink .in-use markers without truncating their target and creates regular markers with 0o600", async () => {
      // Given a valid pre-seeded adapter root containing a symlink .in-use-<pid>
      fakeNpm(INSTALLS_CLAUDE)
      const install = agentInstallOf("claude")
      const agentsDir = join(process.env.QUESTDB_MCP_SERVER_HOME!, "agents")
      mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
      const root = join(agentsDir, `claude-${expectedInstallKey(install)}`)
      seedAdapterRoot(root, install, 0o700)
      const targetFile = join(tempFolder(), "keep.txt")
      writeFileSync(targetFile, "untouched")
      const marker = join(root, `.in-use-${process.pid}`)
      symlinkSync(targetFile, marker)
      const log = vi.fn()

      // When ensuring the adapter is installed
      await ensureAgentInstalled("claude", install, log)

      // Then O_NOFOLLOW refuses the symlink without modifying targetFile
      expect(readFileSync(targetFile, "utf8")).toBe("untouched")
      expect(lstatSync(marker).isSymbolicLink()).toBe(true)
      expect(log).toHaveBeenCalledWith(
        "WARN",
        expect.stringContaining(`could not mark ${root} as in use`),
      )

      // And when the symlink is removed, markInUse creates a regular 0o600 file
      rmSync(marker)
      log.mockClear()
      await ensureAgentInstalled("claude", install, log)
      expect(lstatSync(marker).isSymbolicLink()).toBe(false)
      expect(lstatSync(marker).isFile()).toBe(true)
      expect(lstatSync(marker).mode & 0o777).toBe(0o600)
      expect(log).not.toHaveBeenCalled()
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

  it.each([
    ["null manifest", null],
    ["array manifest", []],
    ["numeric bin", { bin: 123 }],
    ["boolean bin", { bin: true }],
    ["null bin", { bin: null }],
    ["array bin", { bin: ["dist/index.js"] }],
    ["empty string bin", { bin: "" }],
    ["whitespace string bin", { bin: "   " }],
    ["object bin with number", { bin: { cli: 123 } }],
    ["object bin with boolean", { bin: { cli: true } }],
    ["object bin with null", { bin: { cli: null } }],
    [
      "object bin with nested object",
      { bin: { cli: { nested: "dist/index.js" } } },
    ],
    ["object bin with empty string", { bin: { cli: "" } }],
    ["object bin with whitespace", { bin: { cli: "   " } }],
  ])("returns null for %s without throwing", async (_label, manifest) => {
    const { root } = createPackageFixture("demo-bad-bin", manifest)
    await expect(packageBinPath(root, "demo-bad-bin")).resolves.toBeNull()
  })

  it("returns null on parent traversal, sibling-prefix escape, package root, and absolute paths", async () => {
    // Given benign files placed outside packageDir in parent, root, sibling-prefix, and external folders
    const externalFile = join(tempFolder(), "external.js")
    writeFileSync(externalFile, "console.log('external')\n")

    for (const bin of [
      "../outside.js",
      "../../outside.js",
      "dist/../../outside.js",
      "../demo-pkg-sibling/index.js",
      ".",
      "./",
      externalFile,
    ]) {
      const { root } = createPackageFixture("demo-pkg", { bin: { cli: bin } })
      writeFileSync(join(root, "node_modules", "outside.js"), "")
      writeFileSync(join(root, "outside.js"), "")
      mkdirSync(join(root, "node_modules", "demo-pkg-sibling"), {
        recursive: true,
      })
      writeFileSync(
        join(root, "node_modules", "demo-pkg-sibling", "index.js"),
        "",
      )

      await expect(packageBinPath(root, "demo-pkg")).resolves.toBeNull()
    }
  })

  it("returns null when manifest.bin resolves to a directory", async () => {
    const { root } = createPackageFixture("demo-dir", {
      bin: { cli: "dist" },
    })
    await expect(packageBinPath(root, "demo-dir")).resolves.toBeNull()
  })

  it("returns null when package.json is a directory instead of a regular file", async () => {
    // Given a package whose package.json path is a directory
    const root = tempFolder()
    const packageDir = join(root, "node_modules", "demo-dir-manifest")
    mkdirSync(join(packageDir, "package.json"), { recursive: true })
    mkdirSync(join(packageDir, "dist"), { recursive: true })
    writeFileSync(join(packageDir, "dist", "index.js"), "console.log('ok')\n")

    // When / Then
    await expect(packageBinPath(root, "demo-dir-manifest")).resolves.toBeNull()
  })

  it("returns null for traversal or NUL-containing package names", async () => {
    const root = tempFolder()
    mkdirSync(join(root, "node_modules"), { recursive: true })
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ bin: { cli: "index.js" } }),
    )
    writeFileSync(join(root, "index.js"), "console.log('root')\n")

    for (const pkg of ["", ".", "..", "../outside", "demo\0pkg"]) {
      await expect(packageBinPath(root, pkg)).resolves.toBeNull()
    }
  })

  it.skipIf(process.platform === "win32")(
    "returns null for symlinked package.json and symlinked package roots pointing to no-bin manifests",
    async () => {
      const outsideDir = tempFolder()
      const outsideManifestWithBin = join(outsideDir, "package-with-bin.json")
      writeFileSync(
        outsideManifestWithBin,
        JSON.stringify({ bin: { cli: "dist/index.js" } }),
      )

      // Case 1: symlinked package.json pointing outside root, even with a valid in-package bin target
      const rootOutManifest = tempFolder()
      const pkgOutManifest = join(
        rootOutManifest,
        "node_modules",
        "demo-manifest-out",
      )
      mkdirSync(join(pkgOutManifest, "dist"), { recursive: true })
      writeFileSync(
        join(pkgOutManifest, "dist", "index.js"),
        "console.log('ok')\n",
      )
      symlinkSync(outsideManifestWithBin, join(pkgOutManifest, "package.json"))
      await expect(
        packageBinPath(rootOutManifest, "demo-manifest-out"),
      ).resolves.toBeNull()

      // Case 2: symlinked package.json pointing to another regular file inside packageDir
      const rootInManifest = tempFolder()
      const pkgInManifest = join(
        rootInManifest,
        "node_modules",
        "demo-manifest-in",
      )
      mkdirSync(join(pkgInManifest, "dist"), { recursive: true })
      writeFileSync(
        join(pkgInManifest, "dist", "index.js"),
        "console.log('ok')\n",
      )
      const realManifest = join(pkgInManifest, "real-package.json")
      writeFileSync(
        realManifest,
        JSON.stringify({ bin: { cli: "dist/index.js" } }),
      )
      symlinkSync(realManifest, join(pkgInManifest, "package.json"))
      await expect(
        packageBinPath(rootInManifest, "demo-manifest-in"),
      ).resolves.toBeNull()

      // Case 3: broken symlink package.json
      const rootBrokenManifest = tempFolder()
      const pkgBrokenManifest = join(
        rootBrokenManifest,
        "node_modules",
        "demo-manifest-broken",
      )
      mkdirSync(pkgBrokenManifest, { recursive: true })
      symlinkSync(
        join(outsideDir, "missing-package.json"),
        join(pkgBrokenManifest, "package.json"),
      )
      await expect(
        packageBinPath(rootBrokenManifest, "demo-manifest-broken"),
      ).resolves.toBeNull()

      // Case 4: symlinked packageDir pointing outside root to manifests with no bin field
      for (const manifest of [{}, { bin: {} }]) {
        const externalNoBinPkg = tempFolder()
        writeFileSync(
          join(externalNoBinPkg, "package.json"),
          JSON.stringify(manifest),
        )
        const rootPkgLink = tempFolder()
        mkdirSync(join(rootPkgLink, "node_modules"), { recursive: true })
        symlinkSync(
          externalNoBinPkg,
          join(rootPkgLink, "node_modules", "demo-ext-nobin"),
        )
        await expect(
          packageBinPath(rootPkgLink, "demo-ext-nobin"),
        ).resolves.toBeNull()
      }

      // Case 5: symlinked node_modules and symlinked @scope pointing outside root to a no-bin manifest
      const externalNodeModules = tempFolder()
      mkdirSync(join(externalNodeModules, "@scope", "demo-nobin"), {
        recursive: true,
      })
      writeFileSync(
        join(externalNodeModules, "@scope", "demo-nobin", "package.json"),
        JSON.stringify({}),
      )
      const rootNodeModulesLink = tempFolder()
      symlinkSync(
        externalNodeModules,
        join(rootNodeModulesLink, "node_modules"),
      )
      await expect(
        packageBinPath(rootNodeModulesLink, "@scope/demo-nobin"),
      ).resolves.toBeNull()

      const rootScopeLink = tempFolder()
      mkdirSync(join(rootScopeLink, "node_modules"), { recursive: true })
      symlinkSync(
        join(externalNodeModules, "@scope"),
        join(rootScopeLink, "node_modules", "@scope"),
      )
      await expect(
        packageBinPath(rootScopeLink, "@scope/demo-nobin"),
      ).resolves.toBeNull()

      // Case 6: symlinked packageDir pointing up to root itself (where root/package.json has no bin)
      const rootSelfLink = tempFolder()
      writeFileSync(join(rootSelfLink, "package.json"), JSON.stringify({}))
      mkdirSync(join(rootSelfLink, "node_modules"), { recursive: true })
      symlinkSync(
        rootSelfLink,
        join(rootSelfLink, "node_modules", "demo-self-root"),
      )
      await expect(
        packageBinPath(rootSelfLink, "demo-self-root"),
      ).resolves.toBeNull()

      // Case 7: symlinked packageDir pointing to another package inside node_modules
      const { root: siblingRoot, packageDir: siblingTarget } =
        createPackageFixture("demo-sibling-target", {
          bin: { cli: "dist/index.js" },
        })
      writeFileSync(
        join(siblingTarget, "dist", "index.js"),
        "console.log('sibling')\n",
      )
      symlinkSync(
        siblingTarget,
        join(siblingRoot, "node_modules", "demo-sibling-link"),
      )
      await expect(
        packageBinPath(siblingRoot, "demo-sibling-link"),
      ).resolves.toBeNull()
    },
  )

  it.skipIf(process.platform === "win32")(
    "returns null for symlink bin files, escaping symlinked subdirectories, and symlinked packageDir",
    async () => {
      const outsideDir = tempFolder()
      const outsideFile = join(outsideDir, "index.js")
      writeFileSync(outsideFile, "console.log('outside')\n")

      // Case 1: symlink bin file pointing outside packageDir
      const outsideLink = createPackageFixture("demo-symlink-out", {
        bin: { cli: "dist/index.js" },
      })
      symlinkSync(outsideFile, join(outsideLink.packageDir, "dist", "index.js"))
      await expect(
        packageBinPath(outsideLink.root, "demo-symlink-out"),
      ).resolves.toBeNull()

      // Case 2: symlink bin file pointing to another regular file inside packageDir
      const insideLink = createPackageFixture("demo-symlink-in", {
        bin: { cli: "dist/link.js" },
      })
      const realInside = join(insideLink.packageDir, "dist", "real.js")
      writeFileSync(realInside, "console.log('inside')\n")
      symlinkSync(realInside, join(insideLink.packageDir, "dist", "link.js"))
      await expect(
        packageBinPath(insideLink.root, "demo-symlink-in"),
      ).resolves.toBeNull()

      // Case 3: regular file reached through a symlinked subdirectory pointing outside packageDir
      const dirEscape = createPackageFixture("demo-dir-escape", {
        bin: { cli: "linked/index.js" },
      })
      symlinkSync(outsideDir, join(dirEscape.packageDir, "linked"))
      await expect(
        packageBinPath(dirEscape.root, "demo-dir-escape"),
      ).resolves.toBeNull()

      // Case 4: symlinked packageDir pointing outside root
      const pkgEscapeRoot = tempFolder()
      const externalPkg = tempFolder()
      mkdirSync(join(externalPkg, "dist"), { recursive: true })
      writeFileSync(
        join(externalPkg, "package.json"),
        JSON.stringify({ bin: { cli: "dist/index.js" } }),
      )
      writeFileSync(join(externalPkg, "dist", "index.js"), "")
      mkdirSync(join(pkgEscapeRoot, "node_modules"), { recursive: true })
      symlinkSync(externalPkg, join(pkgEscapeRoot, "node_modules", "demo-ext"))
      await expect(
        packageBinPath(pkgEscapeRoot, "demo-ext"),
      ).resolves.toBeNull()

      // Case 5: broken symlink bin file
      const brokenLink = createPackageFixture("demo-broken-link", {
        bin: { cli: "dist/index.js" },
      })
      symlinkSync(
        join(outsideDir, "missing.js"),
        join(brokenLink.packageDir, "dist", "index.js"),
      )
      await expect(
        packageBinPath(brokenLink.root, "demo-broken-link"),
      ).resolves.toBeNull()
    },
  )

  it.skipIf(process.platform === "win32")(
    "reinstalls cleanly when an existing install has a corrupted non-string manifest.bin",
    async () => {
      // Given an installed Claude adapter whose package.json bin entry was corrupted to a number
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const initial = await resolveClaude()
      const pkgJsonPath = join(
        dirname(dirname(initial.args[0])),
        "package.json",
      )
      writeFileSync(
        pkgJsonPath,
        JSON.stringify({ bin: { "claude-agent-acp": 42 } }),
      )
      const notify = vi.fn()

      // When resolving Claude again
      const repaired = await resolveClaude(notify)

      // Then adapterEntry triggers a clean reinstall
      expect(notify).toHaveBeenCalledWith(
        "Reinstalling the Claude Code ACP adapter because its executable is missing.",
      )
      expect(npm.calls()).toHaveLength(2)
      expect(repaired.args[0]).toBe(initial.args[0])
      expect(existsSync(repaired.args[0])).toBe(true)
    },
  )

  it.skipIf(process.platform === "win32")(
    "reinstalls cleanly when an existing install has a symlinked packageDir pointing to a no-bin manifest outside root",
    async () => {
      // Given an installed Claude adapter whose packageDir was replaced with a symlink to an external no-bin package
      const npm = fakeNpm(INSTALLS_CLAUDE)
      const initial = await resolveClaude()
      const packageDir = dirname(dirname(initial.args[0]))
      const externalDir = tempFolder()
      const externalManifest = join(externalDir, "package.json")
      writeFileSync(externalManifest, JSON.stringify({ name: "external" }))
      rmSync(packageDir, { recursive: true, force: true })
      symlinkSync(externalDir, packageDir)
      const notify = vi.fn()

      // When resolving Claude again
      const repaired = await resolveClaude(notify)

      // Then adapterEntry triggers a clean reinstall
      expect(notify).toHaveBeenCalledWith(
        "Reinstalling the Claude Code ACP adapter because its executable is missing.",
      )
      expect(npm.calls()).toHaveLength(2)
      expect(repaired.args[0]).toBe(initial.args[0])
      expect(lstatSync(packageDir).isSymbolicLink()).toBe(false)
      expect(lstatSync(join(packageDir, "package.json")).isSymbolicLink()).toBe(
        false,
      )
      expect(readFileSync(externalManifest, "utf8")).toBe(
        JSON.stringify({ name: "external" }),
      )
    },
  )
})
