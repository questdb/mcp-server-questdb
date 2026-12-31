import { describe, expect, it } from "vitest"
import {
  MAX_EMBEDDED_TEXT_CHARS,
  MAX_INLINE_IMAGE_CHARS,
  contentMarkdown,
  parseHttpUrl,
} from "../agent/agentContent.js"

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

  it("normalizes an image's type and data, also of an embedded one", () => {
    // Given
    const image = { mimeType: "IMAGE/WEBP", data: "AA\r\n BB\tCC==" }

    // When
    const shown = contentMarkdown({ type: "image", ...image })
    const embedded = contentMarkdown({
      type: "resource",
      resource: {
        uri: "file:///tmp/chart.bin",
        mimeType: image.mimeType,
        blob: image.data,
      },
    })

    // Then
    expect(shown).toBe(
      "\n\n![Image from the agent](data:image/webp;base64,AABBCC==)\n\n",
    )
    expect(embedded).toBe(shown)
  })

  it.each([
    { label: "svg", mimeType: "image/svg+xml", data: "PHN2Zz48L3N2Zz4=" },
    {
      label: "mime with delimiter",
      mimeType: "image/png)![x](/tmp/a.png",
      data: "AAAA",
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
      label: "blank lines",
      uri: "/tmp/first\n\n![x](/tmp/a.png)",
      expected: " `/tmp/first ![x](/tmp/a.png)` ",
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
})
