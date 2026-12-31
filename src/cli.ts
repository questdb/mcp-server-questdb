// CLI argument and environment parsing, factored out of index.ts so the
// branching (exit codes, --version/--help, port validation) is unit-testable
// without importing index.ts — whose module load starts the whole bridge.
import { BRIDGE_PACKAGE } from "./bridgePackage.js"

export type CliOutcome =
  | { kind: "start" }
  | { kind: "setup" }
  | { kind: "upgrade" }
  | { kind: "connect"; args: string[] }
  | { kind: "exit"; code: number; stdout?: string; stderr?: string }

// Pure mapping from argv to an outcome. The caller performs the actual writes
// and process.exit so this stays side-effect-free (and testable). --version and
// --help must not allocate a port or open a log file, hence parsed up front.
export const parseCli = (
  argv: string[],
  version: string,
  helpText: () => string,
  helpCommand: string = `npx ${BRIDGE_PACKAGE} --help`,
): CliOutcome => {
  const command = argv[0]

  // Coding agents launch the MCP server with no command. `start` is left out
  // of the help, but configs written by hand from older docs still use it.
  if (command === undefined || command === "start") return { kind: "start" }

  if (command === "setup") return { kind: "setup" }

  if (command === "upgrade") return { kind: "upgrade" }

  if (command === "connect") return { kind: "connect", args: argv.slice(1) }

  if (command === "-v" || command === "--version") {
    return { kind: "exit", code: 0, stdout: `${version}\n` }
  }

  if (command === "-h" || command === "--help") {
    return { kind: "exit", code: 0, stdout: helpText() }
  }

  return {
    kind: "exit",
    code: 2,
    stderr:
      `${BRIDGE_PACKAGE}: unknown command '${command}'.\n` +
      `Run '${helpCommand}' for usage.\n`,
  }
}

export type PortChoice = { auto: true } | { pinned: number } | { error: string }

// Validate a port setting. Unset (or empty MCP_BRIDGE_PORT) → auto-allocate;
// a valid 1-65535 integer → pinned; anything else (including an empty --port)
// → an error the caller turns into a fatal exit(2).
// `source` names where the value came from, as the user wrote it.
export const parsePort = (
  raw: string | undefined,
  source: "MCP_BRIDGE_PORT" | "--port" = "MCP_BRIDGE_PORT",
): PortChoice => {
  if (raw === undefined) return { auto: true }
  if (raw === "" && source === "MCP_BRIDGE_PORT") return { auto: true }
  const setting =
    source === "--port"
      ? raw.trim() === ""
        ? "--port"
        : `--port ${raw}`
      : `MCP_BRIDGE_PORT=${raw}`
  if (!/^\d+$/.test(raw)) {
    return { error: `${setting} must be an integer` }
  }
  const n = Number(raw)
  if (n < 1 || n > 65535) {
    return { error: `${setting} is out of range` }
  }
  return { pinned: n }
}
