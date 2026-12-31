#!/usr/bin/env node
// Pins every ACP agent package with a full npm lockfile. The bridge installs an
// adapter from this manifest with `npm ci` on first use, so the user downloads
// exactly the audited dependency tree and nothing is resolved at runtime.
//
// Usage: node src/scripts/lock-agents.js
// Edit ADAPTERS to bump a version, then re-run and commit the result.
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// Only CLIs without built-in ACP need a bridge-managed adapter.
const ADAPTERS = {
  claude: { name: "@agentclientprotocol/claude-agent-acp", version: "0.113.0" },
  codex: { name: "@agentclientprotocol/codex-acp", version: "2.12.1" },
  // The ACP SDK needs its zod peer. Pi itself is supplied by the user.
  pi: { name: "@openma/pi-acp", version: "0.1.9", peers: { zod: "4.6.7" } },
}

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(here, "../consts/agent-installs.json")
const isWindows = process.platform === "win32"
const npm = isWindows ? "npm.cmd" : "npm"

// `npm audit` exits non-zero whenever it finds anything, so read its report
// from the failure as well.
const runAudit = (dir) => {
  try {
    return execFileSync(npm, ["audit", "--omit=optional", "--json"], {
      cwd: dir,
      shell: isWindows,
    }).toString()
  } catch (err) {
    return err.stdout?.toString() ?? ""
  }
}

const lockAdapter = ({ name, version, peers }) => {
  const dir = mkdtempSync(join(tmpdir(), "questdb-agent-lock-"))
  try {
    const packageJson = {
      name: "questdb-agent-adapter",
      private: true,
      dependencies: { [name]: version, ...peers },
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson))
    execFileSync(
      npm,
      ["install", "--package-lock-only", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund"],
      { cwd: dir, stdio: "inherit", shell: isWindows },
    )
    const audit = JSON.parse(runAudit(dir) || "{}")
    const findings = audit.metadata?.vulnerabilities
    if (!findings) throw new Error(`npm audit did not return a report for ${name}@${version}`)
    console.log(`${name}@${version}: ${JSON.stringify(findings)}`)
    if ((findings.high ?? 0) + (findings.critical ?? 0) > 0) {
      throw new Error(`${name}@${version} has high/critical advisories: ${JSON.stringify(findings)}`)
    }
    const packageLock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"))
    return { package: name, version, packageJson, packageLock }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const installs = Object.fromEntries(
  Object.entries(ADAPTERS).map(([id, adapter]) => [id, lockAdapter(adapter)]),
)
writeFileSync(target, `${JSON.stringify(installs, null, 2)}\n`)
console.log(`lock-agents: wrote ${target}`)
