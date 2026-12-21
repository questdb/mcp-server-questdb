#!/usr/bin/env node
import { findFreePort, generateToken } from "./sessionStore.js"
import { BridgeSession } from "./bridgeSession.js"
import { BRIDGE_PACKAGE } from "./bridgePackage.js"
import { commandArg, DISTRIBUTION_CHANNEL, selfPath } from "./distribution.js"
import { MCP_BRIDGE_VERSION } from "./protocolVersion.js"
import { startWsServer } from "./wsServer.js"
import { InvalidConsoleOriginError } from "./consoleOrigin.js"
import { startMcpServer } from "./mcpServer.js"
import {
  isSkillCheckDisabled,
  SKILL_CHECK_ENV,
  startSkillVersionCheck,
} from "./skillVersion.js"
import { type AttemptListenFn } from "./bindWithRetry.js"
import { createWsListener } from "./wsListener.js"
import { createShutdownController } from "./shutdown.js"
import { parseCli, parsePort } from "./cli.js"
import { Logger } from "./logger.js"
import { readFileSync, writeSync } from "node:fs"
import { fileURLToPath } from "node:url"

const PER_TOOL_TIMEOUT_MS: Record<string, number> = {
  run_cell: 300_000,
  run_query: 300_000,
  apply_notebook_state: 300_000,
  create_notebook: 15_000,
  add_cell: 15_000,
  update_cell: 15_000,
  delete_cell: 15_000,
  duplicate_cell: 15_000,
  move_cell_up: 15_000,
  move_cell_down: 15_000,
  set_layout_mode: 15_000,
  set_cell_layout: 15_000,
  set_cell_mode: 15_000,
  set_cell_chart_config: 15_000,
  set_cell_autorefresh: 15_000,
  set_cell_view_maximized: 15_000,
  set_cell_maximized: 15_000,
  list_cells: 15_000,
  get_cell: 15_000,
  get_notebook_state: 15_000,
  get_workspace_state: 15_000,
  get_recent_user_actions: 15_000,
}

// How the user invokes us, rendered per distribution channel: the npm install
// goes through npx; the standalone bundle is a file run with node.
const LAUNCH =
  DISTRIBUTION_CHANNEL === "standalone"
    ? `node ${commandArg(selfPath())}`
    : `npx ${BRIDGE_PACKAGE}`

const USAGE = `${BRIDGE_PACKAGE} — connect coding agents to a running QuestDB Web Console.

Usage:
  ${LAUNCH} [start]    Start the MCP server (default when no command is given)
  ${LAUNCH} setup      Configure the MCP server for your coding agents (interactive)
  ${LAUNCH} upgrade    Re-pin existing coding-agent configs to this version
  ${LAUNCH} --version  Print the version and exit
  ${LAUNCH} --help     Print this help and exit
`

// Synchronous, best-effort writes to a standard fd.
const writeFd = (fd: number, text: string): void => {
  try {
    writeSync(fd, text)
  } catch {
    /* nothing actionable if the output target rejects the write */
  }
}

const helpText = (): string => {
  // A standalone bundle is a lone file — whatever README.md happens to sit
  // near it is not ours to print.
  if (DISTRIBUTION_CHANNEL === "standalone") return USAGE
  try {
    const readmePath = fileURLToPath(new URL("../README.md", import.meta.url))
    return readFileSync(readmePath, "utf8")
  } catch {
    // README not readable (missing in the install, permissions, sandbox).
    return USAGE
  }
}

// Parse argv before any logger/server side effects so --version and --help
// stay pure (no log file, no port allocation) and exit immediately.
const cli = parseCli(
  process.argv.slice(2),
  MCP_BRIDGE_VERSION,
  helpText,
  `${LAUNCH} --help`,
)
if (cli.kind === "exit") {
  if (cli.stdout !== undefined) writeFd(process.stdout.fd, cli.stdout)
  if (cli.stderr !== undefined) writeFd(process.stderr.fd, cli.stderr)
  process.exit(cli.code)
}

if (cli.kind === "setup") {
  const { runSetup } = await import("./setup/runSetup.js")
  const code = await runSetup()
  process.exit(code)
}

if (cli.kind === "upgrade") {
  const { runUpgrade } = await import("./setup/runUpgrade.js")
  const code = await runUpgrade()
  process.exit(code)
}

const logger = new Logger()
const { log, fatal } = logger

const main = async () => {
  const portChoice = parsePort(process.env.MCP_BRIDGE_PORT)
  if ("error" in portChoice) {
    fatal(portChoice.error, 2)
  }
  const pinnedPort = "pinned" in portChoice ? portChoice.pinned : null

  const consoleOrigin = process.env.CONSOLE_ORIGIN
  const token = generateToken()

  let port = 0

  const session = new BridgeSession({
    token,
    getPort: () => port,
    consoleOrigin,
    getDeadlineMs: (toolName) => PER_TOOL_TIMEOUT_MS[toolName] ?? 15_000,
    log,
  })

  let stopWs: (() => Promise<void>) | null = null

  let fatalShutdown: (kind: string, err: Error) => void = (kind, err) => {
    log("ERROR", `fatal (${kind}) before shutdown wired:`, err)
    process.exit(3)
  }
  const attemptListen: AttemptListenFn = (p) =>
    startWsServer({
      port: p,
      token,
      session,
      log,
      onFatalError: (kind, err) => fatalShutdown(kind, err),
    })

  const { ensureListening, settle: settleWs } = createWsListener({
    pinnedPort,
    attemptListen,
    findFreePort,
    onListening: (stop, boundPort) => {
      stopWs = stop
      port = boundPort
    },
    log,
  })

  // Background lookup of the latest QuestDB agent skill version, so pairing
  // results can tell the agent to suggest an update. Never delays startup.
  const skillCheck = startSkillVersionCheck({
    log,
    disabled: isSkillCheckDisabled(process.env[SKILL_CHECK_ENV]),
  })

  const mcp = await startMcpServer({
    session,
    log,
    ensureListening,
    debugEnabled: logger.getLevelName() === "DEBUG",
    skillCheck,
  })

  log("INFO", `${BRIDGE_PACKAGE} v${MCP_BRIDGE_VERSION}`)
  log("INFO", `ws server: deferred until first pairing`)
  if (consoleOrigin) log("INFO", `console origin: ${new URL(consoleOrigin).origin}`)
  log("INFO", `log file: ${logger.getFilePath() ?? "(disabled — stderr only)"}`)
  log("INFO", `log level: ${logger.getLevelName()}`)

  const SHUTDOWN_STEP_BUDGET_MS = 2_000
  const SHUTDOWN_HARD_BUDGET_MS = 5_000
  const { shutdown, requestFatal } = createShutdownController({
    stopMcp: () => mcp.stop(),
    settleWs,
    getStopWs: () => stopWs,
    exit: (code: number) => process.exit(code),
    log,
    stepBudgetMs: SHUTDOWN_STEP_BUDGET_MS,
    hardBudgetMs: SHUTDOWN_HARD_BUDGET_MS,
  })
  fatalShutdown = (kind, err) => void requestFatal(kind, err)

  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
  process.stdin.on("end", () => void shutdown())
  process.stdin.on("close", () => void shutdown())
}

main().catch((err: unknown) => {
  if (err instanceof InvalidConsoleOriginError) fatal(`CONSOLE_ORIGIN: ${err.message}`, 2)
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err)
  fatal(`startup error: ${text}`, 1)
})
