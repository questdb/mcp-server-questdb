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
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build as esbuild } from "esbuild"
import { afterEach, describe, expect, it, vi } from "vitest"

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
