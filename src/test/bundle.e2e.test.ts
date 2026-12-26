import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import WebSocket from "ws"
import { BUNDLED_TOOL_NAMES } from "../bundledTools.js"
import { bundleFileName, commandArg } from "../distribution.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"
import { NO_TTY_AGENT_ERROR } from "../agent/chooseAgent.js"

const execFileP = promisify(execFile)
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BUNDLE_SCRIPT = join(REPO_ROOT, "src/scripts/bundle.js")

type JsonRpcMessage = {
  id?: number
  result?: {
    serverInfo?: { name: string; version: string }
    tools?: { name: string }[]
    content?: { type: string; text: string }[]
  }
}

// The only executable a child may resolve from PATH. Node's own directory is
// not usable here: on Homebrew and nvm installs it also holds every globally
// installed tool, so a contributor with `codex` beside `node` would leak a
// real Codex CLI into the upgrade tests and `codex mcp get` would run against
// the synthetic CODEX_HOME.
let isolatedBin: string

const createIsolatedBin = (dir: string): string => {
  const bin = join(dir, "isolated-bin")
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, basename(process.execPath)))
  return bin
}

// Keep every child away from the contributor's bridge settings and agent
// configs. The explicit allowlist retains only the OS values needed to launch
// Node; bridge-specific variables from the host cannot affect the test.
const isolatedEnv = (home: string): NodeJS.ProcessEnv => ({
  HOME: home,
  USERPROFILE: home,
  CODEX_HOME: join(home, ".codex"),
  QUESTDB_SKILL_CHECK: "0",
  PATH: isolatedBin,
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
  ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
  ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
  ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
  ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
})

type TrackedChild = {
  child: ChildProcess
  exited: Promise<number | null>
  pidFile?: string
}

const waitForExit = (
  exited: Promise<number | null>,
  ms: number,
): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

const stopTrackedChild = async ({
  child,
  exited,
  pidFile,
}: TrackedChild): Promise<void> => {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM")
    } catch {
      /* already exited */
    }
    if (!(await waitForExit(exited, 5_000))) {
      try {
        child.kill("SIGKILL")
      } catch {
        /* already exited */
      }
      await waitForExit(exited, 2_000)
    }
  }
  if (pidFile && existsSync(pidFile)) {
    const pids = readFileSync(pidFile, "utf8")
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && isRunning(pid))
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGTERM")
      } catch {
        /* already exited */
      }
    }
    if (pids.length > 0) {
      const deadline = Date.now() + 2_000
      while (pids.some(isRunning) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 50))
      }
      for (const pid of pids) {
        if (isRunning(pid)) {
          try {
            process.kill(pid, "SIGKILL")
          } catch {
            /* already exited */
          }
        }
      }
    }
  }
}

// A live bundle process driven over stdio like an MCP client would.
class BundleSession {
  readonly child: ChildProcess
  readonly exited: Promise<number | null>
  private buf = ""
  private pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcMessage) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private protocolErrors: string[] = []

  constructor(bundlePath: string, cwd: string, home: string) {
    this.child = spawn(process.execPath, [bundlePath, "start"], {
      cwd,
      env: isolatedEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.exited = new Promise<number | null>((done) => {
      this.child.once("exit", (code, signal) => {
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer)
          this.pending.delete(id)
          entry.reject(
            new Error(`bundle process exited (${code ?? signal}) before rpc`),
          )
        }
        done(code)
      })
    })
    // The bridge logs to stderr. Drain it so a verbose inherited/default log
    // level can never backpressure the long-lived child.
    this.child.stderr!.resume()
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString()
      let nl
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl)
        this.buf = this.buf.slice(nl + 1)
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line) as JsonRpcMessage
          if (msg.id !== undefined) {
            const entry = this.pending.get(msg.id)
            if (entry) {
              clearTimeout(entry.timer)
              this.pending.delete(msg.id)
              entry.resolve(msg)
            }
          }
        } catch {
          this.protocolErrors.push(line)
        }
      }
    })
  }

  rpc(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`rpc ${method} timed out`))
      }, 10_000)
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin!.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      )
    })
  }

  notify(method: string): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n")
  }

  assertClean(): void {
    if (this.protocolErrors.length > 0) {
      throw new Error(
        `bundle emitted non-JSON stdout: ${this.protocolErrors.join(" | ")}`,
      )
    }
  }
}

// Resolves "connected" on success, the error/timeout description otherwise.
const wsAttempt = (url: string, origin: string): Promise<string> =>
  new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { origin } })
    const timer = setTimeout(() => {
      ws.terminate()
      resolve("timeout")
    }, 5_000)
    ws.on("open", () => {
      clearTimeout(timer)
      ws.close()
      resolve("connected")
    })
    ws.on("error", (err) => {
      clearTimeout(timer)
      resolve(err.message)
    })
  })

// End-to-end: build the real standalone bundle with the real build script,
// then exercise it from an empty directory (no node_modules in scope) — CLI
// surface, MCP handshake over stdio, and the WebSocket pairing endpoint the
// Web Console connects to. This is the release gate for the bundle artifact:
// it fails if bundling regresses (e.g. a dep esbuild can't inline, a runtime
// file read that doesn't exist next to a single file).
//
// Skipped on win32 because `createIsolatedBin` in `beforeAll` and the symlink
// upgrade test call `symlinkSync` on files (which fails with EPERM without
// Developer Mode or elevated privileges on Windows), and the `connect`
// shutdown tests assert clean exit on POSIX signals (SIGINT/SIGTERM/SIGHUP).
describe.skipIf(process.platform === "win32")("standalone bundle e2e", () => {
  let dir = ""
  let outDir = ""
  let bundlePath = ""
  const trackedChildren: TrackedChild[] = []
  const trackedSockets: WebSocket[] = []

  const cleanupResources = async (): Promise<void> => {
    for (const ws of trackedSockets.splice(0)) {
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.terminate()
      }
    }
    for (const entry of trackedChildren.splice(0)) {
      await stopTrackedChild(entry)
    }
  }

  const openSession = (name: string): BundleSession => {
    const session = new BundleSession(
      bundlePath,
      outDir,
      join(dir, `home-session-${name}`),
    )
    trackedChildren.push({ child: session.child, exited: session.exited })
    return session
  }

  const openInitializedSession = async (
    name: string,
  ): Promise<BundleSession> => {
    const session = openSession(name)
    const init = await session.rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    })
    expect(init.result?.serverInfo?.version).toBe(MCP_BRIDGE_VERSION)
    session.notify("notifications/initialized")
    return session
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "bridge-e2e-"))
    isolatedBin = createIsolatedBin(dir)
    outDir = join(dir, "artifact")
    const unrelatedCwd = join(dir, "unrelated-cwd")
    mkdirSync(unrelatedCwd)
    // If the standalone help guard regresses, it will accidentally print this
    // neighbouring file instead of the bridge's built-in usage text.
    writeFileSync(join(dir, "README.md"), "UNRELATED SENTINEL README")
    await execFileP(process.execPath, [BUNDLE_SCRIPT, `--out=${outDir}`], {
      cwd: unrelatedCwd,
    })
    bundlePath = join(outDir, bundleFileName(MCP_BRIDGE_VERSION))
  }, 60_000)

  afterEach(async () => {
    await cleanupResources()
  })

  afterAll(async () => {
    try {
      await cleanupResources()
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it("--version prints the package version", async () => {
    const { stdout, stderr } = await execFileP(process.execPath, [
      bundlePath,
      "--version",
    ])
    expect(stdout.trim()).toBe(MCP_BRIDGE_VERSION)
    expect(stderr).toBe("")
  })

  it("tree-shakes relative consts requires out of the standalone bundle", () => {
    const source = readFileSync(bundlePath, "utf8")
    const nonBannerLines = source
      .split("\n")
      .filter(
        (line) =>
          !line.includes('import{createRequire as __cr}from"node:module"'),
      )
      .join("\n")

    expect(source).not.toContain("agent-installs.json")
    expect(source).not.toContain("shared-definitions.json")
    expect(source).not.toMatch(/consts\/[\w.-]+\.json/)
    expect(source).not.toMatch(/\bloadNpmAgentInstalls\s*=/)
    expect(source).not.toMatch(/\bloadNpmSharedDefinitions\s*=/)
    expect(nonBannerLines).not.toContain("createRequire")
  })

  it("--help renders standalone (node, not npx) usage", async () => {
    const { stdout } = await execFileP(process.execPath, [bundlePath, "--help"])
    expect(stdout).toContain(`node ${commandArg(bundlePath)} setup`)
    expect(stdout).toContain(
      `node ${commandArg(bundlePath)} connect [console-url] [options]`,
    )
    expect(stdout).toContain("--workspace <dir>")
    // The bundle's own path is a temporary folder named after the test.
    const usage = stdout.replaceAll(commandArg(bundlePath), "<bundle>")
    expect(usage).not.toMatch(/\bstart\b|bridge/)
    expect(stdout).not.toContain("UNRELATED SENTINEL README")
    expect(stdout).not.toContain("npx @questdb/mcp-server-questdb setup")
  })

  // Runs the bundle in a working folder that is gone before it starts.
  const runInDeletedFolder = (
    args: string[],
    env: NodeJS.ProcessEnv,
    input = "",
  ) =>
    spawnSync(
      "/bin/sh",
      [
        "-c",
        'cd "$1" && /bin/rmdir "$1" && shift && exec "$@"',
        "sh",
        mkdtempSync(join(dir, "deleted-")),
        process.execPath,
        bundlePath,
        ...args,
      ],
      { env, input, encoding: "utf8", timeout: 15_000 },
    )

  it.each([
    [["--version"], MCP_BRIDGE_VERSION],
    [["--help"], "connect [console-url] [options]"],
    [["connect", "--help"], "connect [console-url] [options]"],
    [["start"], `"version":"${MCP_BRIDGE_VERSION}"`],
  ])("runs %j in a folder that was deleted", (args, expected) => {
    // Given
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "e2e", version: "0" },
      },
    }

    // When
    const { status, stdout, stderr } = runInDeletedFolder(
      args,
      isolatedEnv(join(dir, "home-deleted-folder")),
      `${JSON.stringify(initialize)}\n`,
    )

    // Then
    expect(stderr).not.toContain("uv_cwd")
    expect(stdout).toContain(expected)
    expect(status).toBe(0)
  })

  it.each([
    ["absolute folders", ""],
    ["a relative folder too", `tools${delimiter}`],
  ])(
    "upgrades Codex in a folder that was deleted, with %s on the PATH",
    (_case, relativeFolder) => {
      // Given a Codex that has the server at an older version
      const home = mkdtempSync(join(dir, "home-codex-"))
      const bin = join(home, "bin")
      mkdirSync(bin)
      const entry = {
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@questdb/mcp-server-questdb@0.3.0"],
        },
      }
      writeFileSync(join(home, "entry.json"), JSON.stringify(entry))
      writeFileSync(
        join(bin, "codex"),
        `#!/bin/sh\n[ "$2" = get ] && exec /bin/cat "${home}/entry.json"\nexit 0\n`,
        { mode: 0o755 },
      )
      const env = isolatedEnv(home)

      // When
      const { stdout } = runInDeletedFolder(["upgrade"], {
        ...env,
        PATH: `${relativeFolder}${bin}${delimiter}${env.PATH}`,
      })

      // Then
      expect(stdout).toContain(`Codex: 0.3.0 → ${MCP_BRIDGE_VERSION}`)
    },
  )

  it("unknown commands render a standalone help hint", async () => {
    const err = (await execFileP(process.execPath, [
      bundlePath,
      "badcmd",
    ]).catch((e: unknown) => e)) as { code: number; stderr: string }
    expect(err.code).toBe(2)
    expect(err.stderr).toContain(`node ${commandArg(bundlePath)} --help`)
    expect(err.stderr).not.toContain("npx")
  })

  it("bundle script rejects --out without a directory", async () => {
    const err = (await execFileP(process.execPath, [BUNDLE_SCRIPT, "--out"], {
      cwd: dir,
    }).catch((e: unknown) => e)) as { code: number; stderr: string }
    expect(err.code).toBe(2)
    expect(err.stderr).toContain("--out requires a directory")
  })

  it("bundle script rejects unknown arguments", async () => {
    const err = (await execFileP(process.execPath, [
      BUNDLE_SCRIPT,
      "--unknown",
    ]).catch((e: unknown) => e)) as { code: number; stderr: string }
    expect(err.code).toBe(2)
    expect(err.stderr).toContain("unknown argument: --unknown")
  })

  it("does not leave an orphan bundle when the output pair cannot be promoted", async () => {
    const blockedOut = join(dir, "blocked-output")
    mkdirSync(join(blockedOut, "THIRD_PARTY_NOTICES.txt"), {
      recursive: true,
    })
    const err = (await execFileP(process.execPath, [
      BUNDLE_SCRIPT,
      "--out",
      blockedOut,
    ]).catch((e: unknown) => e)) as { code: number; stderr: string }
    expect(err.code).not.toBe(0)
    expect(err.stderr).toContain("refusing to replace non-file output")
    expect(
      existsSync(join(blockedOut, bundleFileName(MCP_BRIDGE_VERSION))),
    ).toBe(false)
  })

  it("completes the MCP initialize handshake", async () => {
    const session = openSession("init")
    const init = await session.rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    })
    expect(init.result?.serverInfo?.version).toBe(MCP_BRIDGE_VERSION)
    session.notify("notifications/initialized")
    session.assertClean()
  })

  it("lists every bundled tool", async () => {
    const session = await openInitializedSession("tools")
    const listed = await session.rpc(2, "tools/list", {})
    const names = new Set(listed.result?.tools?.map((t) => t.name))
    for (const name of BUNDLED_TOOL_NAMES) expect(names).toContain(name)
    expect(names).toContain("get_pairing_credentials")
    session.assertClean()
  })

  it("upgrade rewrites an agent config to launch the bundle", async () => {
    const home = join(dir, "home-upgrade")
    mkdirSync(home, { recursive: true })
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-server-questdb@0.3.0"],
            env: { CONSOLE_ORIGIN: "http://127.0.0.1:9000" },
          },
        },
      }),
    )

    const { stdout } = await execFileP(
      process.execPath,
      [bundlePath, "upgrade"],
      { cwd: dir, env: isolatedEnv(home) },
    )
    expect(stdout).toContain(`0.3.0 → ${MCP_BRIDGE_VERSION}`)
    const written = JSON.parse(
      readFileSync(join(home, ".claude.json"), "utf8"),
    ) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(written.mcpServers.questdb).toEqual({
      command: "node",
      args: [resolve(bundlePath)],
      env: { CONSOLE_ORIGIN: "http://127.0.0.1:9000" },
    })
  })

  it("preserves a stable symlink path when upgrading agent config", async () => {
    const home = join(dir, "home-symlink-upgrade")
    const binDir = join(dir, "bin")
    const symlinkPath = join(binDir, "questdb-bridge.mjs")
    mkdirSync(home, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    symlinkSync(bundlePath, symlinkPath)
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          questdb: {
            command: "npx",
            args: ["-y", "@questdb/mcp-server-questdb@0.3.0"],
          },
        },
      }),
    )

    await execFileP(process.execPath, [symlinkPath, "upgrade"], {
      cwd: dir,
      env: isolatedEnv(home),
    })
    const written = JSON.parse(
      readFileSync(join(home, ".claude.json"), "utf8"),
    ) as { mcpServers: Record<string, Record<string, unknown>> }
    expect(written.mcpServers.questdb).toEqual({
      command: "node",
      args: [resolve(symlinkPath)],
    })
  })

  it("setup without a TTY exits 1 with standalone (not npx) guidance", async () => {
    const home = join(dir, "home-setup")
    mkdirSync(home, { recursive: true })
    const err = (await execFileP(process.execPath, [bundlePath, "setup"], {
      cwd: dir,
      env: isolatedEnv(home),
    }).catch((e: unknown) => e)) as { code: number; stderr: string }
    expect(err.code).toBe(1)
    expect(err.stderr).toContain(`node ${commandArg(bundlePath)} setup`)
    expect(err.stderr).not.toContain("npx")
  })

  it("connect without --agent and without a terminal asks for --agent and starts nothing", async () => {
    // Given
    const home = join(dir, "connect-no-tty")
    mkdirSync(home)

    // When
    const err = (await execFileP(
      process.execPath,
      [bundlePath, "connect", "http://127.0.0.1:9000", "--no-open"],
      {
        cwd: home,
        env: {
          ...isolatedEnv(home),
          QUESTDB_MCP_SERVER_HOME: join(home, "mcp-server"),
        },
      },
    ).catch((e: unknown) => e)) as { code: number; stderr: string }

    // Then
    expect(err.code).toBe(2)
    expect(err.stderr.trim()).toBe(NO_TTY_AGENT_ERROR)
    expect(existsSync(join(home, "mcp-server"))).toBe(false)
  })

  it("pairing WebSocket enforces the token and accepts a bearer", async () => {
    const session = await openInitializedSession("pairing")
    const missing = await session.rpc(2, "tools/call", {
      name: "get_pairing_credentials",
      arguments: {},
    })
    const issue = JSON.parse(missing.result!.content![0].text) as Record<
      string,
      unknown
    >
    expect(Object.keys(issue).sort()).toEqual(["reason", "userMessage"])
    expect(issue.reason).toBe("console_origin_required")
    expect(issue.userMessage).toContain("URL")
    const origin = "https://console.example.test:9443"
    const creds = await session.rpc(3, "tools/call", {
      name: "get_pairing_credentials",
      arguments: { auto_open_browser: false, console_origin: origin },
    })
    const text = creds.result?.content?.[0]?.text
    expect(text).toBeDefined()
    const { wsUrl, token, deepLink } = JSON.parse(text!) as {
      wsUrl?: string
      token?: string
      deepLink?: string
    }
    expect(wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/)
    expect(token).toBeTruthy()
    // The console names the agent from its MCP clientInfo.
    expect(new URL(deepLink!).searchParams.get("mcp-client")).toBe("e2e")

    expect(
      await wsAttempt(
        `${wsUrl}/?token=${encodeURIComponent(token!)}`,
        "http://127.0.0.1:9000",
      ),
    ).toContain("403")
    expect(await wsAttempt(`${wsUrl}/?token=wrong`, origin)).toContain("401")
    expect(
      await wsAttempt(`${wsUrl}/?token=${encodeURIComponent(token!)}`, origin),
    ).toBe("connected")
    session.assertClean()
  })

  // `connect` with the scripted fake agent, until it prints its pairing link.
  const startConnect = async (
    name: string,
    consoleArgs: string[] = ["http://127.0.0.1:9000"],
    env: NodeJS.ProcessEnv = {},
  ) => {
    const home = join(dir, `connect-${name}`)
    mkdirSync(home)
    const pidFile = join(home, "agent-pids")
    const child = spawn(
      process.execPath,
      [
        bundlePath,
        "connect",
        ...consoleArgs,
        "--agent-command",
        `${process.execPath} ${FAKE_AGENT}`,
        "--no-open",
        "--workspace",
        join(home, "workspace"),
      ],
      {
        cwd: home,
        env: {
          ...isolatedEnv(home),
          QUESTDB_MCP_SERVER_HOME: join(home, "mcp-server"),
          FAKE_AGENT_PID_FILE: pidFile,
          ...env,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    const exited = new Promise<number | null>((done) =>
      child.once("exit", (code) => done(code)),
    )
    trackedChildren.push({ child, exited, pidFile })
    let stderr = ""
    const link = await new Promise<URL>((done, fail) => {
      const timer = setTimeout(
        () => fail(new Error(`connect printed no pairing link:\n${stderr}`)),
        15_000,
      )
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer)
        fail(
          new Error(
            `connect exited early (${code ?? signal}) before printing a pairing link:\n${stderr}`,
          ),
        )
      }
      child.once("exit", onExit)
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString()
        const found = /^\s+(http\S+mcp-token\S+)$/m.exec(stderr)
        if (found) {
          clearTimeout(timer)
          child.off("exit", onExit)
          done(new URL(found[1]))
        }
      })
    })
    const agentPid = await waitUntil(() => {
      const pid = Number(
        existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n")[0] : "",
      )
      return pid > 0 ? pid : null
    })
    return { child, exited, link, agentPid, printed: () => stderr }
  }

  it.each([
    ["no address", [], {}, "http://localhost:9000", true],
    [
      "an argument",
      ["http://127.0.0.1:9000"],
      {},
      "http://127.0.0.1:9000",
      false,
    ],
    [
      "CONSOLE_ORIGIN",
      [],
      { CONSOLE_ORIGIN: "http://localhost:9000" },
      "http://localhost:9000",
      false,
    ],
  ])(
    "connect with %s links to the console, and asks for the browser's address only without one",
    async (name, consoleArgs, env, origin, asks) => {
      // When
      const connection = await startConnect(
        `address-${name.replace(" ", "-")}`,
        consoleArgs,
        env,
      )
      const text = await waitUntil(() =>
        connection.printed().includes("Press Ctrl+C to stop.")
          ? connection.printed()
          : null,
      )
      connection.child.kill("SIGTERM")
      await connection.exited

      // Then
      expect(connection.link.origin).toBe(origin)
      expect(text.includes("your browser's address bar")).toBe(asks)
    },
    30_000,
  )

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`connect stops its agent and exits cleanly on ${signal}`, async () => {
      // Given a running connect with its agent started
      const connection = await startConnect(signal)

      // When
      connection.child.kill(signal)

      // Then
      expect(await connection.exited).toBe(0)
      await waitUntil(() => (isRunning(connection.agentPid) ? null : true))
    }, 30_000)
  }

  it("connect takes a message with images past the old 4 MB frame limit and answers it", async () => {
    // Given a console paired with connect
    const connection = await startConnect("large-prompt")
    const wsUrl = connection.link.searchParams.get("mcp-ws")!
    const token = connection.link.searchParams.get("mcp-token")!
    const ws = new WebSocket(`${wsUrl}/?token=${encodeURIComponent(token)}`, {
      headers: { origin: "http://127.0.0.1:9000" },
    })
    trackedSockets.push(ws)
    type Frame = { type: string; turnId?: string; result?: unknown }
    const frames: Frame[] = []
    ws.on("message", (data) => {
      frames.push(JSON.parse((data as Buffer).toString("utf8")) as Frame)
    })
    await new Promise<void>((done, fail) => {
      ws.once("open", () => done())
      ws.once("error", fail)
    })
    ws.send(
      JSON.stringify({
        v: MCP_BRIDGE_VERSION,
        type: "hello",
        token,
        userAgent: "e2e",
        expectedBridgeVersion: MCP_BRIDGE_VERSION,
        consoleOrigin: "http://127.0.0.1:9000",
        tools: [],
        permissions: { grantSchemaAccess: true, read: true, write: true },
      }),
    )
    await waitUntil(() => frames.find((f) => f.type === "hello_ack") ?? null)

    try {
      // When it sends a message of about 6 MB
      const image = {
        type: "image",
        mimeType: "image/png",
        data: "A".repeat(3_000_000),
      }
      ws.send(
        JSON.stringify({
          v: MCP_BRIDGE_VERSION,
          type: "agent_prompt",
          conversationId: "c1",
          turnId: "t1",
          prompt: [{ type: "text", text: "hello" }, image, image],
        }),
      )

      // Then the turn is answered
      const end = await waitUntil(
        () =>
          frames.find(
            (f) => f.type === "agent_turn_end" && f.turnId === "t1",
          ) ?? null,
      )
      expect(end.result).toMatchObject({ outcome: "completed" })
    } finally {
      ws.close()
      connection.child.kill("SIGTERM")
      await connection.exited
    }
  }, 30_000)
})

const FAKE_AGENT = fileURLToPath(
  new URL("./fixtures/fakeAgent.mjs", import.meta.url),
)

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Polls until `probe` returns a value, for at most 15 seconds.
const waitUntil = async <T>(probe: () => T | null): Promise<T> => {
  const deadline = Date.now() + 15_000
  for (;;) {
    const value = probe()
    if (value !== null) return value
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((done) => setTimeout(done, 50))
  }
}
