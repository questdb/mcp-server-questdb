import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { constants, existsSync, rmSync, type Stats } from "node:fs"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import lockfile from "proper-lockfile"
import type { Log } from "../types.js"
import { agentInstallsDir } from "./bridgeHome.js"

// The standalone build replaces this identifier with the parsed manifest.
declare const __BUNDLED_AGENT_INSTALLS__: unknown
// esbuild --define replaces this with "standalone" in the bundle. Its absence
// (the tsc/npm build) means "npm".
declare const __BRIDGE_DISTRIBUTION__: string | undefined

export type AgentInstall = {
  package: string
  version: string
  packageJson: Record<string, unknown>
  packageLock: Record<string, unknown>
}

type AgentInstalls = Record<string, AgentInstall>

const INSTALLED_MARKER = ".installed"
const INSTALL_DIR_MODE = 0o700
const IN_USE_FILE_MODE = 0o600
const IN_USE_OPEN_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_TRUNC |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0)
const MANIFEST_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

const verifyPrivateDir = async (
  dir: string,
  { allowMissing = false }: { allowMissing?: boolean } = {},
): Promise<boolean> => {
  let stats: Stats
  try {
    stats = await lstat(dir)
  } catch (err) {
    if (allowMissing && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return false
    }
    throw err
  }
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    (stats.mode & 0o1000) !== 0
  ) {
    throw new Error(`agent directory ${dir} is not a private directory`)
  }
  if (process.platform === "win32") return true
  const uid = process.getuid?.()
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`agent directory ${dir} is not owned by the current user`)
  }
  if ((stats.mode & 0o777) !== INSTALL_DIR_MODE) {
    await chmod(dir, INSTALL_DIR_MODE)
    const post = await lstat(dir)
    if (
      post.isSymbolicLink() ||
      !post.isDirectory() ||
      (post.mode & 0o1000) !== 0 ||
      (uid !== undefined && post.uid !== uid) ||
      post.dev !== stats.dev ||
      post.ino !== stats.ino ||
      (post.mode & 0o777) !== INSTALL_DIR_MODE
    ) {
      throw new Error(
        `agent directory ${dir} permissions could not be locked to 0700`,
      )
    }
  }
  return true
}

// Same split as bundledTools: a relative require from beside a downloaded
// single-file bundle is a supply-chain hazard, so isolate it in its own
// binding reached only on the npm channel. The standalone distribution guard
// folds in esbuild and tree-shakes the require out of the bundle completely.
const loadNpmAgentInstalls = (): unknown =>
  createRequire(import.meta.url)("../consts/agent-installs.json")

let agentInstalls: AgentInstalls | null = null

// Read on first use: the manifest is large, and only installing an agent
// needs it.
export const agentInstallOf = (id: string): AgentInstall => {
  agentInstalls ??= (
    typeof __BUNDLED_AGENT_INSTALLS__ !== "undefined"
      ? __BUNDLED_AGENT_INSTALLS__
      : typeof __BRIDGE_DISTRIBUTION__ !== "undefined" &&
          __BRIDGE_DISTRIBUTION__ === "standalone"
        ? (() => {
            throw new Error(
              "standalone bundle is missing its inlined agent installs",
            )
          })()
        : loadNpmAgentInstalls()
  ) as AgentInstalls
  const install = agentInstalls[id]
  if (!install) throw new Error(`no pinned install for agent '${id}'`)
  return install
}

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

const installKey = (install: AgentInstall): string => {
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

const installRoot = (id: string, install: AgentInstall): string =>
  join(agentInstallsDir(), `${id}-${installKey(install)}`)

export const NPM_MISSING =
  "npm was not found. It comes with Node.js: install Node.js from " +
  "https://nodejs.org, then run the connect command again."

// npm's own reason for a failed install, without its log boilerplate: the
// lines it marks as errors, less the bare code, syscall and errno lines.
export const npmFailureReason = (output: string): string => {
  const reasons = output
    .split(/\r?\n/)
    .map((line) => /^npm (?:ERR!|error)\s+(.*)$/.exec(line)?.[1]?.trim() ?? "")
    .filter(
      (line) =>
        line !== "" &&
        !/^(code|syscall|errno|path|dest)\b/.test(line) &&
        !/complete log of this run/i.test(line),
    )
  const lastLine = output.trim().split(/\r?\n/).at(-1)?.trim() ?? ""
  return [...new Set(reasons)].slice(0, 2).join(" ") || lastLine
}

class NpmCommandError extends Error {
  constructor(readonly output: string) {
    super(output)
  }
}

const runNpm = (args: string[], cwd: string, log: Log): Promise<void> =>
  new Promise((resolve, reject) => {
    const isWindows = process.platform === "win32"
    const child = spawn(isWindows ? "npm.cmd" : "npm", args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: isWindows,
    })
    const output: string[] = []
    const collect = (chunk: Buffer) => output.push(chunk.toString("utf8"))
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    child.once("error", (err: Error & { code?: string }) => {
      reject(
        err.code === "ENOENT" ? new Error(NPM_MISSING, { cause: err }) : err,
      )
    })
    child.once("close", (code) => {
      if (code === 0) return resolve()
      const text = output.join("")
      log("ERROR", `npm ${args[0] ?? ""} failed:\n${text}`)
      // cmd.exe, not npm, answers when npm.cmd is missing: exit code 9009
      // across all Windows locales, or the English "is not recognized" text.
      if (isWindows && (code === 9009 || /is not recognized/i.test(text))) {
        return reject(new Error(NPM_MISSING))
      }
      reject(new NpmCommandError(text))
    })
  })

const runNpmCi = async (cwd: string, log: Log): Promise<void> => {
  try {
    await runNpm(
      [
        "ci",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--omit=dev",
        "--legacy-peer-deps",
        "--omit=optional",
      ],
      cwd,
      log,
    )
  } catch (err) {
    if (err instanceof NpmCommandError) {
      throw new Error(
        `npm could not install the ACP adapter: ${npmFailureReason(err.output)}`,
        { cause: err },
      )
    }
    throw err
  }
}

// codex-acp ships its complete adapter in dist/index.js. Installing its
// declared dependency tree would also install Codex. Extract just the adapter
// from the same integrity-locked npm release instead.
const exec = promisify(execFile)
const installCodexAdapter = async (
  dir: string,
  install: AgentInstall,
  log: Log,
): Promise<void> => {
  const packages = install.packageLock.packages as Record<
    string,
    { integrity: string }
  >
  const expected = packages[`node_modules/${install.package}`].integrity
  const spec = `${install.package}@${install.version}`
  try {
    await runNpm(["pack", "--ignore-scripts", "--json", spec], dir, log)
  } catch (err) {
    if (err instanceof NpmCommandError) {
      throw new Error(
        `Could not download the Codex ACP adapter. Check your npm registry connection and try again.`,
        { cause: err },
      )
    }
    throw err
  }
  const archiveName = `agentclientprotocol-codex-acp-${install.version}.tgz`
  const archive = join(dir, archiveName)
  if (!existsSync(archive))
    throw new Error("npm returned an unexpected Codex ACP adapter archive.")
  const digest = createHash("sha512")
    .update(await readFile(archive))
    .digest("base64")
  if (`sha512-${digest}` !== expected)
    throw new Error(
      "The Codex ACP adapter download failed its integrity check. Try again.",
    )
  const destRel = join("node_modules", install.package)
  const dest = join(dir, destRel)
  await mkdir(dest, { recursive: true, mode: INSTALL_DIR_MODE })
  await verifyPrivateDir(dest)
  try {
    // Run from `dir` with relative paths so GNU tar on Windows does not
    // misinterpret a drive-letter colon as a remote host (and bsdtar rejects
    // --force-local).
    await exec(
      "tar",
      [
        "-xf",
        archiveName,
        "-C",
        destRel,
        "--strip-components=1",
        "package/package.json",
        "package/dist/index.js",
      ],
      { cwd: dir },
    )
  } catch (err) {
    const execErr = err as { stderr?: unknown; stdout?: unknown } | null
    const output = [execErr?.stderr, execErr?.stdout]
      .map((chunk) =>
        typeof chunk === "string"
          ? chunk
          : Buffer.isBuffer(chunk)
            ? chunk.toString("utf8")
            : "",
      )
      .filter((chunk) => chunk.trim() !== "")
      .join("\n")
    log(
      "ERROR",
      output
        ? `tar failed:\n${output}`
        : `tar failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    throw new Error(
      "Could not unpack the Codex ACP adapter. Make sure tar is available on PATH and try again.",
      { cause: err },
    )
  }
  await rm(archive)
}

const isStrictlyWithin = (dir: string, candidate: string): boolean => {
  const rel = relative(dir, candidate)
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  )
}

const isMissingOrInvalidPathError = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return (
    code === "ENOENT" ||
    code === "ENOTDIR" ||
    code === "EISDIR" ||
    code === "ELOOP" ||
    code === "EMLINK" ||
    code === "ENAMETOOLONG" ||
    code === "EINVAL"
  )
}

// The entry script an installed package declares as its executable; null
// when the install is missing it or its manifest/target is invalid.
export const packageBinPath = async (
  root: string,
  packageName: string,
): Promise<string | null> => {
  if (root.includes("\0") || packageName.includes("\0")) return null
  const resolvedRoot = resolve(root)
  const resolvedNodeModules = join(resolvedRoot, "node_modules")
  const resolvedPackageDir = resolve(resolvedNodeModules, packageName)
  if (!isStrictlyWithin(resolvedNodeModules, resolvedPackageDir)) return null
  const packageSegments = relative(
    resolvedNodeModules,
    resolvedPackageDir,
  ).split(sep)

  let realRoot: string
  let realPackageDir: string
  let rawManifest: string
  try {
    const canonicalRoot = await realpath(resolvedRoot)
    let currentDir = canonicalRoot
    for (const segment of ["node_modules", ...packageSegments]) {
      currentDir = join(currentDir, segment)
      const dirStats = await lstat(currentDir)
      if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) return null
    }
    const manifestPath = join(currentDir, "package.json")
    const manifestStats = await lstat(manifestPath)
    if (manifestStats.isSymbolicLink() || !manifestStats.isFile()) return null

    const [canonicalPackageDir, realManifestPath] = await Promise.all([
      realpath(currentDir),
      realpath(manifestPath),
    ])
    if (
      !isStrictlyWithin(canonicalRoot, canonicalPackageDir) ||
      !isStrictlyWithin(canonicalPackageDir, realManifestPath)
    ) {
      return null
    }

    realRoot = canonicalRoot
    realPackageDir = canonicalPackageDir
    const handle = await open(realManifestPath, MANIFEST_OPEN_FLAGS)
    try {
      const handleStats = await handle.stat()
      if (!handleStats.isFile()) return null
      rawManifest = await handle.readFile("utf8")
    } finally {
      await handle.close()
    }
  } catch (err) {
    if (isMissingOrInvalidPathError(err)) return null
    throw err
  }

  let manifest: unknown
  try {
    manifest = JSON.parse(rawManifest) as unknown
  } catch {
    return null
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return null
  }
  const rawBin = (manifest as Record<string, unknown>).bin
  if (rawBin === undefined) {
    throw new Error(`${packageName} declares no executable`)
  }
  let bin: unknown
  if (typeof rawBin === "string") {
    bin = rawBin
  } else if (
    rawBin !== null &&
    typeof rawBin === "object" &&
    !Array.isArray(rawBin)
  ) {
    const values = Object.values(rawBin as Record<string, unknown>)
    if (values.length === 0) {
      throw new Error(`${packageName} declares no executable`)
    }
    bin = values[0]
  } else {
    return null
  }
  if (
    typeof bin !== "string" ||
    bin.trim() === "" ||
    bin.includes("\0") ||
    isAbsolute(bin)
  ) {
    return null
  }
  const entry = resolve(realPackageDir, bin)
  if (!isStrictlyWithin(realPackageDir, entry)) return null
  try {
    const entryStats = await lstat(entry)
    if (entryStats.isSymbolicLink() || !entryStats.isFile()) return null
    const realEntry = await realpath(entry)
    if (
      !isStrictlyWithin(realRoot, realEntry) ||
      !isStrictlyWithin(realPackageDir, realEntry)
    ) {
      return null
    }
    return realEntry
  } catch (err) {
    if (isMissingOrInvalidPathError(err)) return null
    throw err
  }
}

const hasInstalledMarker = (root: string): boolean =>
  existsSync(join(root, INSTALLED_MARKER))

export const isAgentInstalled = (id: string, install: AgentInstall): boolean =>
  hasInstalledMarker(installRoot(id, install))

const STAGING_PID = /\.staging-(\d+)-[^/\\]+$/

// EPERM: the process runs as another user.
const isProcessRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

// An MCP server stopped while it installed, by Ctrl+C or a crash, leaves its
// staging folder behind. One whose MCP server still runs may be installing.
const removeAbandonedStaging = async (log: Log): Promise<void> => {
  const dir = agentInstallsDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  for (const name of names) {
    const pid = STAGING_PID.exec(name)?.[1]
    if (!pid || isProcessRunning(Number(pid))) continue
    await rm(join(dir, name), { recursive: true, force: true }).catch(
      (err: unknown) => {
        log("WARN", `could not remove ${name}: ${String(err)}`)
      },
    )
  }
}

const IN_USE_MARKER = /^\.in-use-(\d+)$/
const INSTALL_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const inUseMarkers = new Set<string>()
const removeInUseMarkers = () => {
  for (const marker of inUseMarkers) rmSync(marker, { force: true })
}

const writeInUseMarker = async (dir: string): Promise<string> => {
  const marker = join(dir, `.in-use-${process.pid}`)
  if (typeof constants.O_NOFOLLOW !== "number") {
    try {
      if ((await lstat(marker)).isSymbolicLink()) {
        throw new Error(`in-use marker ${marker} must not be a symbolic link`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
  }
  const handle = await open(marker, IN_USE_OPEN_FLAGS, IN_USE_FILE_MODE)
  try {
    const stats = await handle.stat()
    if (!stats.isFile()) {
      throw new Error(`in-use marker ${marker} is not a regular file`)
    }
  } finally {
    await handle.close()
  }
  return marker
}

const registerInUseMarker = (marker: string): void => {
  if (inUseMarkers.size === 0) process.once("exit", removeInUseMarkers)
  inUseMarkers.add(marker)
}

// Each MCP server marks the install it runs its agent from, so another one
// that prunes old versions keeps it. A marker left by an MCP server that was
// killed does not count, as its process no longer runs.
const markInUse = async (root: string, log: Log): Promise<void> => {
  try {
    registerInUseMarker(await writeInUseMarker(root))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw err
    log("WARN", `could not mark ${root} as in use: ${String(err)}`)
  }
}

// A folder that cannot be read counts as in use, so it is never removed.
const isInUse = async (
  folder: string,
  excludePid?: number,
): Promise<boolean> => {
  try {
    return (await readdir(folder)).some((name) => {
      const pid = IN_USE_MARKER.exec(name)?.[1]
      if (pid === undefined) return false
      const ownerPid = Number(pid)
      return ownerPid !== excludePid && isProcessRunning(ownerPid)
    })
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

type InstallLock = { isLost: () => boolean; release: () => Promise<void> }

const tryLockInstall = async (
  folder: string,
  name: string,
  log: Log,
): Promise<InstallLock | null> => {
  let isLost = false
  try {
    const release = await lockfile.lock(folder, {
      realpath: false,
      retries: 0,
      onCompromised: (err) => {
        isLost = true
        log("INFO", `lost the lock of ${folder}: ${err.message}`)
      },
    })
    return {
      isLost: () => isLost,
      release: async () => {
        if (!isLost) await release()
      },
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ELOCKED" && code !== "ENOENT") {
      log("WARN", `could not lock ${name}: ${String(err)}`)
    }
    return null
  }
}

// Removes the agent's other installs, left by earlier pins,
// unless a running MCP server still uses one.
const removeOtherVersions = async (
  id: string,
  currentKey: string,
  log: Log,
): Promise<void> => {
  const dir = agentInstallsDir()
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (err) {
    log("WARN", `could not list old agent installs: ${String(err)}`)
    return
  }
  for (const name of names) {
    if (STAGING_PID.test(name) || name.endsWith(".lock")) continue
    const other = name.startsWith(`${id}-`) ? name.slice(id.length + 1) : ""
    if (other === currentKey || !INSTALL_VERSION.test(other)) continue
    const folder = join(dir, name)
    const lock = await tryLockInstall(folder, name, log)
    if (!lock) continue
    try {
      if (lock.isLost() || (await isInUse(folder))) continue
      await rm(folder, { recursive: true, force: true }).catch(
        (err: unknown) => {
          log("WARN", `could not remove ${name}: ${String(err)}`)
        },
      )
    } finally {
      await lock.release().catch((err: unknown) => {
        log("WARN", `could not release lock of ${name}: ${String(err)}`)
      })
    }
  }
}

// A refused move is fine only when a finished install is at `root` anyway.
// Windows refuses it while another program, such as antivirus, reads the new
// files, so it is tried again there for about a second.
const moveIntoPlace = async (staging: string, root: string): Promise<void> => {
  for (let retries = process.platform === "win32" ? 10 : 0; ; retries--) {
    try {
      return await rename(staging, root)
    } catch (err) {
      if (hasInstalledMarker(root)) return
      if (retries === 0) throw err
      await delay(100)
    }
  }
}

// Another connect takes the lock of one that did not refresh it for 10 seconds,
// as when Ctrl+Z or the computer's sleep paused it.
const lockInstall = async (root: string, log: Log): Promise<InstallLock> => {
  let isLost = false
  try {
    const release = await lockfile.lock(root, {
      realpath: false,
      retries: {
        forever: true,
        minTimeout: 50,
        maxTimeout: 500,
        maxRetryTime: 5 * 60_000,
        randomize: true,
      },
      onCompromised: (err) => {
        isLost = true
        log("INFO", `lost the lock of ${root}: ${err.message}`)
      },
    })
    return {
      isLost: () => isLost,
      release: async () => {
        if (!isLost) await release()
      },
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ELOCKED") throw err
    throw new Error(
      "Another connect command is still installing this agent. Wait until it has finished, then run the connect command again.",
      { cause: err },
    )
  }
}

// Installs the pinned package once per version and lockfile, returning its
// folder. Installs of the same key are serialized with a lockfile so
// concurrent bridges do not race or delete an active adapter underneath one
// another. Each install builds into a staging folder and moves it into place.
// With `replace`, an install whose files are damaged is installed again unless
// another running bridge still uses it. Once the pinned install is in place,
// the agent's other installs are removed.
export const ensureAgentInstalled = async (
  id: string,
  install: AgentInstall,
  log: Log,
  { replace = false }: { replace?: boolean } = {},
): Promise<string> => {
  const installsDir = agentInstallsDir()
  const key = installKey(install)
  const root = join(installsDir, `${id}-${key}`)
  await mkdir(installsDir, { recursive: true, mode: INSTALL_DIR_MODE })
  await verifyPrivateDir(installsDir)
  await removeAbandonedStaging(log)
  let lock = await lockInstall(root, log)
  try {
    const rootExists = await verifyPrivateDir(root, { allowMissing: true })
    if (replace || !rootExists || !hasInstalledMarker(root)) {
      if (rootExists && (await isInUse(root, process.pid))) {
        log(
          "WARN",
          `skipping reinstall of ${id}-${key}: in use by another running process`,
        )
      } else {
        const staging = await mkdtemp(
          join(installsDir, `${id}-${key}.staging-${process.pid}-`),
        )
        try {
          await verifyPrivateDir(staging)
          await writeFile(
            join(staging, "package.json"),
            JSON.stringify(install.packageJson),
          )
          await writeFile(
            join(staging, "package-lock.json"),
            JSON.stringify(install.packageLock),
          )
          if (id === "codex") await installCodexAdapter(staging, install, log)
          else await runNpmCi(staging, log)
          await writeFile(join(staging, INSTALLED_MARKER), key)
          await writeInUseMarker(staging)
          // Only the holder of the lock may write `root`. Whoever took it can
          // have finished the install by the time it is free again.
          if (lock.isLost()) lock = await lockInstall(root, log)
          const currentRootExists = await verifyPrivateDir(root, {
            allowMissing: true,
          })
          if (
            (replace || !currentRootExists || !hasInstalledMarker(root)) &&
            !(currentRootExists && (await isInUse(root, process.pid)))
          ) {
            // A root without the marker is an interrupted install; replace it.
            await rm(root, { recursive: true, force: true })
            await moveIntoPlace(staging, root)
          }
        } finally {
          // Only logged, so that it does not hide why an install failed. The
          // next connect removes the folder.
          await rm(staging, { recursive: true, force: true }).catch(
            (err: unknown) => {
              log("WARN", `could not remove ${staging}: ${String(err)}`)
            },
          )
        }
      }
      await verifyPrivateDir(root)
    }
    await markInUse(root, log)
  } finally {
    await lock.release()
  }
  await removeOtherVersions(id, key, log)
  return root
}
