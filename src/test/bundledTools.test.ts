import { describe, expect, it } from "vitest"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import {
  BUNDLED_FUNCTIONAL_TOOLS,
  BUNDLED_TOOL_NAMES,
} from "../bundledTools.js"
import { CONNECT_TOOL, WAIT_TOOL } from "../pairingTools.js"

describe("bundledTools", () => {
  it("publishes explicit hints on every advertised tool", () => {
    const tools = [CONNECT_TOOL, WAIT_TOOL, ...BUNDLED_FUNCTIONAL_TOOLS]
    expect(tools).toHaveLength(50)
    for (const tool of tools) {
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean")
      expect(typeof tool.annotations.destructiveHint).toBe("boolean")
      expect(typeof tool.annotations.openWorldHint).toBe("boolean")
    }
    for (const name of [
      "run_query",
      "run_cell",
      "delete_cell",
      "delete_tab",
      "apply_notebook_state",
      "set_cell_visual",
      "set_cell_custom_chart",
      "set_cell_formats",
      "set_cell_interactions",
      "set_notebook_chart_sync",
      "set_cell_time_range",
      "apply_global_variables",
    ]) {
      expect(
        tools.find((tool) => tool.name === name)?.annotations,
      ).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      })
    }
    for (const name of ["get_cell_image", "get_global_variables"]) {
      expect(
        tools.find((tool) => tool.name === name)?.annotations,
      ).toMatchObject({ readOnlyHint: true, destructiveHint: false })
    }
  })

  it("includes the schema tools", () => {
    for (const name of [
      "get_tables",
      "get_table_schema",
      "get_table_details",
    ]) {
      expect(BUNDLED_TOOL_NAMES.has(name)).toBe(true)
    }
  })

  it("includes the reference tools", () => {
    for (const name of [
      "validate_query",
      "get_questdb_toc",
      "get_questdb_documentation",
    ]) {
      expect(BUNDLED_TOOL_NAMES.has(name)).toBe(true)
    }
  })

  it("includes the meta tools (resolved bridge-side, not in tools.ts)", () => {
    for (const name of [
      "get_workspace_state",
      "get_recent_user_actions",
      "run_query",
    ]) {
      expect(BUNDLED_TOOL_NAMES.has(name)).toBe(true)
    }
  })

  it("includes apply_notebook_state (the bulk-write tool)", () => {
    expect(BUNDLED_TOOL_NAMES.has("apply_notebook_state")).toBe(true)
  })

  it("exposes tab management tools for every tab kind", () => {
    for (const name of [
      "archive_tab",
      "restore_tab",
      "activate_tab",
      "delete_tab",
      "rename_tab",
    ]) {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((t) => t.name === name)
      if (!tool) throw new Error(`${name} missing`)
      expect(tool.inputSchema).toMatchObject({
        required: name === "rename_tab" ? ["buffer_id", "label"] : ["buffer_id"],
      })
      expect(tool.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: name === "delete_tab",
      })
    }
    expect(BUNDLED_TOOL_NAMES.has("delete_notebook")).toBe(false)
  })

  it("exposes Edit and Preview as the notebook display modes", () => {
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (t) => t.name === "set_notebook_mode",
    )
    expect(tool?.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        buffer_id: { type: "number" },
        mode: { type: "string", enum: ["edit", "preview"] },
      },
      required: ["buffer_id", "mode"],
    })
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    })
  })

  it("apply_notebook_state mirrors the UI's required-field shape", () => {
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (t) => t.name === "apply_notebook_state",
    )
    if (!tool) throw new Error("apply_notebook_state missing")
    const props = tool.inputSchema.properties as Record<string, unknown>
    const cells = props.cells as { items: { required: string[] } }
    expect(cells.items.required).toEqual([
      "id",
      "name",
      "value",
      "preserve_value",
      "type",
      "mode",
      "auto_refresh",
      "editor_height",
      "result_height",
      "view",
      "chart_config",
      "grid",
      "highlight_config",
      "formats",
      "interactions",
    ])
    expect(tool.inputSchema.required).toEqual([
      "buffer_id",
      "layout_mode",
      "auto_refresh_default",
      "maximized_cell_id",
      "notebook_mode",
      "variables",
      "cells",
      "chart_sync",
    ])
    expect(props.notebook_mode).toMatchObject({
      type: ["string", "null"],
      enum: ["edit", "preview", null],
    })
  })

  it("does not reference the hallucinated `get_pairing_status` tool", () => {
    for (const tool of BUNDLED_FUNCTIONAL_TOOLS) {
      expect(tool.description).not.toMatch(/get_pairing_status/)
    }
  })

  it("preserves an inferred highlight identity through both authoring schemas", () => {
    // Given the single-cell and bulk schemas that receive saved grid settings
    type Shape = {
      properties: Record<string, Shape>
      items: Shape
    }
    const propertiesOf = (name: string) => {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((tool) => tool.name === name)
      if (!tool) throw new Error(`${name} missing`)
      return (tool.inputSchema as unknown as Shape).properties
    }
    const setCell = propertiesOf("set_cell_highlight_config").highlight_config
    const bulk = propertiesOf("apply_notebook_state").cells.items.properties
      .highlight_config

    // When the parser sees either an inferred or configured identity
    const validate = new AjvJsonSchemaValidator().getValidator(setCell)
    const check = (identity_columns: string[] | string | null) =>
      validate({ identity_columns, rules: [] }).valid

    // Then null and named column lists round-trip through matching schemas
    expect(setCell.properties.identity_columns).toEqual(
      bulk.properties.identity_columns,
    )
    expect(check(null)).toBe(true)
    expect(check(["symbol"])).toBe(true)
    expect(check("symbol")).toBe(false)
  })

  it("set_cell_chart_config required matches the UI's full field list", () => {
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (t) => t.name === "set_cell_chart_config",
    )
    if (!tool) throw new Error("set_cell_chart_config missing")
    // New axis fields are optional so older clients can still patch charts.
    expect(tool.inputSchema.required).toEqual([
      "buffer_id",
      "cell_id",
      "x_column",
      "queries",
      "right_axis",
      "horizontal",
      "scatter_color_scales",
      "references",
      "single_query",
    ])
    const props = tool.inputSchema.properties as Record<string, unknown>
    expect(props).toHaveProperty("left_axis")
    expect(props.fit_x_axis_to_data).toMatchObject({
      type: ["boolean", "null"],
    })
    const queries = props.queries as {
      items: { anyOf: { required: string[] }[] }
    }
    expect(queries.items.anyOf[0].required).toEqual([
      "type",
      "y_columns",
      "ohlc",
      "partition_by_column",
      "axis",
      "enabled",
      "name",
      "heatmap",
      "color_scale",
      "series_colors",
      "category_colors",
      "role_colors",
      "band",
      "range",
      "box",
      "percent_stack",
      "pie_shape",
      "scatter",
    ])
  })

  it("ships the dashboard tools", () => {
    const names = BUNDLED_FUNCTIONAL_TOOLS.map((t) => t.name)
    for (const name of [
      "get_cell_image",
      "set_cell_visual",
      "set_cell_custom_chart",
      "set_cell_formats",
      "set_cell_interactions",
      "set_notebook_chart_sync",
    ]) {
      expect(names).toContain(name)
    }
    for (const name of [
      "define_chart_type",
      "get_chart_type",
      "delete_chart_type",
    ]) {
      expect(names).not.toContain(name)
    }
  })

  it("meta-tool descriptions carry the BRIDGE_NOT_PAIRED recovery prefix", () => {
    for (const name of ["get_workspace_state", "get_recent_user_actions"]) {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((t) => t.name === name)
      if (!tool) throw new Error(`${name} missing`)
      expect(tool.description).toMatch(/BRIDGE_NOT_PAIRED/)
      expect(tool.description).toMatch(/get_pairing_credentials/)
    }
  })

  it("does NOT include the pairing tools (those are mcpServer's job)", () => {
    expect(BUNDLED_TOOL_NAMES.has("get_pairing_credentials")).toBe(false)
    expect(BUNDLED_TOOL_NAMES.has("wait_for_pairing")).toBe(false)
  })

  it("every tool has the MCP wire shape (name + description + inputSchema)", () => {
    for (const tool of BUNDLED_FUNCTIONAL_TOOLS) {
      expect(typeof tool.name).toBe("string")
      expect(typeof tool.description).toBe("string")
      expect(typeof tool.inputSchema).toBe("object")
      expect(tool.inputSchema).not.toBeNull()
    }
  })

  it("tool names are unique", () => {
    const names = BUNDLED_FUNCTIONAL_TOOLS.map((t) => t.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("set_cell_chart_config accepts null for every nullable option", () => {
    // Given the tool's schema, as the bridge validates calls
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (t) => t.name === "set_cell_chart_config",
    )
    if (!tool) throw new Error("set_cell_chart_config missing")
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
    const query = {
      type: "line",
      y_columns: ["v"],
      ohlc: null,
      volume: null,
      partition_by_column: null,
      axis: null,
      enabled: null,
      name: null,
      heatmap: null,
      color_scale: null,
      series_colors: null,
      category_colors: null,
      role_colors: null,
      band: null,
      range: null,
      box: null,
      percent_stack: null,
      pie_shape: null,
      scatter: null,
    }

    // When an agent leaves every option alone
    const payload = {
      buffer_id: 1,
      cell_id: "c",
      x_column: null,
      queries: [query],
      left_axis: null,
      right_axis: null,
      single_query: null,
      horizontal: null,
      scatter_color_scales: null,
      references: [
        {
          type: "band",
          kind: "time",
          axis: "x",
          source: 1,
          from: "start",
          to: "end",
          value: null,
          label: null,
          labelColumn: "deployment",
          color: "olive",
        },
      ],
    }

    // Then ordinary queries and an existing Events mapping both validate.
    expect(validate(payload).valid).toBe(true)
    const events = { time: "ts", end: null, label: "note", tone: null }
    const saved = { ...query, type: "events", events }
    expect(validate({ ...payload, queries: [saved] }).valid).toBe(true)
    expect(
      validate({
        ...payload,
        queries: [{ ...saved, events: { ...events, time: 42 } }],
      }).valid,
    ).toBe(false)
  })

  it("validates named metric and role hues on replacement queries", () => {
    // Given the set_cell_chart_config schema used by the MCP bridge
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (tool) => tool.name === "set_cell_chart_config",
    )
    if (!tool) throw new Error("set_cell_chart_config missing")
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
    const patch = {
      buffer_id: 1,
      cell_id: "chart",
      x_column: null,
      left_axis: null,
      right_axis: null,
      single_query: null,
      horizontal: null,
      scatter_color_scales: null,
      references: null,
    }
    const query = {
      type: "band",
      y_columns: ["price"],
      ohlc: null,
      volume: null,
      partition_by_column: null,
      axis: null,
      enabled: null,
      name: null,
      heatmap: null,
      color_scale: null,
      category_colors: null,
      band: { lower: "bid", upper: "ask" },
      range: null,
      box: null,
      percent_stack: null,
      pie_shape: null,
      scatter: null,
    }

    // When setting named hues or passing a raw color
    const named = validate({
      ...patch,
      queries: [
        {
          ...query,
          series_colors: [{ column: "price", color: "purple" }],
          role_colors: { band: "amber", range: null, box: null },
        },
      ],
    })
    const invalid = validate({
      ...patch,
      queries: [
        {
          ...query,
          series_colors: [],
          role_colors: { band: "#abcdef", range: null, box: null },
        },
      ],
    })

    // Then only the named hues are accepted
    expect(named.valid).toBe(true)
    expect(invalid.valid).toBe(false)
  })

  it("validates category hues and bindings on patch and bulk tools", () => {
    // Given the JSON schemas bundled for the patch and bulk tool surfaces
    const schemaOf = (name: string) => {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((tool) => tool.name === name)
      if (!tool) throw new Error(name + " missing")
      return tool.inputSchema
    }
    const validator = new AjvJsonSchemaValidator()
    const chart = schemaOf("set_cell_chart_config")
    const visuals = schemaOf("set_cell_visual")
    const bulk = schemaOf("apply_notebook_state")
    type Shape = {
      properties: Record<string, Shape>
      required: string[]
      items: Shape
      anyOf: Shape[]
    }
    const chartQuery = (chart as unknown as Shape).properties.queries.items
      .anyOf[0]
    const visualShape = (visuals as unknown as Shape).properties.visual
    const bulkChart = (bulk as unknown as Shape).properties.cells.items
      .properties.chart_config
    const blankRecord = ({ required }: Shape) =>
      Object.fromEntries(required.map((key) => [key, null]))
    const query = {
      ...blankRecord(chartQuery),
      type: "pie",
      y_columns: ["volume"],
      category_colors: [
        { column: "asset", metric: null, value: "", color: "orange" },
      ],
    }
    const visual = {
      ...blankRecord(visualShape),
      type: "volumeProfile",
      category_colors: [
        { source: 0, column: "asset", to: null, value: null, color: "purple" },
        { source: 0, column: "asset", to: null, value: "", color: "orange" },
      ],
      bar_colors: [{ source: 1, color: "pink" }],
    }

    // When setting or clearing a typed pin, or passing a raw color
    const setChart = validator.getValidator(chart)
    const setVisual = validator.getValidator(visuals)
    const chartPatch = {
      ...blankRecord(chart as unknown as Shape),
      buffer_id: 1,
      cell_id: "chart",
    }
    expect(setChart({ ...chartPatch, queries: [query] }).valid).toBe(true)
    expect(
      setChart({ ...chartPatch, queries: [{ ...query, category_colors: [] }] })
        .valid,
    ).toBe(true)
    expect(setVisual({ buffer_id: 1, cell_id: "chart", visual }).valid).toBe(
      true,
    )
    expect(
      setVisual({
        buffer_id: 1,
        cell_id: "chart",
        visual: { ...visual, bar_colors: [{ source: 0, color: "#abcdef" }] },
      }).valid,
    ).toBe(false)

    // Then the bulk surface carries the exact same field definitions
    expect(
      bulkChart.properties.queries.items.anyOf[0].properties.category_colors,
    ).toEqual(chartQuery.properties.category_colors)
    expect(bulkChart.properties.visual.properties.category_colors).toEqual(
      visualShape.properties.category_colors,
    )
    expect(bulkChart.properties.visual.properties.bar_colors).toEqual(
      visualShape.properties.bar_colors,
    )
  })

  it("validates a named World map point hue", () => {
    // Given the schema for the visual replacement tool
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (tool) => tool.name === "set_cell_visual",
    )
    if (!tool) throw new Error("set_cell_visual missing")
    const properties = tool.inputSchema.properties as Record<
      string,
      { required: string[] }
    >
    const schema = properties.visual
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
    const visual = {
      ...Object.fromEntries(schema.required.map((field) => [field, null])),
      type: "map",
      map_mode: "points",
    }

    // When setting or clearing the hue
    const check = (point_color: string | null) =>
      validate({
        buffer_id: 1,
        cell_id: "map",
        visual: { ...visual, point_color },
      })

    // Then the bridge accepts a hue or Default and rejects a raw color
    expect(check("olive").valid).toBe(true)
    expect(check(null).valid).toBe(true)
    expect(check("#abcdef").valid).toBe(false)
  })

  it("exposes the same Gauge and Bullet base hue in the visual and bulk tools", () => {
    // Given both bundled schemas for editing a visual
    const schemaOf = (name: string) => {
      const tool = BUNDLED_FUNCTIONAL_TOOLS.find((tool) => tool.name === name)
      if (!tool) throw new Error(`${name} missing`)
      return tool.inputSchema
    }
    type Shape = {
      properties: Record<string, Shape>
      required: string[]
      items: Shape
    }
    const setVisual = schemaOf("set_cell_visual")
    const visual = (setVisual as unknown as Shape).properties.visual
    const bulkVisual = (schemaOf("apply_notebook_state") as unknown as Shape)
      .properties.cells.items.properties.chart_config.properties.visual
    const defaults = Object.fromEntries(
      visual.required.map((field) => [field, null]),
    )
    const validate = new AjvJsonSchemaValidator().getValidator(setVisual)

    // When setting a fallback hue, clearing it, or passing an unknown hue
    const check = (type: string, base_color: string | null) =>
      validate({
        buffer_id: 1,
        cell_id: "reading",
        visual: { ...defaults, type, base_color },
      })

    // Then only named hues and Default are accepted and the field definitions agree
    expect(check("gauge", "purple").valid).toBe(true)
    expect(check("bullet", "teal").valid).toBe(true)
    expect(check("bullet", null).valid).toBe(true)
    expect(check("gauge", "future-hue").valid).toBe(false)
    expect(bulkVisual.properties.base_color).toEqual(
      visual.properties.base_color,
    )
    expect(bulkVisual.required).toContain("base_color")
  })

  it("validates named Scatter ramps and rejects unsupported palette IDs", () => {
    // Given a chart patch without changes to query mappings
    const tool = BUNDLED_FUNCTIONAL_TOOLS.find(
      (t) => t.name === "set_cell_chart_config",
    )
    if (!tool) throw new Error("set_cell_chart_config missing")
    const validate = new AjvJsonSchemaValidator().getValidator(tool.inputSchema)
    const patch = {
      buffer_id: 1,
      cell_id: "c",
      x_column: null,
      queries: null,
      left_axis: null,
      right_axis: null,
      single_query: null,
      horizontal: null,
      references: null,
    }

    // When supplying a named ramp, clearing the list, or supplying an unknown ID
    const named = validate({
      ...patch,
      scatter_color_scales: [{ column: "humidity", color: "purple" }],
    })
    const clear = validate({ ...patch, scatter_color_scales: [] })
    const invalid = validate({
      ...patch,
      scatter_color_scales: [{ column: "humidity", color: "#abcdef" }],
    })

    // Then the bridge accepts both write operations and rejects a raw color
    expect(named.valid).toBe(true)
    expect(clear.valid).toBe(true)
    expect(invalid.valid).toBe(false)
  })
})
