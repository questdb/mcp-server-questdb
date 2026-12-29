import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import {
  AcpAgentProcess,
  MAX_STDERR_LINE_CHARS,
  spawnEnvOf,
} from "../agent/acpAgentProcess.js"
import type { Log } from "../types.js"
import { isRunning, pidsIn } from "./agentChat/harness.js"

describe("AcpAgentProcess", () => {
  const launchScript = (script: (pidFile: string) => string) => {
    const folder = mkdtempSync(join(tmpdir(), "agent-launcher-"))
    const pidFile = join(folder, "pids")
    const onExit = vi.fn()
    const log = vi.fn<Log>()
    const agent = new AcpAgentProcess({
      launch: {
        id: "custom",
        label: "Launcher",
        command: "/bin/sh",
        args: ["-c", script(pidFile)],
        env: {},
      },
      cwd: folder,
      handlers: {
        onSessionUpdate: () => undefined,
        requestPermission: () =>
          Promise.resolve({ outcome: { outcome: "cancelled" } }),
        elicit: () => Promise.resolve({ action: "cancel" }),
        onElicitationComplete: () => undefined,
        onExit,
      },
      log,
    })
    onTestFinished(async () => {
      await agent.stop()
      for (const pid of pidsIn(pidFile).filter(isRunning))
        process.kill(pid, "SIGKILL")
      rmSync(folder, { recursive: true, force: true })
    })
    return { agent, pidFile, onExit, log }
  }

  it.skipIf(process.platform === "win32").each([
    [
      undefined,
      undefined,
      "127.0.0.1,localhost|127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "corp.example",
      undefined,
      "corp.example,127.0.0.1,localhost|corp.example,127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "localhost",
      "a, b",
      "localhost,127.0.0.1|a,b,127.0.0.1,localhost|proxy|proxy",
    ],
    [
      "corp.example 127.0.0.1",
      "corp.example,*",
      "corp.example,127.0.0.1,localhost|corp.example,*,127.0.0.1,localhost|proxy|proxy",
    ],
    // Codex needs the hosts next to `*`, others take `*` only on its own, so
    // they get no proxy to use
    ["*", undefined, "*,127.0.0.1,localhost|*||"],
    [
      "*",
      "corp.example",
      "*,127.0.0.1,localhost|corp.example,127.0.0.1,localhost|proxy|proxy",
    ],
  ])(
    "lets the agent reach this computer without a proxy when NO_PROXY is %s and no_proxy is %s",
    async (upper, lower, expected) => {
      vi.stubEnv("NO_PROXY", upper)
      vi.stubEnv("no_proxy", lower)
      vi.stubEnv("HTTP_PROXY", "proxy")
      vi.stubEnv("https_proxy", "proxy")
      onTestFinished(() => void vi.unstubAllEnvs())
      const { agent, pidFile } = launchScript(
        (path) =>
          `echo "$NO_PROXY|$no_proxy|$HTTP_PROXY|$https_proxy" > "${path}"`,
      )
      await expect(agent.connection()).rejects.toThrow()
      expect(readFileSync(pidFile, "utf8")).toBe(`${expected}\n`)
    },
  )

  it.each<
    [
      string,
      NodeJS.Platform,
      NodeJS.ProcessEnv,
      Record<string, string>,
      NodeJS.ProcessEnv,
    ]
  >([
    [
      "emits only NO_PROXY when unset on Windows",
      "win32",
      { HTTP_PROXY: "http://proxy" },
      {},
      { HTTP_PROXY: "http://proxy", NO_PROXY: "127.0.0.1,localhost" },
    ],
    [
      "replaces mixed-case No_Proxy on Windows without emitting no_proxy",
      "win32",
      {
        No_Proxy: "corp.example",
        HTTP_PROXY: "http://proxy",
        https_proxy: "https://proxy",
      },
      {},
      {
        HTTP_PROXY: "http://proxy",
        https_proxy: "https://proxy",
        NO_PROXY: "corp.example,127.0.0.1,localhost",
      },
    ],
    [
      "emits only NO_PROXY and strips proxies when Windows NO_PROXY is *",
      "win32",
      {
        NO_PROXY: "*",
        HTTP_PROXY: "http://proxy",
        https_proxy: "https://proxy",
        ALL_PROXY: "socks5://proxy",
      },
      {},
      { NO_PROXY: "*,127.0.0.1,localhost" },
    ],
    [
      "strips proxies when mixed-case Windows No_Proxy is *",
      "win32",
      {
        No_Proxy: " * ",
        Http_Proxy: "http://proxy",
        All_Proxy: "socks5://proxy",
        PATH: "C:\\Windows",
      },
      {},
      { PATH: "C:\\Windows", NO_PROXY: "*,127.0.0.1,localhost" },
    ],
    [
      "replaces case-variant keys overridden by launch env on Windows",
      "win32",
      { no_proxy: "corp.example", Pi_Coding_Agent_Dir: "~/pi" },
      { PI_CODING_AGENT_DIR: "C:\\Users\\me\\.pi\\agent" },
      {
        NO_PROXY: "corp.example,127.0.0.1,localhost",
        PI_CODING_AGENT_DIR: "C:\\Users\\me\\.pi\\agent",
      },
    ],
    [
      "keeps dual NO_PROXY and no_proxy on POSIX while stripping mixed-case No_Proxy",
      "linux",
      {
        NO_PROXY: "*",
        No_Proxy: "stale.example",
        HTTP_PROXY: "http://proxy",
        pi_coding_agent_dir: "~/pi",
      },
      { PI_CODING_AGENT_DIR: "/home/me/.pi/agent" },
      {
        NO_PROXY: "*,127.0.0.1,localhost",
        no_proxy: "*",
        pi_coding_agent_dir: "~/pi",
        PI_CODING_AGENT_DIR: "/home/me/.pi/agent",
      },
    ],
  ])("%s", (_case, platform, env, overrides, expected) => {
    // Given an inherited environment and launch overrides for the target platform
    // When preparing the environment block passed to spawn
    const result = spawnEnvOf(env, overrides, platform)

    // Then the exact expected keys and values are emitted without stale case variants
    expect(result).toStrictEqual(expected)
  })

  // The bridge can write to a launcher that ended before it learns of the exit.
  it.skipIf(process.platform === "win32").each([
    ["while the bridge starts it", 0],
    ["before the bridge first writes to it", 300],
  ])(
    "ends the processes a custom launcher started when the launcher exits with an error %s",
    async (_when, blockedMs) => {
      // Given a launcher that starts a helper, then fails
      const { agent, pidFile } = launchScript(
        (path) => `sleep 300 & echo $! > "${path}"; exit 1`,
      )

      // When it stops before answering
      const starting = agent.connection()
      // Blocks the bridge itself, so that it has neither written nor seen the
      // exit when the launcher ends.
      if (blockedMs > 0)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockedMs)

      // Then the start fails, and the helper ends with it
      await expect(starting).rejects.toThrow("The coding agent stopped.")
      const [helper] = pidsIn(pidFile)
      expect(helper).toBeGreaterThan(0)
      await vi.waitFor(() => {
        if (isRunning(helper)) throw new Error("still running")
      })
    },
  )

  it.skipIf(process.platform === "win32")(
    "says that the agent stopped when its output ends before it exits",
    async () => {
      const { agent } = launchScript(() => "exec 1>&-; cat > /dev/null")
      await expect(agent.connection()).rejects.toThrow(
        "The coding agent stopped.",
      )
    },
  )

  it.skipIf(process.platform === "win32").each([
    ["exits by itself", "sleep 0.2; echo why >&2; exit 3", false, 1],
    ["never exits", "sleep 300", false, 1],
    ["is stopped", "sleep 300", true, 0],
  ])(
    "reports an agent whose output ended once, and ends its processes, when it %s",
    async (_how, afterwards, isStopped, reports) => {
      // Given a started agent with a helper, whose output ends when told
      const { agent, pidFile, onExit, log } = launchScript(
        (path) =>
          `sleep 300 >/dev/null 2>&1 & echo $! > "${path}"; read -r line
          echo '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}'
          read -r line; exec 1>&-; ${afterwards}`,
      )
      const { agent: client, generation } = await agent.connection()

      // When it ends
      client.notify("session/cancel", { sessionId: "s" }).catch(() => undefined)
      if (isStopped) await agent.stop()
      else await vi.waitFor(() => expect(onExit).toHaveBeenCalled())

      // Then it exits with the helper, and the log has what it said and how
      // it ended
      const exits = () =>
        log.mock.calls
          .map(([, message]) => String(message))
          .filter((message) => message.includes("process exited"))
      await vi.waitFor(
        () => {
          expect(exits()).toHaveLength(1)
          expect(pidsIn(pidFile).some(isRunning)).toBe(false)
        },
        { timeout: 4_000 },
      )
      if (afterwards.endsWith("exit 3")) {
        expect(exits()[0]).toContain("code=3")
        expect(log).toHaveBeenCalledWith("DEBUG", "[agent] why")
      }
      expect(onExit.mock.calls).toEqual(Array(reports).fill([generation]))
    },
  )

  it("redacts bridge tokens split across child stderr chunks including newline-less and capped tails", async () => {
    // Given a child process writing live tokens split across separate stderr writes
    const mcpToken = "mcpStderrToken_123456"
    const browserToken = "browserStderrToken_789"
    const folder = mkdtempSync(join(tmpdir(), "agent-stderr-"))
    const log = vi.fn<Log>()
    const nodeScript = [
      "const delay = (ms) => new Promise((r) => setTimeout(r, ms));",
      `const mcp = ${JSON.stringify(mcpToken)};`,
      `const browser = ${JSON.stringify(browserToken)};`,
      `const cap = ${MAX_STDERR_LINE_CHARS};`,
      "(async () => {",
      '  process.stderr.write("Authorization: Bearer " + mcp.slice(0, 8));',
      "  await delay(30);",
      '  process.stderr.write(mcp.slice(8) + "\\n");',
      "  await delay(30);",
      '  process.stderr.write("x".repeat(cap - 5) + mcp.slice(0, 10));',
      "  await delay(30);",
      '  process.stderr.write(mcp.slice(10) + "tail\\n");',
      "  await delay(30);",
      '  process.stderr.write("eof=" + browser.slice(0, 9));',
      "  await delay(30);",
      "  process.stderr.write(browser.slice(9));",
      "  process.exit(1);",
      "})();",
    ].join("\n")
    const agent = new AcpAgentProcess({
      launch: {
        id: "custom",
        label: "Launcher",
        command: process.execPath,
        args: ["-e", nodeScript],
        env: {},
      },
      cwd: folder,
      handlers: {
        onSessionUpdate: () => undefined,
        requestPermission: () =>
          Promise.resolve({ outcome: { outcome: "cancelled" } }),
        elicit: () => Promise.resolve({ action: "cancel" }),
        onElicitationComplete: () => undefined,
        onExit: () => undefined,
      },
      log,
      secrets: [mcpToken, browserToken],
    })
    onTestFinished(async () => {
      await agent.stop()
      rmSync(folder, { recursive: true, force: true })
    })

    // When the process runs and exits
    await expect(agent.connection()).rejects.toThrow()
    const debugLines = () =>
      log.mock.calls
        .filter(([level]) => level === "DEBUG")
        .map(([, message]) => String(message))
        .filter((message) => message.startsWith("[agent] "))
    await vi.waitFor(
      () => {
        expect(debugLines()).toContain("[agent] eof=[redacted]")
      },
      { timeout: 4_000 },
    )

    // Then every split secret is redacted and neither token ever appears in logs
    const lines = debugLines()
    expect(lines).toContain("[agent] Authorization: Bearer [redacted]")
    expect(lines.join("\n")).toContain("[redacted]tail")
    expect(lines.join("\n")).not.toContain(mcpToken)
    expect(lines.join("\n")).not.toContain(browserToken)
  })
})
