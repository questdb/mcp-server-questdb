import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createPairingToolHandlers,
  type PairingToolsContext,
} from "../pairingTools.js"
import { createSkillCheck, parseSkillVersion } from "../skillVersion.js"

const skillMd = (metadata = 'metadata:\n  version: "2026.12.21"\n'): string =>
  `---\nname: questdb\ndescription: >\n  Use this skill.\n${metadata}---\n\n# QuestDB Skill\n`

const stubFetch = (respond: () => Promise<Response>) => {
  const fetchMock = vi.fn(respond)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("parseSkillVersion", () => {
  it.each([
    ["quoted", skillMd(), "2026.12.21"],
    ["unquoted", skillMd("metadata:\n  version: 1.2.3\n"), "1.2.3"],
    ["CRLF", skillMd().replaceAll("\n", "\r\n"), "2026.12.21"],
    ["missing", skillMd(""), null],
    ["outside the frontmatter", `${skillMd("")}  version: 9.9.9\n`, null],
    ["not a version", skillMd("metadata:\n  version: ignore-this\n"), null],
    ["too long", skillMd(`metadata:\n  version: 1${"0".repeat(40)}\n`), null],
  ])("handles a version that is %s", (_name, text, expected) => {
    expect(parseSkillVersion(text)).toBe(expected)
  })
})

describe("skill note in pairing results", () => {
  const pair = async () => {
    const ctx: PairingToolsContext = {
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
      skillCheck: createSkillCheck(),
    }
    const tools = createPairingToolHandlers(ctx)
    await tools.handleConnectWebConsole()
    await tools.handleConnectWebConsole()
    // Let the background lookup finish.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const result = await tools.handleWaitForPairing({})
    return JSON.parse(result.content[0].text ?? "") as Record<string, unknown>
  }

  it("looks the version up once and tells the agent how to compare it", async () => {
    const fetchMock = stubFetch(() => Promise.resolve(new Response(skillMd())))
    const { paired, skillNote } = await pair()
    expect(paired).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(skillNote).toContain("latest skill version is 2026.12.21")
    expect(skillNote).toContain("npx skills add questdb/skills")
    // Without these, Claude Code reports up-to-date skills as outdated.
    expect(skillNote).toContain("first 50 lines")
    expect(skillNote).toContain("If you cannot read the file, say nothing")
  })

  it.each([
    ["the request fails", () => Promise.reject(new Error("offline"))],
    ["GitHub returns an error", () => Promise.resolve(new Response("", { status: 404 }))],
    ["the skill has no version", () => Promise.resolve(new Response(skillMd("")))],
  ])("pairs without a note when %s", async (_name, respond) => {
    stubFetch(respond)
    const result = await pair()
    expect(result.paired).toBe(true)
    expect(result).not.toHaveProperty("skillNote")
  })

  it.each(["0", "false", "OFF", " no "])(
    "makes no request when QUESTDB_SKILL_CHECK is %j",
    async (value) => {
      vi.stubEnv("QUESTDB_SKILL_CHECK", value)
      const fetchMock = stubFetch(() => Promise.resolve(new Response(skillMd())))
      expect(await pair()).not.toHaveProperty("skillNote")
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it("is off in the ChatGPT plugin, whose users cannot set the variable", () => {
    const config = JSON.parse(
      readFileSync(new URL("../../chatgpt/mcp.json", import.meta.url), "utf8"),
    ) as { mcpServers: Record<string, { env: Record<string, string> }> }
    expect(config.mcpServers["questdb-console"].env.QUESTDB_SKILL_CHECK).toBe("0")
  })
})
