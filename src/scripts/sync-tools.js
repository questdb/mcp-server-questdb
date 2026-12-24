#!/usr/bin/env node
// Pulls the files the bridge shares with the Web Console from the console repo:
//   src/consts/shared-definitions.json — the tool catalog
//   src/agentProtocol.ts               — the agent mode wire protocol
import { readFile, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))

const repo = process.env.UPSTREAM_REPO ?? "questdb/ui"
const ref = process.env.UPSTREAM_REF ?? "main"
const definitionsPath =
  process.env.UPSTREAM_PATH ?? "src/consts/shared-definitions.json"
const protocolPath = "src/utils/localAgent/protocol.ts"

const deriveSiblingUrl = (urlText, fromPath, toPath) => {
  let parsed
  try {
    parsed = new URL(urlText)
  } catch {
    return null
  }
  const suffix = `/${fromPath.replace(/^\/+/, "")}`
  if (!parsed.pathname.endsWith(suffix)) return null
  parsed.pathname =
    parsed.pathname.slice(0, -suffix.length) + `/${toPath.replace(/^\/+/, "")}`
  return parsed.href
}

const resolveUrls = () => {
  const definitionsOverride = process.env.UPSTREAM_URL?.trim() || undefined
  const protocolOverride =
    process.env.UPSTREAM_PROTOCOL_URL?.trim() || undefined
  if (definitionsOverride && protocolOverride) {
    return [definitionsOverride, protocolOverride]
  }
  if (definitionsOverride) {
    const derived = deriveSiblingUrl(
      definitionsOverride,
      definitionsPath,
      protocolPath,
    )
    if (!derived) {
      console.error(
        `sync-tools: UPSTREAM_URL is set without UPSTREAM_PROTOCOL_URL and does not end with /${definitionsPath}; set UPSTREAM_PROTOCOL_URL too (or use UPSTREAM_REPO / UPSTREAM_REF)`,
      )
      process.exit(1)
    }
    return [definitionsOverride, derived]
  }
  if (protocolOverride) {
    const derived = deriveSiblingUrl(
      protocolOverride,
      protocolPath,
      definitionsPath,
    )
    if (!derived) {
      console.error(
        `sync-tools: UPSTREAM_PROTOCOL_URL is set without UPSTREAM_URL and does not end with /${protocolPath}; set UPSTREAM_URL too (or use UPSTREAM_REPO / UPSTREAM_REF)`,
      )
      process.exit(1)
    }
    return [derived, protocolOverride]
  }
  return [
    `https://raw.githubusercontent.com/${repo}/${ref}/${definitionsPath}`,
    `https://raw.githubusercontent.com/${repo}/${ref}/${protocolPath}`,
  ]
}

const [definitionsUrl, protocolUrl] = resolveUrls()

const SHARED_FILES = [
  {
    upstreamPath: definitionsPath,
    target: resolve(here, "../consts/shared-definitions.json"),
    url: definitionsUrl,
  },
  {
    upstreamPath: protocolPath,
    target: resolve(here, "../agentProtocol.ts"),
    url: protocolUrl,
  },
]

const sha256 = (s) => createHash("sha256").update(s).digest("hex")

const fetchEntry = async ({ upstreamPath, target, url }) => {
  const res = await fetch(url)
  if (!res.ok) {
    console.error(`sync-tools: fetch failed: ${url} → HTTP ${res.status}`)
    process.exit(1)
  }
  const upstreamText = await res.text()

  let priorText = ""
  try {
    priorText = await readFile(target, "utf8")
  } catch (err) {
    if (err.code !== "ENOENT") throw err
  }

  return { upstreamPath, target, url, upstreamText, priorText }
}

// Fetch all shared files before writing any target so a failed fetch never
// leaves the tree half-synced.
const fetched = []
for (const file of SHARED_FILES) {
  fetched.push(await fetchEntry(file))
}

for (const { upstreamPath, target, url, upstreamText, priorText } of fetched) {
  const before = priorText ? sha256(priorText) : "(absent)"
  const after = sha256(upstreamText)
  if (before === after) {
    console.log(
      `sync-tools: ${upstreamPath} already matches ${url} (sha256 ${after.slice(0, 12)}…)`,
    )
    continue
  }

  await writeFile(target, upstreamText)
  console.log(`sync-tools: updated ${target}`)
  console.log(`  source: ${url}`)
  console.log(`  before: ${before}`)
  console.log(`  after:  ${after}`)
  console.log(`  bytes:  ${upstreamText.length}`)
}
