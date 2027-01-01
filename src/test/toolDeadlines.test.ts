import { describe, expect, it } from "vitest"
import { toolDeadlineMs } from "../toolDeadlines.js"

describe("toolDeadlineMs", () => {
  it.each([
    ["add_cell", 300_000],
    ["apply_global_variables", 300_000],
    ["run_cell", 300_000],
    ["run_query", 300_000],
    ["apply_notebook_state", 300_000],
    ["get_global_variables", 15_000],
    ["get_notebook_state", 15_000],
    ["set_cell_time_range", 15_000],
  ])(
    "gives %s %i ms: long only for tools that wait for the user's queries",
    (tool, deadline) => {
      expect(toolDeadlineMs(tool)).toBe(deadline)
    },
  )
})
