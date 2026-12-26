import { execFileSync, spawn } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_INLINE_IMAGE_CHARS } from "../agent/agentContent.js"
import { inlineLocalImages, LocalImageStream } from "../agent/localImages.js"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_DATA = `data:image/png;base64,${PNG.toString("base64")}`
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
const GIF87A = Buffer.from("GIF87a\x01\x00", "binary")
const GIF89A = Buffer.from("GIF89a\x01\x00", "binary")
const WEBP = Buffer.from("RIFF\x04\x00\x00\x00WEBP", "ascii")

const isWithinPosixTmp = (candidate: string): boolean => {
  if (process.platform === "win32") return false
  try {
    const rel = relative(realpathSync("/tmp"), realpathSync(candidate))
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    )
  } catch {
    return false
  }
}

const mkTempOutsidePosixTmp = (prefix: string): string => {
  const candidates =
    process.platform === "win32"
      ? [tmpdir()]
      : [tmpdir(), "/var/tmp", homedir(), process.cwd()]
  for (const parent of candidates) {
    if (!parent) continue
    try {
      if (isWithinPosixTmp(parent)) continue
      return mkdtempSync(join(parent, prefix))
    } catch {
      // Try next candidate parent directory.
    }
  }
  throw new Error("Could not create temp directory outside /tmp")
}

describe("inlineLocalImages", () => {
  let dir: string
  let cleanupDirs: string[]

  beforeEach(() => {
    cleanupDirs = []
    dir = mkdtempSync(join(tmpdir(), "local-images-"))
    mkdirSync(join(dir, "out"))
    writeFileSync(join(dir, "out", "chart.png"), PNG)
    writeFileSync(join(dir, "notes.txt"), "not an image")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    for (const extra of cleanupDirs) {
      rmSync(extra, { recursive: true, force: true })
    }
    rmSync(dir, { recursive: true, force: true })
  })

  it("writes in an image the reply shows by its path", () => {
    // Given
    const path = join(dir, "out", "chart.png")

    // When
    const text = inlineLocalImages(`Here: ![Chart](${path}) done`, "/")

    // Then
    expect(text).toBe(`Here: ![Chart](${PNG_DATA}) done`)
  })

  it("reads file URLs and paths relative to the agent's folder", () => {
    // Given
    const url = pathToFileURL(join(dir, "out", "chart.png")).href

    // When
    const text = inlineLocalImages(
      `![a](${url}) ![b](out/chart.png) ![c](<out/chart.png> "title")`,
      dir,
    )

    // Then
    expect(text).toBe(`![a](${PNG_DATA}) ![b](${PNG_DATA}) ![c](${PNG_DATA})`)
  })

  it.each([
    ["growth_50%.png", "growth_50%.png"],
    ["growth_50%.png", "<growth_50%.png>"],
    ["growth_50%.png", "growth_50%25.png"],
    ["cpu % usage.png", "<cpu % usage.png>"],
    ["growth in 50%.png", "growth%20in%2050%.png"],
    ["growth%20in%2050%.png", "growth%20in%2050%.png"],
    ["a%20b.png", "a%20b.png"],
    ["50%ad.png", "50%ad.png"],
    ["50%00.png", "50%00.png"],
    ["a%2Fb.png", "a%2Fb.png"],
  ])("shows a file named %s that a reply writes as %s", (name, reference) => {
    // Given
    writeFileSync(join(dir, name), PNG)
    const path = reference.replace(/^(<?)/, (open) => `${open}${dir}/`)
    const url = path.replace(dir, pathToFileURL(dir).href)

    // When the reply names it relative to the agent's folder, by its full
    // path and by its URL
    const text = inlineLocalImages(
      `![a](${reference}) ![b](${path}) ![c](${url})`,
      dir,
    )

    // Then
    expect(text).toBe(`![a](${PNG_DATA}) ![b](${PNG_DATA}) ![c](${PNG_DATA})`)
  })

  it("reads a name as written only when no file has the decoded one", () => {
    // Given files whose names differ only in how a reply's path is read, where
    // the decoded one is an image, and where it is not one
    writeFileSync(join(dir, "a b.png"), PNG)
    writeFileSync(join(dir, "a%20b.png"), Buffer.concat([PNG, PNG]))
    writeFileSync(join(dir, "c d.png"), "not an image")
    writeFileSync(join(dir, "c%20d.png"), PNG)

    // When
    const text = inlineLocalImages("![a](a%20b.png) ![c](c%20d.png)", dir)

    // Then
    expect(text).toBe(`![a](${PNG_DATA}) ![c](c%20d.png)`)
  })

  it("leaves plain markdown links to local images as written", () => {
    // Given
    const path = join(dir, "out", "chart.png")

    // When
    const text = inlineLocalImages(`[Open the chart](${path})`, dir)

    // Then
    expect(text).toBe(`[Open the chart](${path})`)
  })

  it.skipIf(process.platform === "win32")(
    "reads only regular files, never a FIFO that would block the bridge",
    () => {
      // Given a FIFO named like an image, with a writer waiting on it
      const fifo = join(dir, "pipe.png")
      execFileSync("mkfifo", [fifo])
      const writer = spawn("sh", ["-c", `printf png > "${fifo}"`])
      try {
        // When a reply shows it
        const text = inlineLocalImages(`![pipe](${fifo})`, dir)

        // Then it stays as written
        expect(text).toBe(`![pipe](${fifo})`)
      } finally {
        writer.kill()
      }
    },
  )

  it("leaves web, inline, missing and non-image references as written", () => {
    // Given
    const reply = [
      "![web](https://example.com/a.png)",
      `![inline](${PNG_DATA})`,
      "![missing](out/none.png)",
      "![text](notes.txt)",
      "[notes](notes.txt)",
      "[web](https://example.com/out/chart.png)",
      "[anchor](#out)",
    ].join("\n")

    // When
    const text = inlineLocalImages(reply, dir)

    // Then
    expect(text).toBe(reply)
  })

  it("leaves an image too large to keep with the conversation", () => {
    // Given
    const oversize = Buffer.alloc(Math.ceil(MAX_INLINE_IMAGE_CHARS * 0.75) + 1)
    PNG.copy(oversize)
    writeFileSync(join(dir, "big.png"), oversize)

    // When
    const text = inlineLocalImages("![big](big.png)", dir)

    // Then
    expect(text).toBe("![big](big.png)")
  })

  it("confines images to cwd and tmpdir, rejects symlinks, and validates magic bytes", () => {
    // Given workspace, tmpdir, and outside directories outside /tmp plus invalid/symlinked files
    const base = mkTempOutsidePosixTmp("local-images-roots-")
    cleanupDirs.push(base)
    const workspace = join(base, "workspace")
    const tempRoot = join(base, "tmp-real")
    const outside = join(base, "outside")
    mkdirSync(workspace)
    mkdirSync(tempRoot)
    mkdirSync(outside)
    const tempEnv =
      process.platform === "win32" ? tempRoot : join(base, "tmp-link")
    if (process.platform !== "win32") symlinkSync(tempRoot, tempEnv)
    vi.stubEnv("TMPDIR", tempEnv)
    vi.stubEnv("TMP", tempEnv)
    vi.stubEnv("TEMP", tempEnv)

    writeFileSync(join(workspace, "a.png"), PNG)
    writeFileSync(join(workspace, "b.jpg"), JPEG)
    writeFileSync(join(workspace, "c.gif"), GIF87A)
    writeFileSync(join(workspace, "d.gif"), GIF89A)
    writeFileSync(join(workspace, "e.webp"), WEBP)
    writeFileSync(join(tempRoot, "tmp.png"), PNG)
    writeFileSync(join(outside, "secret.png"), PNG)
    writeFileSync(join(outside, "secret_50%.png"), PNG)
    writeFileSync(join(workspace, "fake.png"), "SYNTHETIC_NON_IMAGE_DATA")
    writeFileSync(join(workspace, "wrong.png"), JPEG)
    writeFileSync(join(workspace, "audio.webp"), "RIFF\x04\x00\x00\x00WAVE")
    if (process.platform !== "win32") {
      symlinkSync(join(outside, "secret.png"), join(workspace, "link-out.png"))
      symlinkSync(join(workspace, "a.png"), join(workspace, "link-in.png"))
      symlinkSync(join(workspace, "a.png"), join(workspace, "link_50%.png"))
      symlinkSync(outside, join(workspace, "dir-out"))
    }

    const valid = [
      "![png](a.png)",
      "![jpg](b.jpg)",
      "![gif87](c.gif)",
      "![gif89](d.gif)",
      "![webp](e.webp)",
      `![tmp](${join(tempEnv, "tmp.png")})`,
    ].join("\n")
    const rejected = [
      "[plain](a.png)",
      "![traverse](../outside/secret.png)",
      `![outside](${join(outside, "secret.png")})`,
      `![outside-url](${pathToFileURL(join(outside, "secret.png")).href})`,
      "![traverse-percent](../outside/secret_50%.png)",
      "![traverse-encoded-percent](%2E%2E%2Foutside%2Fsecret_50%.png)",
      `![outside-percent](${join(outside, "secret_50%.png")})`,
      `![outside-percent-url](file://${join(outside, "secret_50%.png")})`,
      "![fake](fake.png)",
      "![wrong](wrong.png)",
      "![wav](audio.webp)",
      ...(process.platform === "win32"
        ? []
        : [
            "![link-out](link-out.png)",
            "![link-in](link-in.png)",
            "![link-percent](link_50%.png)",
            "![dir-out](dir-out/secret.png)",
          ]),
    ].join("\n")

    // When inlining valid and rejected image references
    const validOut = inlineLocalImages(valid, workspace)
    const rejectedOut = inlineLocalImages(rejected, workspace)

    // Then valid images inside workspace or tmpdir are inlined with matching MIME types
    expect(validOut).toBe(
      [
        `![png](${PNG_DATA})`,
        `![jpg](data:image/jpeg;base64,${JPEG.toString("base64")})`,
        `![gif87](data:image/gif;base64,${GIF87A.toString("base64")})`,
        `![gif89](data:image/gif;base64,${GIF89A.toString("base64")})`,
        `![webp](data:image/webp;base64,${WEBP.toString("base64")})`,
        `![tmp](${PNG_DATA})`,
      ].join("\n"),
    )
    // And plain links, out-of-root paths, symlinks, and non-matching bytes stay literal
    expect(rejectedOut).toBe(rejected)
  })

  it.skipIf(process.platform === "win32")(
    "inlines images under /tmp on POSIX when TMPDIR points elsewhere while rejecting out-of-root files",
    () => {
      // Given a workspace, custom TMPDIR, and outside directory all outside /tmp (matching macOS TMPDIR)
      const base = mkTempOutsidePosixTmp("local-images-posix-")
      cleanupDirs.push(base)
      const workspace = join(base, "workspace")
      const tempRoot = join(base, "custom-tmpdir")
      const outside = join(base, "outside")
      mkdirSync(workspace)
      mkdirSync(tempRoot)
      mkdirSync(outside)
      vi.stubEnv("TMPDIR", tempRoot)
      vi.stubEnv("TMP", tempRoot)
      vi.stubEnv("TEMP", tempRoot)
      expect(realpathSync(tmpdir())).not.toBe(realpathSync("/tmp"))

      const posixTmpDir = mkdtempSync(join("/tmp", "local-images-posix-tmp-"))
      cleanupDirs.push(posixTmpDir)
      const posixTmpImage = join(posixTmpDir, "price-chart.png")
      const tmpdirImage = join(tempRoot, "tmpdir-chart.png")
      const outsideImage = join(outside, "secret.png")
      const posixTmpEscape = join(posixTmpDir, "escape.png")
      writeFileSync(posixTmpImage, PNG)
      writeFileSync(tmpdirImage, PNG)
      writeFileSync(join(workspace, "workspace-chart.png"), PNG)
      writeFileSync(outsideImage, PNG)
      symlinkSync(outsideImage, posixTmpEscape)

      const valid = [
        `![Price chart](${posixTmpImage})`,
        `![Price chart URL](${pathToFileURL(posixTmpImage).href})`,
        `![Tmpdir chart](${tmpdirImage})`,
        "![Workspace chart](workspace-chart.png)",
      ].join("\n")
      const rejected = [
        `![Outside](${outsideImage})`,
        `![Outside URL](${pathToFileURL(outsideImage).href})`,
        `![Symlink in /tmp](${posixTmpEscape})`,
        `![Relative to /tmp](${relative(workspace, posixTmpImage)})`,
      ].join("\n")

      // When inlining valid and rejected image references
      const validOut = inlineLocalImages(valid, workspace)
      const rejectedOut = inlineLocalImages(rejected, workspace)

      // Then images under /tmp, $TMPDIR, and cwd inline cleanly
      expect(validOut).toBe(
        [
          `![Price chart](${PNG_DATA})`,
          `![Price chart URL](${PNG_DATA})`,
          `![Tmpdir chart](${PNG_DATA})`,
          `![Workspace chart](${PNG_DATA})`,
        ].join("\n"),
      )
      // And out-of-root files, symlinks inside /tmp, and relative escapes to /tmp stay literal
      expect(rejectedOut).toBe(rejected)
    },
  )

  it("stops inlining once the per-turn image count or byte budget is reached", () => {
    // Given an 8-byte PNG and a 12-byte PNG inside cwd
    const larger = Buffer.concat([PNG, Buffer.from([1, 2, 3, 4])])
    writeFileSync(join(dir, "out", "larger.png"), larger)

    // When a reply exceeds maxImages (missing files do not consume the budget)
    const countLimited = inlineLocalImages(
      "![missing](out/none.png) ![1](out/chart.png) ![2](out/chart.png) ![3](out/chart.png)",
      dir,
      { maxImages: 2 },
    )

    // Then only the first two valid images are inlined
    expect(countLimited).toBe(
      `![missing](out/none.png) ![1](${PNG_DATA}) ![2](${PNG_DATA}) ![3](out/chart.png)`,
    )

    // When a reply exceeds maxBytes
    const byteLimited = inlineLocalImages(
      "![1](out/chart.png) ![big](out/larger.png) ![2](out/chart.png) ![3](out/chart.png)",
      dir,
      { maxBytes: PNG.length * 2 },
    )

    // Then an oversized image stays literal without burning budget, and images past the byte cap stay literal
    expect(byteLimited).toBe(
      `![1](${PNG_DATA}) ![big](out/larger.png) ![2](${PNG_DATA}) ![3](out/chart.png)`,
    )
  })
})

describe("LocalImageStream", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "local-images-"))
    writeFileSync(join(dir, "chart.png"), PNG)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
  })

  it("holds an image split between pieces until it is complete", () => {
    // Given
    const stream = new LocalImageStream(dir)

    // When
    const pieces = ["See !", "[Chart](cha", "rt.png", ") below"].map((piece) =>
      stream.push(piece),
    )

    // Then
    expect(pieces).toEqual(["See !", "", "", `[Chart](${PNG_DATA}) below`])
    expect(stream.flush()).toBe("")
  })

  it("passes text through and lets an unfinished image out at the end", () => {
    // Given
    const stream = new LocalImageStream(dir)

    // When
    const first = stream.push("Plain text, ")
    const second = stream.push("then ![half](chart")
    const rest = stream.flush()

    // Then
    expect(first).toBe("Plain text, ")
    expect(second).toBe("then ")
    expect(rest).toBe("![half](chart")
  })

  it.each([
    [
      "inline code at the end",
      ["Wait for `make build`"],
      ["Wait for `make build`"],
    ],
    [
      "inline code that is not closed yet",
      ["Run `make", " build` now"],
      ["Run `make", " build` now"],
    ],
    [
      "an exclamation mark",
      ["Working on it!", " Done"],
      ["Working on it!", " Done"],
    ],
    [
      "the line of a code block",
      ["``", "`md\n", "![a](chart.png)\n``", "`\n"],
      ["``", "`md\n", "![a](chart.png)\n``", "`\n"],
    ],
    [
      "the text before an image in inline code",
      ["See `the ![a](chart.png)", " one` now"],
      ["See `the ", "![a](chart.png) one` now"],
    ],
  ])("does not hold %s", (_name, pieces, shown) => {
    // Given
    const stream = new LocalImageStream(dir)

    // When a reply arrives in pieces
    const sent = pieces.map((piece) => stream.push(piece))

    // Then only what may still become an image waits
    expect(sent).toEqual(shown)
    expect(stream.flush()).toBe("")
  })

  it("leaves a split plain markdown link as written", () => {
    // Given
    const stream = new LocalImageStream(dir)

    // When
    const pieces = ["Saved: [the ch", "art](chart.png", ")."].map((piece) =>
      stream.push(piece),
    )

    // Then
    expect(pieces).toEqual(["Saved: [the ch", "art](chart.png", ")."])
    expect(stream.flush()).toBe("")
  })

  it.each([
    ["inline code", "Embed it: `![chart](chart.png)`.", null],
    ["longer inline code", "Use ``a ` ![chart](chart.png)`` here", null],
    ["a link in inline code", "Link it: `[chart](chart.png)`", null],
    ["a fenced block", "```md\n![chart](chart.png)\n```\n", null],
    [
      "a fenced block in a list item",
      "1. Add:\n\n    ```md\n    ![chart](chart.png)\n    ```\n",
      null,
    ],
    [
      "a tilde fence a backtick line does not close",
      "~~~\n```\n![chart](chart.png)\n~~~",
      null,
    ],
    [
      "an image after a closed fence and inline code",
      "```\n`x\n```\n`![a](b.png)` ![chart](chart.png)",
      `\`\`\`\n\`x\n\`\`\`\n\`![a](b.png)\` ![chart](${PNG_DATA})`,
    ],
    [
      "an image right after an exclamation mark",
      "Look!![chart](chart.png)!",
      `Look!![chart](${PNG_DATA})!`,
    ],
    [
      "an image after a backtick that opens no code",
      "a ` b\n\n![chart](chart.png)",
      `a \` b\n\n![chart](${PNG_DATA})`,
    ],
  ])("leaves a reply's code as written: %s", (_name, reply, inlined) => {
    // Given
    const stream = new LocalImageStream(dir)

    // When the reply arrives whole, and one character at a time
    const whole = inlineLocalImages(reply, dir)
    const streamed =
      [...reply].map((piece) => stream.push(piece)).join("") + stream.flush()

    // Then only an image outside code is written in
    expect(whole).toBe(inlined ?? reply)
    expect(streamed).toBe(whole)
  })

  it("does not hold text after a bracket that is not an image", () => {
    // Given
    const stream = new LocalImageStream(dir)

    // When
    const pieces = ["Wow![not an image] and ", "rows[0", "] more\n", "![x"].map(
      (piece) => stream.push(piece),
    )

    // Then
    expect(pieces).toEqual([
      "Wow![not an image] and ",
      "rows[0",
      "] more\n",
      "",
    ])
    expect(stream.flush()).toBe("![x")
  })

  it("enforces per-turn count and byte budgets across multiple pushes and flushes", () => {
    // Given streams with explicit count and byte limits
    const countStream = new LocalImageStream(dir, { maxImages: 2 })
    const byteStream = new LocalImageStream(dir, { maxBytes: PNG.length + 4 })

    // When images arrive across separate pushes and flush boundaries in one turn
    const countOut =
      countStream.push("![1](chart.png) ") +
      countStream.flush() +
      countStream.push("![2](chart.png) ") +
      countStream.push("![3](chart.png)") +
      countStream.flush()
    const byteOut =
      byteStream.push("![1](chart.png) ") +
      byteStream.flush() +
      byteStream.push("![2](chart.png)") +
      byteStream.flush()

    // Then once the turn budget is exhausted, additional image links remain un-inlined
    expect(countOut).toBe(`![1](${PNG_DATA}) ![2](${PNG_DATA}) ![3](chart.png)`)
    expect(byteOut).toBe(`![1](${PNG_DATA}) ![2](chart.png)`)
  })
})
