import { readFileSync, statSync } from "node:fs"
import { extname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { MAX_INLINE_IMAGE_CHARS } from "./agentContent.js"

// Agents show an image the way they would in a terminal: they save it and
// write its path into the reply, `![chart](/tmp/chart.png)`. The browser
// cannot load a file from the user's disk, so the bridge reads the image and
// writes it into the reply instead.

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

// Base64 grows a file by a third.
const MAX_IMAGE_BYTES = Math.floor((MAX_INLINE_IMAGE_CHARS * 3) / 4)

// What a reply's text is read as: an image or a link (agents link the image
// files they save as often as they show them), a run of backticks that may
// open or close inline code, or a line end.
const TOKEN =
  /(!?)\[([^[\]\n]*)\]\([ \t]*(<[^>\n]+>|[^)\s]+)([ \t]+"[^"\n]*")?[ \t]*\)|`+|\n/g

// A line that opens a fenced code block: three or more backticks or tildes,
// indented any amount as in a list item; a backtick fence's info string has
// no backtick.
const FENCE_OPEN = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/

// Whether a line closes the fenced code block `fence` opened.
const closesFence = (line: string, fence: string): boolean => {
  const match = /^[ \t]*(`+|~+)[ \t\r]*\n?$/.exec(line)
  return (
    match !== null &&
    match[1][0] === fence[0] &&
    match[1].length >= fence.length
  )
}

// Whether the start of a line may still become one that opens or closes a
// fenced code block, once the rest of the line arrives.
const mayBeFenceLine = (start: string, fence: string | null): boolean =>
  fence === null
    ? /^[ \t]*(`*|~*)$/.test(start) || FENCE_OPEN.test(start)
    : /^[ \t]*(`+|~+)?[ \t\r]*$/.test(start)

// A path on another machine: \\host\share or //host/share. Opening one on
// Windows connects to that host and can hand it the user's credentials, and
// a reply can carry one the agent merely repeated from a table or a page.
const isNetworkPath = (path: string): boolean => /^[\\/]{2}/.test(path)

// A Windows path from a drive's root, C:\x.png or C:/x.png. Its drive letter
// reads like a URL scheme.
const isDrivePath = (ref: string): boolean => /^[a-z]:[\\/]/i.test(ref)

// The file a markdown image or link points at on this machine; null for a web,
// an inline or a network one.
const localPathOf = (target: string, cwd: string): string | null => {
  const ref = target.startsWith("<") ? target.slice(1, -1) : target
  if (/^(https?|data):/i.test(ref)) return null
  if (/^file:/i.test(ref)) {
    try {
      const url = new URL(ref)
      if (url.hostname !== "" && url.hostname !== "localhost") return null
      const path = fileURLToPath(url)
      return isNetworkPath(path) ? null : path
    } catch {
      return null
    }
  }
  if (isNetworkPath(ref)) return null
  const isUrl = !isDrivePath(ref) && /^[a-z][\w+.-]*:/i.test(ref)
  if (isUrl || ref.startsWith("#")) return null
  try {
    const path = decodeURIComponent(ref)
    if (isNetworkPath(path)) return null
    return isAbsolute(path) ? path : resolve(cwd, path)
  } catch {
    return null
  }
}

// The image a local file holds, as a data URL; null when it is missing, too
// large or not an image. Only a regular file is read: a FIFO or a device
// would block the bridge or never end.
const imageDataOf = (path: string): string | null => {
  const type = IMAGE_TYPES[extname(path).toLowerCase()]
  if (!type) return null
  try {
    const stats = statSync(path)
    if (!stats.isFile() || stats.size > MAX_IMAGE_BYTES) return null
    return `data:${type};base64,${readFileSync(path).toString("base64")}`
  } catch {
    return null
  }
}

// An image the reply shows or links, written in as data; one that is missing,
// too large or not an image stays as the agent wrote it.
const inlineImage = (
  whole: string,
  label: string,
  target: string,
  cwd: string,
): string => {
  const path = localPathOf(target, cwd)
  const data = path ? imageDataOf(path) : null
  return data ? `![${label}](${data})` : whole
}

// How much of a reply's tail may wait for the rest of an image, a link, a
// line or inline code.
const MAX_HELD_CHARS = 4_000

// Whether the tail of a reply from its last "[" may still become an image or
// a link; one that is complete, or cannot be one, need not wait.
const mayBecomeLink = (tail: string): boolean =>
  tail.length < MAX_HELD_CHARS &&
  !/^!?\[[^\]\n]*\]\([^)\n]*\)/.test(tail) &&
  !/^!?\[[^\]\n]*(\n|\][^(]|\]\([^)]*\n)/.test(tail)

// Where an unfinished image or link may start in the text from `from` to
// `to`; -1 when none may. A lone "!" at the end may start an image.
const unfinishedLinkAt = (all: string, from: number, to: number): number => {
  const found = all.slice(from, to).lastIndexOf("[")
  const bracket = found < 0 ? -1 : from + found
  const start =
    bracket > from && all[bracket - 1] === "!" ? bracket - 1 : bracket
  if (start >= 0 && mayBecomeLink(all.slice(start))) return start
  return to === all.length && to > from && all.endsWith("!") ? to - 1 : -1
}

// Where the run of `length` backticks that closes inline code opened before
// `from` is: CODE_IS_TEXT when the paragraph ends first, and the backticks
// are text; CODE_UNDECIDED when the rest of the reply may still close it.
const CODE_IS_TEXT = -1
const CODE_UNDECIDED = -2
const codeCloseAt = (
  all: string,
  from: number,
  length: number,
  final: boolean,
): number => {
  const ahead = /`+|\n[ \t\r]*\n/g
  ahead.lastIndex = from
  for (let match; (match = ahead.exec(all)); ) {
    if (match[0][0] === "\n") return CODE_IS_TEXT
    const end = match.index + match[0].length
    if (!final && end === all.length) return CODE_UNDECIDED
    if (match[0].length === length) return match.index
  }
  return final || all.length - from >= MAX_HELD_CHARS
    ? CODE_IS_TEXT
    : CODE_UNDECIDED
}

// Where a reply is between two of its pieces: inside the fenced code block
// `fence` opened, if any, and whether at the start of a line.
type ReplyPosition = { fence: string | null; lineStart: boolean }

const REPLY_START: ReplyPosition = { fence: null, lineStart: true }

// Code shows text as written, so an image in inline code or a fenced block is
// an example and keeps its path. Unless `final`, the tail of `all` that may
// still read differently once more arrives is returned as `rest`, with the
// position it starts at.
const inlineOutsideCode = (
  all: string,
  from: ReplyPosition,
  cwd: string,
  final: boolean,
): { text: string; rest: string; position: ReplyPosition } => {
  let { fence, lineStart } = from
  let text = ""
  let i = 0
  const holdFrom = (at: number) => ({
    text,
    rest: all.slice(at),
    position: { fence, lineStart: at === i ? lineStart : false },
  })
  while (i < all.length) {
    const newline = all.indexOf("\n", i)
    const lineEnd = newline < 0 ? all.length : newline + 1
    const line = all.slice(i, lineEnd)
    if (
      lineStart &&
      newline < 0 &&
      !final &&
      line.length < MAX_HELD_CHARS &&
      mayBeFenceLine(line, fence)
    ) {
      return holdFrom(i)
    }
    const opener = lineStart && fence === null ? FENCE_OPEN.exec(line) : null
    if (fence !== null || opener) {
      if (opener) fence = opener[1]
      else if (lineStart && fence !== null && closesFence(line, fence))
        fence = null
      text += line
      i = lineEnd
      lineStart = newline >= 0
      continue
    }
    TOKEN.lastIndex = i
    const token = TOKEN.exec(all)
    const at = token ? token.index : all.length
    const link = final ? -1 : unfinishedLinkAt(all, i, at)
    if (link >= 0) {
      text += all.slice(i, link)
      return holdFrom(link)
    }
    text += all.slice(i, at)
    if (!token) {
      i = all.length
      lineStart = false
      break
    }
    const end = at + token[0].length
    if (token[0] === "\n") {
      text += "\n"
      i = end
      lineStart = true
      continue
    }
    if (token[0][0] === "`") {
      const close =
        !final && end === all.length
          ? CODE_UNDECIDED
          : codeCloseAt(all, end, token[0].length, final)
      if (close === CODE_UNDECIDED) return holdFrom(at)
      const codeEnd = close === CODE_IS_TEXT ? end : close + token[0].length
      text += all.slice(at, codeEnd)
      i = codeEnd
      lineStart = false
      continue
    }
    text += inlineImage(token[0], token[2], token[3], cwd)
    i = end
    lineStart = false
  }
  return { text, rest: "", position: { fence, lineStart } }
}

// The reply with each local image it shows or links written in as data.
export const inlineLocalImages = (text: string, cwd: string): string =>
  inlineOutsideCode(text, REPLY_START, cwd, true).text

// Replies stream in pieces, and an image's markdown, inline code or the line
// that opens or closes a fenced block can be split between them; the piece
// that may still read differently waits for the next.
export class LocalImageStream {
  private held = ""
  private position = REPLY_START

  constructor(private cwd: string) {}

  push(text: string): string {
    const next = inlineOutsideCode(
      this.held + text,
      this.position,
      this.cwd,
      false,
    )
    this.held = next.rest
    this.position = next.position
    return next.text
  }

  flush(): string {
    const { text } = inlineOutsideCode(this.held, this.position, this.cwd, true)
    this.held = ""
    this.position = REPLY_START
    return text
  }
}
