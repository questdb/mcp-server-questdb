import { createRequire } from "node:module"
import type {
  AnnotatedToolSchema,
  ToolAnnotations,
  ToolSchema,
} from "./types.js"

// The standalone build replaces this identifier with the parsed JSON object,
// letting esbuild inline it. The npm build keeps createRequire, avoiding
// ExperimentalWarning on supported Node 22.0–22.11.
declare const __BUNDLED_SHARED_DEFINITIONS__: unknown
// esbuild --define replaces this with "standalone" in the bundle. Its absence
// (the tsc/npm build) means "npm".
declare const __BRIDGE_DISTRIBUTION__: string | undefined

type SharedDefinition = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  category?: string
  mutatesNotebook?: boolean
  surfaces?: ("ai" | "mcp")[]
}

// A relative require from beside a downloaded single-file bundle is a
// supply-chain hazard (it would load whatever ./consts/shared-definitions.json
// happens to sit next to the bundle). Isolate it in its own binding, reached
// only on the npm channel, so esbuild tree-shakes the require out of the
// standalone bundle entirely instead of leaving it as dead-by-emit-order code.
// The `typeof` guard keeps the bare identifier from throwing ReferenceError
// under plain tsc/Node, where neither define is substituted.
const loadNpmSharedDefinitions = (): unknown =>
  createRequire(import.meta.url)("./consts/shared-definitions.json")

const sharedDefinitions = (
  typeof __BUNDLED_SHARED_DEFINITIONS__ !== "undefined"
    ? __BUNDLED_SHARED_DEFINITIONS__
    : typeof __BRIDGE_DISTRIBUTION__ !== "undefined" &&
        __BRIDGE_DISTRIBUTION__ === "standalone"
      ? (() => {
          throw new Error(
            "standalone bundle is missing its inlined tool definitions",
          )
        })()
      : loadNpmSharedDefinitions()
) as SharedDefinition[]

const isMcpSurfaced = (def: SharedDefinition): boolean =>
  !def.surfaces || def.surfaces.includes("mcp")

// Each tool targets the paired workspace, its configured QuestDB instance, or
// the fixed QuestDB documentation catalog. A tool sync that adds a new name
// must classify it before the bridge can advertise it.
const read = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
}
const write = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
}
const overwrite = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
}

const annotationsByName: Readonly<Partial<Record<string, ToolAnnotations>>> = {
  get_tables: read,
  get_table_schema: read,
  get_table_details: read,
  validate_query: read,
  suggest_query: write,
  get_questdb_toc: read,
  get_questdb_documentation: read,
  create_notebook: write,
  activate_notebook: write,
  duplicate_notebook: write,
  archive_tab: write,
  delete_tab: overwrite,
  restore_tab: write,
  activate_tab: write,
  rename_tab: write,
  list_cells: read,
  get_cell: read,
  get_cell_image: read,
  get_notebook_state: read,
  add_cell: write,
  update_cell: overwrite,
  delete_cell: overwrite,
  move_cell_up: overwrite,
  move_cell_down: overwrite,
  duplicate_cell: write,
  run_cell: overwrite,
  set_layout_mode: overwrite,
  set_cell_layout: overwrite,
  set_cell_dimensions: overwrite,
  set_cell_mode: overwrite,
  set_cell_chart_config: overwrite,
  set_cell_visual: overwrite,
  set_cell_custom_chart: overwrite,
  set_cell_highlight_config: overwrite,
  set_cell_formats: overwrite,
  set_cell_interactions: overwrite,
  set_cell_autorefresh: overwrite,
  set_notebook_autorefresh: overwrite,
  set_notebook_chart_sync: overwrite,
  set_cell_name: overwrite,
  set_cell_time_range: overwrite,
  apply_notebook_state: overwrite,
  get_global_variables: read,
  apply_global_variables: overwrite,
  set_cell_maximized: write,
  set_notebook_mode: write,
  run_query: overwrite,
  get_workspace_state: read,
  get_recent_user_actions: read,
}

const annotationsFor = (name: string) =>
  Object.hasOwn(annotationsByName, name) ? annotationsByName[name] : undefined

const bundledTool = ({
  name,
  description,
  inputSchema,
}: SharedDefinition): AnnotatedToolSchema => {
  const annotations = annotationsFor(name)
  if (!annotations) throw new Error(`Missing MCP tool annotations for ${name}`)
  return { name, description, inputSchema, annotations }
}

export const BUNDLED_FUNCTIONAL_TOOLS = sharedDefinitions
  .filter(isMcpSurfaced)
  .map(bundledTool)

export const CHAT_TOOL_RETRY =
  "Retry this tool once after a short wait; if it fails again, stop and tell " +
  "the user that the Web Console is disconnected."

const CHAT_NOTEBOOK_GUIDANCE =
  `On BRIDGE_NOT_PAIRED: ${CHAT_TOOL_RETRY} ` +
  "Call get_workspace_state at the start of every notebook turn; " +
  "the digest of edits since your last fetch is in get_recent_user_actions."

// The shared notebook tools put terminal recovery in a separate first
// paragraph. Keep the rest of the description from the advertising console.
const withChatRecovery = (tool: AnnotatedToolSchema): AnnotatedToolSchema => {
  const { description } = tool
  if (typeof description !== "string") return tool
  const [intro] = description.split("\n\n", 1)
  if (
    !intro.includes("BRIDGE_NOT_PAIRED") ||
    !intro.includes("get_pairing_credentials")
  ) {
    return tool
  }
  return {
    ...tool,
    description: CHAT_NOTEBOOK_GUIDANCE + description.slice(intro.length),
  }
}

// A warm chat session discovers tools before hello. Match the console's
// bridgeTools, not the terminal catalog, even for that first discovery.
export const BUNDLED_CHAT_TOOLS = sharedDefinitions
  .filter((def) => isMcpSurfaced(def) || def.surfaces?.includes("ai"))
  .map(bundledTool)
  .map(withChatRecovery)

// A newer console can advertise a tool this server has not classified.
export const consoleChatTool = (tool: ToolSchema): AnnotatedToolSchema =>
  withChatRecovery({
    ...tool,
    annotations: annotationsFor(tool.name) ?? overwrite,
  })

export const BUNDLED_TOOL_NAMES = new Set(
  BUNDLED_FUNCTIONAL_TOOLS.map((t) => t.name),
)
