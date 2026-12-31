type Schema = Record<string, unknown>

const MAX_BRANCH_DEPTH = 16
const MAX_BRANCHES = 32
const MAX_ADAPT_DEPTH = 32
const OPEN_SCHEMA: Schema = {}

const record = (value: unknown): Schema | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Schema)
    : undefined

const resolvePointer = (root: Schema, ref: string): unknown => {
  if (ref === "#") return root
  if (!ref.startsWith("#/")) return undefined
  return ref
    .slice(2)
    .split("/")
    .reduce<unknown>((at, segment) => {
      if (typeof at !== "object" || at === null) return undefined
      const key = segment.replaceAll("~1", "/").replaceAll("~0", "~")
      return Object.hasOwn(at, key) ? (at as Schema)[key] : undefined
    }, root)
}

const matchesType = (
  schemaType: unknown,
  type: "object" | "array",
): boolean | undefined => {
  if (schemaType === undefined) return true
  if (typeof schemaType === "string") return schemaType === type
  if (Array.isArray(schemaType)) {
    if (schemaType.length > MAX_BRANCHES) return undefined
    return schemaType.includes(type)
  }
  return false
}

// What `schemas` allow for a value of `type`, one entry per anyOf branch. Only
// the bundled catalog has references: a Console expands its own before pairing.
// Returns undefined if expansion exceeds the branch or depth cap.
const collectBranches = (
  schemas: unknown[],
  type: "object" | "array",
  root?: Schema,
): Schema[] | undefined => {
  const result: Schema[] = []
  let visited = 0
  const visit = (schema: unknown, depth: number): boolean => {
    if (depth > MAX_BRANCH_DEPTH || ++visited > MAX_BRANCHES) return false
    const node = record(schema)
    if (!node) return true
    if (root && typeof node.$ref === "string") {
      return visit(resolvePointer(root, node.$ref), depth + 1)
    }
    if (Array.isArray(node.anyOf)) {
      for (const branch of node.anyOf) {
        if (!visit(branch, depth + 1)) return false
      }
      return true
    }
    const matched = matchesType(node.type, type)
    if (matched === undefined) return false
    if (matched && !result.includes(node)) result.push(node)
    return true
  }
  for (const schema of schemas) {
    if (!visit(schema, 0)) return undefined
  }
  return result
}

const isOpenBranch = (schema: Schema, type: "object" | "array"): boolean =>
  type === "array"
    ? schema.items === undefined
    : !record(schema.properties) && schema.additionalProperties !== false

// The schemas of a property. None: no branch allows it.
const property = (objects: Schema[], key: string): unknown[] => {
  const result: unknown[] = []
  for (const { properties, additionalProperties } of objects) {
    const named = record(properties)
    if (named && Object.hasOwn(named, key)) {
      result.push(named[key])
    } else if (additionalProperties !== false) {
      return [OPEN_SCHEMA]
    }
  }
  return result
}

const arrayItems = (arrays: Schema[]): unknown[] => {
  const result: unknown[] = []
  for (const { items } of arrays) {
    if (items === undefined) return [OPEN_SCHEMA]
    result.push(items)
  }
  return result
}

// The bridge advertises its bundled tools before pairing, and an older Console
// refuses a property that it does not know, even an explicit null. A null asks
// for what that Console does without the property, so leave it out, and report
// any other value in `unsupported`. A property that the bundled tools lack too
// is not a matter of age: it stays, for the Console's schema to judge.
export const argsForConsole = (
  args: Record<string, unknown>,
  consoleSchema: unknown,
  bundledSchema: Schema | undefined,
) => {
  const unsupported = new Set<string>()
  let exceeded = false
  const adapt = (
    value: unknown,
    inConsole: unknown[],
    inBundle: unknown[],
    path: string,
    depth: number,
  ): unknown => {
    if (exceeded || typeof value !== "object" || value === null) return value
    if (depth > MAX_ADAPT_DEPTH) {
      exceeded = true
      return value
    }
    const type = Array.isArray(value) ? "array" : "object"
    const theirs = collectBranches(inConsole, type)
    const ours = collectBranches(inBundle, type, bundledSchema)
    if (!theirs || !ours) {
      exceeded = true
      return value
    }
    if (
      theirs.length === 0 ||
      ours.length === 0 ||
      theirs.some((branch) => isOpenBranch(branch, type))
    ) {
      return value
    }
    if (Array.isArray(value)) {
      const theirItems = arrayItems(theirs)
      const ourItems = arrayItems(ours)
      const out: unknown[] = []
      for (const item of value) {
        out.push(adapt(item, theirItems, ourItems, `${path}[]`, depth + 1))
        if (exceeded) return value
      }
      return out
    }
    const entries: [string, unknown][] = []
    for (const [key, field] of Object.entries(value)) {
      const name = path ? `${path}.${key}` : key
      const known = property(theirs, key)
      const advertised = property(ours, key)
      if (known.length > 0 || advertised.length === 0) {
        entries.push([key, adapt(field, known, advertised, name, depth + 1)])
        if (exceeded) return value
      } else if (field !== null) {
        unsupported.add(name)
      }
    }
    return Object.fromEntries(entries)
  }
  const adapted = adapt(args, [consoleSchema], [bundledSchema], "", 0)
  if (exceeded) return { args, unsupported: [] as string[] }
  return { args: adapted as typeof args, unsupported: [...unsupported] }
}
