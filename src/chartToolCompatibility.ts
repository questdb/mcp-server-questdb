const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

// The bridge advertises tools before pairing. A Console that predates
// left_axis rejects even an explicit null, which makes an ordinary chart
// update fail. Remove that no-op only at the old Console's boundary.
const withoutUnsupportedLeftAxis = (
  chart: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
) => {
  if (
    !properties ||
    Object.hasOwn(properties, "left_axis") ||
    !Object.hasOwn(chart, "left_axis")
  )
    return chart
  if (chart.left_axis !== null) return undefined
  const { left_axis: _omitted, ...rest } = chart
  return rest
}

export const chartArgsForConsole = (
  tool: string,
  args: Record<string, unknown>,
  schema: unknown,
): Record<string, unknown> | undefined => {
  const properties = record(record(schema)?.properties)
  if (tool === "set_cell_chart_config")
    return withoutUnsupportedLeftAxis(args, properties)
  if (tool !== "apply_notebook_state" || !Array.isArray(args.cells)) return args

  const cell = record(record(properties?.cells)?.items)
  const chart = record(record(cell?.properties)?.chart_config)
  const fields = record(chart?.properties)
  if (!fields || Object.hasOwn(fields, "left_axis")) return args

  const cells = []
  for (const raw of args.cells) {
    const cell = record(raw)
    const config = record(cell?.chart_config)
    if (!config) {
      cells.push(raw)
      continue
    }
    const adapted = withoutUnsupportedLeftAxis(config, fields)
    if (!adapted) return undefined
    cells.push(adapted === config ? raw : { ...cell, chart_config: adapted })
  }
  return { ...args, cells }
}
