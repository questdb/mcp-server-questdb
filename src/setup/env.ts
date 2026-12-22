import { parseConsoleUrl } from "../consoleOrigin.js"
import { parsePort } from "../cli.js"
import type { BridgeEnv } from "./agents.js"

export const DEFAULT_PORT_LABEL = "auto"

export type SetupAnswers = {
  consoleOrigin: string
  port: string
  // Enter keeps each agent's existing preference (enabled on a fresh install).
  skillCheck?: boolean
}

export const validateConsoleOrigin = (raw: string): true | string => {
  const value = raw.trim()
  if (value === "") return true
  try {
    parseConsoleUrl(value)
    return true
  } catch (err) {
    return err instanceof Error ? err.message : "Invalid Web Console URL"
  }
}

export const validatePort = (raw: string): true | string => {
  const value = raw.trim()
  if (value === "" || value.toLowerCase() === DEFAULT_PORT_LABEL) return true
  const choice = parsePort(value)
  if ("error" in choice) return choice.error
  return true
}

export const buildBridgeEnv = (answers: SetupAnswers): BridgeEnv => {
  const env: BridgeEnv = {}

  const origin = answers.consoleOrigin.trim()
  if (origin !== "") {
    const url = parseConsoleUrl(origin)
    env.CONSOLE_ORIGIN = url.pathname === "/" ? url.origin : url.href
  }

  const port = answers.port.trim()
  if (port !== "" && port.toLowerCase() !== DEFAULT_PORT_LABEL) {
    env.MCP_BRIDGE_PORT = String(Number(port))
  }

  if (answers.skillCheck !== undefined) {
    env.QUESTDB_SKILL_CHECK = answers.skillCheck ? "1" : "0"
  }

  return env
}
