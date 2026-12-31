// The tools that return only after the queries they run. A chart or an
// auto-refresh runs its queries after its tool has returned.
const QUERY_RUNNING_TOOLS = new Set([
  "add_cell",
  "apply_global_variables",
  "apply_notebook_state",
  "run_cell",
  "run_query",
])

export const toolDeadlineMs = (toolName: string): number =>
  QUERY_RUNNING_TOOLS.has(toolName) ? 300_000 : 15_000
