import { describe, expect, it } from "vitest"
import {
  redactToolResultTextForDebug,
  toolArgsLogContent,
  toolResultLogContent,
  withoutQueryRows,
} from "../toolResults.js"
import type { ToolContent } from "../types.js"

const PERMISSION_NOTICE =
  "[Permissions updated since last call: grantSchemaAccess=true, read=true, write=false.]"
const DIGEST_BLOCK =
  "<since_last_check>\n  active_buffer: PRIVATE_NOTEBOOK\n</since_last_check>"

describe("redactToolResultTextForDebug and toolResultLogContent", () => {
  it("redacts current_variable_values and current_global_variable_values in JSON while keeping variable_values intact", () => {
    // Given a get_notebook_state JSON response with hidden values and query-list diagnostics
    const variableValues = [
      { name: "sym", count: 42, fetched_at: 1_700_000_000, error: "timeout" },
    ]
    const raw = JSON.stringify({
      buffer_id: 7,
      variables: [{ name: "sym", value: null }],
      current_variable_values: { sym: "'SECRET_SYMBOL'" },
      current_global_variable_values: { tenant: "'SECRET_TENANT'" },
      variable_values: variableValues,
    })
    const content: ToolContent[] = [{ type: "text", text: raw }]

    // When formatted for DEBUG logging
    const logged = toolResultLogContent("get_notebook_state", content)

    // Then sensitive values are redacted, variable_values stays intact, and input is untouched
    expect(logged).not.toBeNull()
    expect(logged).not.toContain("SECRET_SYMBOL")
    expect(logged).not.toContain("SECRET_TENANT")
    const parsedItems = JSON.parse(logged as string) as {
      type: string
      text: string
    }[]
    const body = JSON.parse(parsedItems[0].text) as Record<string, unknown>
    expect(body).toEqual({
      buffer_id: 7,
      variables: [{ name: "sym", value: null }],
      current_variable_values: "[redacted]",
      current_global_variable_values: "[redacted]",
      variable_values: variableValues,
    })
    expect(content[0]).toEqual({ type: "text", text: raw })
  })

  it("redacts get_global_variables JSON with leading/trailing permission notices and <since_last_check>", () => {
    // Given a global variables payload wrapped with permission and workspace notices
    const variableValues = [
      { name: "env", count: 3, fetched_at: 1_700_000_123 },
    ]
    const body = JSON.stringify({
      revision: 4,
      variables: [{ name: "env", value: null }],
      current_variable_values: { env: "'SECRET_ENV'" },
      variable_values: variableValues,
    })
    const withLeadingAndDigest = `${PERMISSION_NOTICE}\n\n${body}\n\n${DIGEST_BLOCK}`
    const withTrailingPermission = `${body}\n\n${PERMISSION_NOTICE}`

    // When redacted via toolResultLogContent and directly via redactToolResultTextForDebug
    const logged = toolResultLogContent("get_global_variables", [
      { type: "text", text: withLeadingAndDigest },
    ])
    const directLeadingAndDigest = redactToolResultTextForDebug(
      "get_global_variables",
      withLeadingAndDigest,
    )
    const directTrailingPermission = redactToolResultTextForDebug(
      "get_global_variables",
      withTrailingPermission,
    )

    // Then sensitive values are redacted while notices and variable_values stay preserved
    expect(logged).not.toBeNull()
    expect(logged).not.toContain("SECRET_ENV")
    expect(logged).not.toContain("PRIVATE_NOTEBOOK")
    const loggedText = (
      JSON.parse(logged as string) as { type: string; text: string }[]
    )[0].text
    expect(loggedText.startsWith(`${PERMISSION_NOTICE}\n\n`)).toBe(true)
    expect(
      JSON.parse(loggedText.slice(`${PERMISSION_NOTICE}\n\n`.length)),
    ).toEqual({
      revision: 4,
      variables: [{ name: "env", value: null }],
      current_variable_values: "[redacted]",
      variable_values: variableValues,
    })

    expect(directLeadingAndDigest).not.toBeNull()
    expect(directLeadingAndDigest).not.toContain("SECRET_ENV")
    expect(directLeadingAndDigest).toContain(PERMISSION_NOTICE)
    expect(directLeadingAndDigest).toContain(DIGEST_BLOCK)
    expect(directLeadingAndDigest).toContain('"fetched_at":1700000123')

    expect(directTrailingPermission).not.toBeNull()
    expect(directTrailingPermission).not.toContain("SECRET_ENV")
    expect(directTrailingPermission?.endsWith(`\n\n${PERMISSION_NOTICE}`)).toBe(
      true,
    )
    expect(directTrailingPermission).toContain(
      '"current_variable_values":"[redacted]"',
    )
  })

  it("redacts plain-text <notebook_context> lines in get_workspace_state while preserving variable_values", () => {
    // Given a get_workspace_state response with a permission notice and <notebook_context>
    const workspaceText = [
      PERMISSION_NOTICE,
      "",
      "<workspace>",
      "  active_buffer_id: 2",
      "</workspace>",
      "",
      "<notebook_context>",
      "  buffer_id: 2",
      '  label: "Trades"',
      '  current_variable_values: {"sym":"\'SECRET_SYM\'"}',
      '  variable_values: [{"name":"sym","count":5,"fetched_at":1700000000,"error":"query failed"}]',
      '  current_global_variable_values: {"account":"\'SECRET_ACCT\'"}',
      "  cells:",
      '    - id: "c1"',
      "</notebook_context>",
    ].join("\n")
    const content: ToolContent[] = [{ type: "text", text: workspaceText }]

    // When formatted for DEBUG logging
    const logged = toolResultLogContent("get_workspace_state", content)

    // Then current_variable_values and current_global_variable_values lines are redacted
    expect(logged).not.toBeNull()
    expect(logged).not.toContain("SECRET_SYM")
    expect(logged).not.toContain("SECRET_ACCT")
    const loggedText = (
      JSON.parse(logged as string) as { type: string; text: string }[]
    )[0].text
    expect(loggedText).toContain("  current_variable_values: [redacted]")
    expect(loggedText).toContain("  current_global_variable_values: [redacted]")
    expect(loggedText).toContain(
      '  variable_values: [{"name":"sym","count":5,"fetched_at":1700000000,"error":"query failed"}]',
    )
    expect(loggedText).toContain(PERMISSION_NOTICE)
    // And the original payload is not mutated
    expect(content[0]).toEqual({ type: "text", text: workspaceText })
  })

  it("omits unparseable sensitive payloads instead of leaking them", () => {
    // Given truncated or malformed payloads that carry sensitive variable values
    const truncatedNotebook = `${PERMISSION_NOTICE}\n\n{"buffer_id":1,"current_variable_values":{"sym":"'LEAKED_VAL'`
    const truncatedGlobal =
      '{"revision":1,"current_global_variable_values":{"tenant":"\'LEAKED_TENANT\''
    const truncatedSensitiveJson = '{"buffer_id":1,"variables":[{"name":"x"'
    const embeddedJsonInWorkspace =
      '<notebook_context>\n  raw: {"current_variable_values":{"sym":"\'LEAKED\'"}\n</notebook_context>'

    // When formatted for DEBUG logging
    // Then each unparseable sensitive payload returns null (omitted)
    expect(
      toolResultLogContent("get_notebook_state", [
        { type: "text", text: truncatedNotebook },
      ]),
    ).toBeNull()
    expect(
      toolResultLogContent("get_global_variables", [
        { type: "text", text: truncatedGlobal },
      ]),
    ).toBeNull()
    expect(
      toolResultLogContent("get_notebook_state", [
        { type: "text", text: truncatedSensitiveJson },
      ]),
    ).toBeNull()
    expect(
      toolResultLogContent("get_workspace_state", [
        { type: "text", text: embeddedJsonInWorkspace },
      ]),
    ).toBeNull()

    // While ordinary plain-text errors without sensitive fields still log
    expect(
      toolResultLogContent("get_notebook_state", [
        { type: "text", text: "STATE_NOT_FETCHED" },
      ]),
    ).toBe('[{"type":"text","text":"STATE_NOT_FETCHED"}]')
  })

  it("keeps withoutQueryRows behavior unchanged", () => {
    // Given a run_query text item with rows
    const item: ToolContent = {
      type: "text",
      text: JSON.stringify({
        type: "dql",
        rows: [["PRIVATE"]],
        total_count: 1,
      }),
    }

    // When stripped with withoutQueryRows
    const stripped = withoutQueryRows(item)

    // Then rows is removed while metadata stays
    expect(stripped).toEqual({
      type: "text",
      text: JSON.stringify({ type: "dql", total_count: 1 }),
    })
  })
})

describe("toolArgsLogContent", () => {
  it.each(["apply_notebook_state", "apply_global_variables"])(
    "redacts non-null variable value and selected fields for %s without mutating args",
    (toolName) => {
      // Given tool arguments with sensitive variable values, selected options, and null keep-markers
      const args: Record<string, unknown> = {
        buffer_id: 1,
        expected_revision: 2,
        variables: [
          {
            name: "sym",
            kind: "text",
            value: "'SECRET_TEXT'",
            selected: null,
            authored: true,
          },
          {
            name: "region",
            kind: "list",
            value: null,
            selected: [{ value: "'US_SECRET'", label: "Secret Label" }],
            authored: true,
          },
          {
            name: "all_list",
            kind: "list",
            value: null,
            selected: "all",
            authored: null,
          },
          {
            name: "kept",
            kind: "text",
            value: null,
            selected: null,
            authored: null,
          },
        ],
      }
      const snapshot = structuredClone(args)

      // When serialized for DEBUG logging
      const logged = toolArgsLogContent(toolName, args)

      // Then non-null value/selected are redacted, null markers and structure stay, and args is unmutated
      expect(logged).not.toContain("SECRET_TEXT")
      expect(logged).not.toContain("US_SECRET")
      expect(logged).not.toContain("Secret Label")
      expect(JSON.parse(logged)).toEqual({
        buffer_id: 1,
        expected_revision: 2,
        variables: [
          {
            name: "sym",
            kind: "text",
            value: "[redacted]",
            selected: null,
            authored: true,
          },
          {
            name: "region",
            kind: "list",
            value: null,
            selected: "[redacted]",
            authored: true,
          },
          {
            name: "all_list",
            kind: "list",
            value: null,
            selected: "[redacted]",
            authored: null,
          },
          {
            name: "kept",
            kind: "text",
            value: null,
            selected: null,
            authored: null,
          },
        ],
      })
      expect(args).toEqual(snapshot)
    },
  )

  it("fails closed on malformed variables arguments and leaves null or unrelated tools unchanged", () => {
    // Given malformed variables shapes, null variables, and an unrelated tool
    const malformedArray = toolArgsLogContent("apply_global_variables", {
      expected_revision: 1,
      variables: ["SECRET_RAW"],
    })
    const malformedNonArray = toolArgsLogContent("apply_notebook_state", {
      buffer_id: 1,
      variables: { value: "SECRET_OBJ" },
    })
    const nullVariables = toolArgsLogContent("apply_global_variables", {
      expected_revision: 1,
      variables: null,
      time_range: null,
    })
    const otherTool = toolArgsLogContent("set_cell_time_range", {
      buffer_id: 1,
      cell_id: "c1",
      time_range: { from: "now-1h", to: "now" },
      time_shift: "-1d",
    })

    // Then malformed shapes are redacted and safe payloads pass through unchanged
    expect(malformedArray).not.toContain("SECRET_RAW")
    expect(JSON.parse(malformedArray)).toEqual({
      expected_revision: 1,
      variables: ["[redacted]"],
    })
    expect(malformedNonArray).not.toContain("SECRET_OBJ")
    expect(JSON.parse(malformedNonArray)).toEqual({
      buffer_id: 1,
      variables: "[redacted]",
    })
    expect(JSON.parse(nullVariables)).toEqual({
      expected_revision: 1,
      variables: null,
      time_range: null,
    })
    expect(JSON.parse(otherTool)).toEqual({
      buffer_id: 1,
      cell_id: "c1",
      time_range: { from: "now-1h", to: "now" },
      time_shift: "-1d",
    })
  })
})
