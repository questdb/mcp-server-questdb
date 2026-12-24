import { describe, expect, it } from "vitest"
import {
  MAX_EMBEDDED_TEXT_CHARS,
  MAX_INLINE_IMAGE_CHARS,
  contentMarkdown,
  parseHttpUrl,
} from "../agent/agentContent.js"
import {
  BASE64_RE,
  MAX_IMAGE_DATA_CHARS,
  parseInboundAgentMessage,
} from "../agent/inboundMessages.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"

describe("contentMarkdown", () => {
  it("shows an image the agent sends inline", () => {
    expect(
      contentMarkdown({ type: "image", mimeType: "image/png", data: "AAAA" }),
    ).toBe("\n\n![Image from the agent](data:image/png;base64,AAAA)\n\n")
  })

  it("links a remote image instead of loading it, and says when one is too large", () => {
    const tooLarge = "A".repeat(MAX_INLINE_IMAGE_CHARS + 1)
    expect(
      contentMarkdown({
        type: "image",
        mimeType: "image/png",
        data: tooLarge,
        uri: "https://example.com/chart.png",
      }),
    ).toBe("\n\n[Image](https://example.com/chart.png)\n\n")
    expect(
      contentMarkdown({ type: "image", mimeType: "image/png", data: tooLarge }),
    ).toContain("too large")
  })

  it("names a local file link by its path, and links a web one", () => {
    expect(
      contentMarkdown({
        type: "resource_link",
        name: "notes.txt",
        uri: "file:///tmp/my%20notes.txt",
      }),
    ).toBe(" notes.txt (`/tmp/my notes.txt`) ")
    expect(
      contentMarkdown({
        type: "resource_link",
        name: "Docs [v2]",
        uri: "https://questdb.com/docs",
      }),
    ).toBe(" [Docs \\[v2\\]](https://questdb.com/docs) ")
  })

  it("shows an embedded file as a code block that its text cannot close", () => {
    // When
    const markdown = contentMarkdown({
      type: "resource",
      resource: { uri: "file:///tmp/a.sql", text: "select '```'" },
    })

    // Then
    expect(markdown).toBe("\n\n`a.sql`\n\n````sql\nselect '```'\n````\n\n")
  })

  it("emits an unlabeled code fence for extensions matching Object.prototype properties", () => {
    // When
    const ctor = contentMarkdown({
      type: "resource",
      resource: { uri: "file:///tmp/foo.constructor", text: "hello" },
    })
    const toString = contentMarkdown({
      type: "resource",
      resource: { uri: "file:///tmp/foo.toString", text: "hello" },
    })

    // Then
    expect(ctor).toBe("\n\n`foo.constructor`\n\n```\nhello\n```\n\n")
    expect(toString).toBe("\n\n`foo.toString`\n\n```\nhello\n```\n\n")
  })

  it("cuts a long embedded file, and does not show a binary one", () => {
    const long = contentMarkdown({
      type: "resource",
      resource: {
        uri: "file:///tmp/big.txt",
        text: "x".repeat(MAX_EMBEDDED_TEXT_CHARS + 10),
      },
    })
    expect(long).toContain("x".repeat(MAX_EMBEDDED_TEXT_CHARS) + "\n…")
    expect(
      contentMarkdown({
        type: "resource",
        resource: { uri: "file:///tmp/data.parquet", blob: "AAAA" },
      }),
    ).toBe("\n\n`data.parquet` *(a binary file, not shown)*\n\n")
  })

  it("says audio cannot be played", () => {
    expect(
      contentMarkdown({ type: "audio", mimeType: "audio/wav", data: "AAAA" }),
    ).toContain("cannot play")
  })

  it.each([
    {
      mimeType: "image/png",
      data: "AAAA",
      expectedMime: "image/png",
      expectedData: "AAAA",
    },
    {
      mimeType: "image/jpeg",
      data: "AbCd+12/=",
      expectedMime: "image/jpeg",
      expectedData: "AbCd+12/=",
    },
    {
      mimeType: "image/gif",
      data: "AA==",
      expectedMime: "image/gif",
      expectedData: "AA==",
    },
    {
      mimeType: "IMAGE/WEBP",
      data: "AA\r\n BB\tCC==",
      expectedMime: "image/webp",
      expectedData: "AABBCC==",
    },
  ])(
    "normalizes allowlisted raster $mimeType image and embedded resource data",
    ({ mimeType, data, expectedMime, expectedData }) => {
      // Given
      const expected = `\n\n![Image from the agent](data:${expectedMime};base64,${expectedData})\n\n`

      // When
      const imageResult = contentMarkdown({ type: "image", mimeType, data })
      const resourceResult = contentMarkdown({
        type: "resource",
        resource: { uri: "file:///tmp/chart.bin", mimeType, blob: data },
      })

      // Then
      expect(imageResult).toBe(expected)
      expect(resourceResult).toBe(expected)
    },
  )

  it("strips ASCII whitespace before enforcing MAX_INLINE_IMAGE_CHARS", () => {
    // Given
    const data = `${"A".repeat(MAX_INLINE_IMAGE_CHARS)}\r\n`

    // When
    const result = contentMarkdown({
      type: "image",
      mimeType: "image/png",
      data,
    })

    // Then
    expect(result).toBe(
      `\n\n![Image from the agent](data:image/png;base64,${"A".repeat(MAX_INLINE_IMAGE_CHARS)})\n\n`,
    )
  })

  it.each([
    { label: "svg", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
    { label: "bmp", mimeType: "image/bmp", data: "AAAA" },
    {
      label: "mime with delimiter",
      mimeType: "image/png)![x](/tmp/a.png",
      data: "AAAA",
    },
    {
      label: "whitespace-only base64",
      mimeType: "image/png",
      data: " \r\n\t ",
    },
    { label: "non-base64 chars", mimeType: "image/png", data: "AAAA!bad" },
    { label: "mid-payload padding", mimeType: "image/png", data: "AA=AA" },
    { label: "excess padding", mimeType: "image/png", data: "AAAA===" },
    {
      label: "non-ASCII whitespace",
      mimeType: "image/png",
      data: "AA\u00a0AA",
    },
    {
      label: "markdown delimiter payload",
      mimeType: "image/png",
      data: "AAAA)[link](https://example.com)",
    },
  ])("rejects inline image with $label", ({ mimeType, data }) => {
    // When
    const result = contentMarkdown({ type: "image", mimeType, data })

    // Then
    expect(result).toBe(
      "\n\n*The agent sent an image that cannot be shown here.*\n\n",
    )
    expect(result).not.toContain("data:")
  })

  it("rejects non-allowlisted or invalid embedded image resources", () => {
    // When
    const svg = contentMarkdown({
      type: "resource",
      resource: {
        uri: "file:///tmp/diagram.svg",
        mimeType: "image/svg+xml",
        blob: "PHN2Zz48L3N2Zz4=",
      },
    })
    const badBase64 = contentMarkdown({
      type: "resource",
      resource: {
        uri: "file:///tmp/chart.png",
        mimeType: "image/png",
        blob: "not!base64",
      },
    })

    // Then
    expect(svg).toBe("\n\n`diagram.svg` *(a binary file, not shown)*\n\n")
    expect(badBase64).toBe(
      "\n\n*The agent sent an image that cannot be shown here.*\n\n",
    )
  })

  it("percent-encodes parentheses in HTTP(S) link and remote image destinations", () => {
    // When
    const link = contentMarkdown({
      type: "resource_link",
      name: "SQL",
      uri: "https://en.wikipedia.org/wiki/SQL_(lang)",
    })
    const breakout = contentMarkdown({
      type: "resource_link",
      name: "Doc",
      uri: "https://example.com/a)![x](/tmp/a.png)",
    })
    const remoteImage = contentMarkdown({
      type: "image",
      mimeType: "image/png",
      data: "A".repeat(MAX_INLINE_IMAGE_CHARS + 1),
      uri: "https://example.com/chart(1).png",
    })

    // Then
    expect(link).toBe(" [SQL](https://en.wikipedia.org/wiki/SQL_%28lang%29) ")
    expect(breakout).toBe(
      " [Doc](https://example.com/a%29![x]%28/tmp/a.png%29) ",
    )
    expect(remoteImage).toBe(
      "\n\n[Image](https://example.com/chart%281%29.png)\n\n",
    )
  })

  it.each([
    { label: "whitespace", uri: "https://example.com/a b" },
    { label: "newline", uri: "https://example.com/a\nb" },
    { label: "control character", uri: "https://example.com/a\u0000b" },
    { label: "backslash", uri: "https://example.com/a\\b" },
    { label: "embedded credentials", uri: "https://user:pass@example.com/doc" },
    { label: "missing hostname", uri: "https://" },
  ])("does not emit a Markdown link for HTTP(S) URI with $label", ({ uri }) => {
    // When
    const link = contentMarkdown({
      type: "resource_link",
      name: "Ref",
      uri,
    })
    const image = contentMarkdown({
      type: "image",
      mimeType: "image/png",
      data: "A".repeat(MAX_INLINE_IMAGE_CHARS + 1),
      uri,
    })

    // Then
    expect(link).not.toMatch(/\]\(https?:/i)
    expect(link).not.toMatch(/[\r\n]/)
    expect(image).toBe(
      "\n\n*The agent sent an image too large to show here.*\n\n",
    )
  })

  it.each([
    {
      label: "double backticks",
      uri: "/tmp/a``b.txt",
      expected: " ```/tmp/a``b.txt``` ",
    },
    {
      label: "leading and trailing double backticks",
      uri: "``![x](/tmp/a.png)``",
      expected: " ``` ``![x](/tmp/a.png)`` ``` ",
    },
    {
      label: "triple backticks",
      uri: "/tmp/```code```.txt",
      expected: " ````/tmp/```code```.txt```` ",
    },
    {
      label: "blank lines",
      uri: "/tmp/first\n\n![x](/tmp/a.png)",
      expected: " `/tmp/first ![x](/tmp/a.png)` ",
    },
    {
      label: "CRLF line endings",
      uri: "/tmp/first\r\nsecond.txt",
      expected: " `/tmp/first second.txt` ",
    },
    {
      label: "leading and trailing spaces",
      uri: " padded ",
      expected: " `  padded  ` ",
    },
    {
      label: "only spaces",
      uri: " ",
      expected: " ` ` ",
    },
  ])("formats codeSpan safely for $label", ({ uri, expected }) => {
    // Given
    const base = uri.replace(/[\\/]+$/, "")
    const name = base.slice(
      Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\")) + 1,
    )

    // When
    const result = contentMarkdown({
      type: "resource_link",
      name,
      uri,
    })

    // Then
    expect(result).toBe(expected)
  })
})

describe("shared URL and base64 validators", () => {
  it("parses plain http/https URLs and rejects control characters and credentials", () => {
    expect(parseHttpUrl("https://questdb.com/docs?q=1")?.href).toBe(
      "https://questdb.com/docs?q=1",
    )
    expect(parseHttpUrl("http://127.0.0.1:9000/")).not.toBeNull()
    for (const invalid of [
      "https://example.com/a\u0000b",
      "https://example.com/a\u001bb",
      "https://example.com/a\u007fb",
      "https://example.com/a\nb",
      "https://example.com/a b",
      "https://example.com/a\\b",
      "https://user:pass@example.com/",
      "javascript:alert(1)",
      "https:///no-host",
    ]) {
      expect(parseHttpUrl(invalid)).toBeNull()
    }
  })

  it("shares base64 padding validation and image size limit with inboundMessages", () => {
    expect(MAX_INLINE_IMAGE_CHARS).toBe(MAX_IMAGE_DATA_CHARS)
    expect(BASE64_RE.test("AAAA")).toBe(true)
    expect(BASE64_RE.test("AAA=")).toBe(true)
    expect(BASE64_RE.test("AA==")).toBe(true)
    expect(BASE64_RE.test("AAAA===")).toBe(false)
    expect(BASE64_RE.test("AA=AA")).toBe(false)

    const promptWith = (data: string) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: [{ type: "image", mimeType: "image/png", data }],
      })

    expect(promptWith("iVBORw0KGgo=")).not.toBeNull()
    expect(promptWith("AAAA===")).toBeNull()
    expect(promptWith("AA=AA")).toBeNull()
  })
})
