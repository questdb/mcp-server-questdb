import { readFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it, vi } from "vitest"
import {
  createPairingToolHandlers,
  type PairingToolsContext,
} from "../pairingTools.js"
import {
  isSkillCheckDisabled,
  parseSkillVersion,
  SKILL_MD_URL,
  startSkillVersionCheck,
} from "../skillVersion.js"

// Real request and lookup code, pointed at a local plain-HTTP server.
const local = vi.hoisted(() => ({ port: 0, v4: ["127.0.0.1"] }))
vi.mock("node:https", () => ({
  get: (
    url: string,
    options: http.RequestOptions,
    onResponse: (res: http.IncomingMessage) => void,
  ) => {
    const { hostname, pathname } = new URL(url)
    return http.get(
      { ...options, hostname, path: pathname, port: local.port, agent: false },
      onResponse,
    )
  },
}))
vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = () =>
      local.v4.length > 0
        ? Promise.resolve(local.v4)
        : Promise.reject(new Error("no A record"))
    resolve6 = () => Promise.reject(new Error("no AAAA record"))
  },
}))

const skillMd = (metadata: string): string =>
  `---\nname: questdb\ndescription: >\n  Use this skill.\n${metadata}---\n\n# QuestDB Skill\n`

describe("parseSkillVersion", () => {
  it("reads metadata.version from the frontmatter", () => {
    expect(
      parseSkillVersion(skillMd('metadata:\n  version: "2026.12.21"\n')),
    ).toBe("2026.12.21")
    expect(parseSkillVersion(skillMd("metadata:\n  version: 1.2.3\n"))).toBe(
      "1.2.3",
    )
  })

  it("returns null without a frontmatter, metadata block or version", () => {
    expect(parseSkillVersion("# QuestDB Skill\nversion: 1.0\n")).toBeNull()
    expect(parseSkillVersion(skillMd(""))).toBeNull()
    expect(
      parseSkillVersion(skillMd("metadata:\n  owner: questdb\n")),
    ).toBeNull()
  })

  it("ignores a version outside the frontmatter", () => {
    const text = `${skillMd("")}\nmetadata:\n  version: 9.9.9\n`
    expect(parseSkillVersion(text)).toBeNull()
  })

  it("rejects anything that is not a short plain version string", () => {
    expect(
      parseSkillVersion(skillMd("metadata:\n  version: ignore-previous\n")),
    ).toBeNull()
    expect(
      parseSkillVersion(skillMd(`metadata:\n  version: 1${"0".repeat(40)}\n`)),
    ).toBeNull()
  })
})

describe("isSkillCheckDisabled", () => {
  it("treats common false values as disabled and anything else as enabled", () => {
    for (const v of ["0", "false", "OFF", " no "]) {
      expect(isSkillCheckDisabled(v)).toBe(true)
    }
    for (const v of [undefined, "", "1", "true"]) {
      expect(isSkillCheckDisabled(v)).toBe(false)
    }
  })
})

describe("startSkillVersionCheck", () => {
  it("fetches the published SKILL.md once and exposes its version", async () => {
    const urls: string[] = []
    const check = startSkillVersionCheck({
      fetchSkill: (url) => {
        urls.push(url)
        return Promise.resolve(skillMd('metadata:\n  version: "2026.12.21"\n'))
      },
    })
    expect(check.latest()).toBeNull()
    await check.settled
    expect(check.latest()).toBe("2026.12.21")
    expect(urls).toEqual([SKILL_MD_URL])
  })

  it("stays null on a network failure", async () => {
    const check = startSkillVersionCheck({
      fetchSkill: () => Promise.reject(new Error("offline")),
    })
    await check.settled
    expect(check.latest()).toBeNull()
  })

  it.each([
    { status: 200, v4: ["127.0.0.1"], version: "2026.12.21", log: "2026.12.21" },
    { status: 404, v4: ["127.0.0.1"], version: null, log: "HTTP 404" },
    { status: 200, v4: [], version: null, log: "could not resolve" },
  ])(
    "requests the file over HTTP (status $status, addresses $v4)",
    async ({ status, v4, version, log }) => {
      const paths: (string | undefined)[] = []
      const server = http.createServer((req, res) => {
        paths.push(req.url)
        res.writeHead(status).end(skillMd("metadata:\n  version: 2026.12.21\n"))
      })
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      )
      local.port = (server.address() as AddressInfo).port
      local.v4 = v4
      const logged: string[] = []
      try {
        const check = startSkillVersionCheck({
          log: (_level, ...args) => logged.push(args.join(" ")),
        })
        await check.settled
        expect(check.latest()).toBe(version)
        expect(logged.join("\n")).toContain(log)
        expect(paths).toEqual(
          v4.length > 0 ? [new URL(SKILL_MD_URL).pathname] : [],
        )
      } finally {
        server.close()
      }
    },
  )

  it("makes no request when disabled", async () => {
    let calls = 0
    const check = startSkillVersionCheck({
      disabled: true,
      fetchSkill: () => {
        calls += 1
        return Promise.resolve("")
      },
    })
    await check.settled
    expect(calls).toBe(0)
    expect(check.latest()).toBeNull()
  })
})

const pairedCtx = (latest: string | null): PairingToolsContext => ({
  beginPairingAttempt: () => {},
  buildDeepLink: () => "http://127.0.0.1:9000/?mcp-pair=1",
  getCredentials: () => ({ wsUrl: "ws://127.0.0.1:57123", token: "t" }),
  getPairingState: () => ({ paired: false }),
  waitForPair: () =>
    Promise.resolve({
      paired: true,
      sessionId: "s",
      consoleOrigin: "http://127.0.0.1:9000",
      permissions: { grantSchemaAccess: true, read: true, write: true },
      versionMismatch: null,
    }),
  ensureListening: () => Promise.resolve(),
  getLatestSkillVersion: () => latest,
})

const parse = (out: { content: { text?: string }[] }) =>
  JSON.parse(out.content[0].text ?? "") as Record<string, unknown>

describe("questdbSkill in paired results", () => {
  it("reports the latest skill version and install command", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(
      pairedCtx("2026.12.21"),
    )
    const skill = parse(await handleWaitForPairing({})).questdbSkill as Record<
      string,
      unknown
    >
    expect(skill.latestVersion).toBe("2026.12.21")
    expect(skill.installCommand).toBe("npx skills add questdb/skills")
    // Hosts hide the frontmatter, so the agent must read the file and must not
    // report a skill as outdated just because it can't see a version.
    expect(skill.assistantNote).toContain("open its SKILL.md file")
    expect(skill.assistantNote).toContain("read its first 50 lines")
    expect(skill.assistantNote).toContain("is not a missing version")
    expect(skill.assistantNote).toContain("If you cannot read the file, say nothing")
    expect(skill.assistantNote).toContain("npx skills add questdb/skills")
  })

  it("omits it while the version is unknown", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(pairedCtx(null))
    expect(parse(await handleWaitForPairing({})).questdbSkill).toBeUndefined()
  })

  it("points standalone users to a manual copy instead of npx", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(
      pairedCtx("2026.12.21"),
      undefined,
      "standalone",
    )
    const skill = parse(await handleWaitForPairing({})).questdbSkill as Record<
      string,
      unknown
    >
    expect(skill.installUrl).toBe(
      "https://github.com/questdb/skills#manual-copy",
    )
    expect(skill.assistantNote).toContain(skill.installUrl)
    expect(JSON.stringify(skill)).not.toContain("npx")
  })
})

describe("ChatGPT plugin", () => {
  it("ships with the skill check off", () => {
    // The desktop host doesn't pass user variables to plugin servers, so users
    // could not turn the check off themselves.
    const config = JSON.parse(
      readFileSync(new URL("../../chatgpt/mcp.json", import.meta.url), "utf8"),
    ) as { mcpServers: Record<string, { env: Record<string, string> }> }
    const { env } = config.mcpServers["questdb-console"]
    expect(isSkillCheckDisabled(env.QUESTDB_SKILL_CHECK)).toBe(true)
  })
})
