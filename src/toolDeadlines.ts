const PER_TOOL_TIMEOUT_MS: Record<string, number> = {
  run_cell: 300_000,
  run_query: 300_000,
  apply_notebook_state: 300_000,
}

const DEFAULT_TOOL_TIMEOUT_MS = 15_000

export const toolDeadlineMs = (toolName: string): number =>
  Object.hasOwn(PER_TOOL_TIMEOUT_MS, toolName)
    ? PER_TOOL_TIMEOUT_MS[toolName]
    : DEFAULT_TOOL_TIMEOUT_MS
