import { describe, expect, it } from "vitest"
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

const okResponse = (body: string): Response =>
  new Response(body, { status: 200 })

describe("startSkillVersionCheck", () => {
  it("fetches the published SKILL.md once and exposes its version", async () => {
    const urls: string[] = []
    const check = startSkillVersionCheck({
      fetchImpl: (url) => {
        urls.push(url instanceof Request ? url.url : url.toString())
        return Promise.resolve(
          okResponse(skillMd('metadata:\n  version: "2026.12.21"\n')),
        )
      },
    })
    expect(check.latest()).toBeNull()
    await check.settled
    expect(check.latest()).toBe("2026.12.21")
    expect(urls).toEqual([SKILL_MD_URL])
  })

  it("stays null on an HTTP error or a network failure", async () => {
    const httpError = startSkillVersionCheck({
      fetchImpl: () => Promise.resolve(new Response("", { status: 404 })),
    })
    const networkError = startSkillVersionCheck({
      fetchImpl: () => Promise.reject(new Error("offline")),
    })
    await Promise.all([httpError.settled, networkError.settled])
    expect(httpError.latest()).toBeNull()
    expect(networkError.latest()).toBeNull()
  })

  it("makes no request when disabled", async () => {
    let calls = 0
    const check = startSkillVersionCheck({
      disabled: true,
      fetchImpl: () => {
        calls += 1
        return Promise.resolve(okResponse(""))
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
    expect(typeof skill.assistantNote).toBe("string")
  })

  it("omits it while the version is unknown", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(pairedCtx(null))
    expect(parse(await handleWaitForPairing({})).questdbSkill).toBeUndefined()
  })

  it("includes it for the ChatGPT plugin too", async () => {
    const { handleWaitForPairing } = createPairingToolHandlers(
      pairedCtx("2026.12.21"),
      undefined,
      "chatgpt",
    )
    const skill = parse(await handleWaitForPairing({})).questdbSkill as Record<
      string,
      unknown
    >
    expect(skill.latestVersion).toBe("2026.12.21")
  })
})
