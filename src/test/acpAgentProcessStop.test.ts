import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  AcpAgentProcess,
  windowsTaskkillPath,
} from "../agent/acpAgentProcess.js"

describe.skipIf(process.platform === "win32")("AcpAgentProcess.stop", () => {
  const folders: string[] = []
  const startedPids: number[] = []
  afterEach(() => {
    for (const pid of startedPids.splice(0)) {
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        /* already exited */
      }
    }
    for (const folder of folders.splice(0)) {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  // An agent that runs `script` in Node.js. The script gets the path of a new
  // folder as `dir`, and `report(name)` writes its process ID there.
  const agentRunning = (script: string) => {
    const dir = mkdtempSync(join(tmpdir(), "acp-stop-"))
    folders.push(dir)
    const preamble = `
      const fs = require("node:fs")
      const dir = process.argv[1]
      const report = (name) => {
        fs.writeFileSync(dir + "/tmp-" + name, String(process.pid))
        fs.renameSync(dir + "/tmp-" + name, dir + "/" + name)
      }
      setInterval(() => {}, 10_000)
    `
    const agent = new AcpAgentProcess({
      launch: {
        id: "custom-stop",
        label: "Agent",
        command: process.execPath,
        args: ["-e", preamble + script, dir, preamble],
        env: {},
      },
      cwd: dir,
      handlers: {
        onSessionUpdate: vi.fn(),
        requestPermission: vi.fn(),
        elicit: vi.fn(),
        onElicitationComplete: vi.fn(),
        onExit: vi.fn(),
      },
      log: vi.fn(),
      stopGraceMs: 150,
    })
    const reportedPid = async (name: string): Promise<number> => {
      const file = join(dir, name)
      await vi.waitFor(() => expect(existsSync(file)).toBe(true))
      const pid = Number(readFileSync(file, "utf8"))
      startedPids.push(pid)
      return pid
    }
    return { agent, dir, reportedPid }
  }

  it("closes stdin, awaits a SIGTERM-trapping POSIX child, and escalates to SIGKILL before stop() resolves", async () => {
    // Given an agent that ignores SIGTERM and stays alive on stdin EOF
    const { agent, dir, reportedPid } = agentRunning(`
      const note = (event) => fs.appendFileSync(dir + "/events", event + "\\n")
      process.on("SIGTERM", () => note("sigterm"))
      process.stdin.on("end", () => note("stdin-end"))
      process.stdin.resume()
      report("agent")
    `)
    const starting = agent.connection().catch(() => undefined)
    const pid = await reportedPid("agent")

    // When stop() is called (including concurrently)
    await Promise.all([agent.stop(), agent.stop()])
    await starting

    // Then stdin EOF and SIGTERM were delivered, and SIGKILL killed the child before stop() resolved
    expect(() => process.kill(pid, 0)).toThrow()
    const events = readFileSync(join(dir, "events"), "utf8")
    expect(events).toContain("stdin-end")
    expect(events).toContain("sigterm")
  })

  it("escalates to SIGKILL for a SIGTERM-trapping descendant after the group leader exits", async () => {
    // Given a leader that exits on SIGTERM while a descendant in its process group ignores SIGTERM
    const { agent, reportedPid } = agentRunning(`
      const trapping = process.argv[2] +
        'process.on("SIGTERM", () => {}); report("descendant")'
      require("node:child_process").spawn(
        process.execPath, ["-e", trapping, dir], { stdio: "ignore" })
      report("leader")
    `)
    const starting = agent.connection().catch(() => undefined)
    const leader = await reportedPid("leader")
    const descendant = await reportedPid("descendant")

    // When stop() runs
    await agent.stop()
    await starting

    // Then both the leader and the SIGTERM-ignoring descendant have exited before stop() resolves
    expect(() => process.kill(leader, 0)).toThrow()
    expect(() => process.kill(descendant, 0)).toThrow()
  })
})

describe("windowsTaskkillPath", () => {
  it.each([
    [
      "SystemRoot is on D:",
      { SystemRoot: "D:\\Windows" },
      "D:\\Windows\\System32\\taskkill.exe",
    ],
    ["SystemRoot is missing", {}, "C:\\Windows\\System32\\taskkill.exe"],
    [
      "SystemRoot is a bare relative name",
      { SystemRoot: "Windows" },
      "C:\\Windows\\System32\\taskkill.exe",
    ],
  ])(
    "gives an absolute path to taskkill.exe when %s",
    (_label, env: NodeJS.ProcessEnv, expected) => {
      expect(windowsTaskkillPath(env)).toBe(expected)
    },
  )
})
