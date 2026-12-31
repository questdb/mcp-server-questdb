import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs"
import { tmpdir } from "node:os"
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path"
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
// Per-turn limits keep repeated local images from bloating memory or frames.
const MAX_TURN_INLINE_IMAGES = 16
const MAX_TURN_INLINE_IMAGE_BYTES = 16 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

type LocalImageLimits = {
  maxImages?: number
  maxBytes?: number
}

type ImageBudget = {
  remainingImages: number
  remainingBytes: number
}

const createImageBudget = (limits?: LocalImageLimits): ImageBudget => ({
  remainingImages: Math.max(0, limits?.maxImages ?? MAX_TURN_INLINE_IMAGES),
  remainingBytes: Math.max(0, limits?.maxBytes ?? MAX_TURN_INLINE_IMAGE_BYTES),
})

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const GIF87A_MAGIC = Buffer.from("GIF87a", "ascii")
const GIF89A_MAGIC = Buffer.from("GIF89a", "ascii")
const RIFF_MAGIC = Buffer.from("RIFF", "ascii")
const WEBP_MAGIC = Buffer.from("WEBP", "ascii")

// What a reply's text is read as: an explicit markdown image, a run of
// backticks that may open or close inline code, or a line end.
const TOKEN =
  /!\[([^[\]\n]*)\]\([ \t]*(<[^>\n]+>|[^<)\s][^)\s]*)([ \t]+"[^"\n]*")?[ \t]*\)|`+|\n/g

const COMPLETE_IMAGE_AT_START =
  /^!\[[^[\]\n]*\]\([ \t]*(?:<[^>\n]+>|[^<)\s][^)\s]*)(?:[ \t]+"[^"\n]*")?[ \t]*\)/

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

type LocalTarget = {
  path: string
  relativeToCwd: boolean
}

// The file `ref` names, decoded; null when it is not one on this machine.
// Throws when `ref` cannot be decoded.
const targetOf = (ref: string, cwd: string): LocalTarget | null => {
  if (/^file:/i.test(ref)) {
    const url = new URL(ref)
    if (url.hostname !== "" && url.hostname !== "localhost") return null
    const path = fileURLToPath(url)
    return isNetworkPath(path) ? null : { path, relativeToCwd: false }
  }
  if (isNetworkPath(ref)) return null
  const isUrl = !isDrivePath(ref) && /^[a-z][\w+.-]*:/i.test(ref)
  if (isUrl || ref.startsWith("#")) return null
  const path = decodeURIComponent(ref)
  if (isNetworkPath(path)) return null
  return isAbsolute(path)
    ? { path, relativeToCwd: false }
    : { path: resolve(cwd, path), relativeToCwd: true }
}

// The files a markdown image may mean on this machine; none for a web, an
// inline or a network one. An agent may encode a name, or only its spaces, or
// write it as it is, so the decoded name comes first, then the written.
const localTargetsOf = (target: string, cwd: string): LocalTarget[] => {
  const ref = target.startsWith("<") ? target.slice(1, -1) : target
  const decodable = ref.replace(/%(?![\da-f]{2})/gi, "%25")
  const asWritten = ref.replaceAll("%", "%25")
  const targets: LocalTarget[] = []
  for (const encoded of new Set([decodable, asWritten])) {
    try {
      const found = targetOf(encoded, cwd)
      if (!found) return []
      targets.push(found)
    } catch {
      // It cannot be decoded.
    }
  }
  return targets
}

const canonicalRoot = (dir: string): string | null => {
  if (!dir) return null
  try {
    return realpathSync(dir)
  } catch {
    return null
  }
}

const isWithinRoot = (candidate: string, root: string): boolean => {
  const rel = relative(root, candidate)
  if (rel === "") return true
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const allowedRootsFor = (cwd: string, relativeToCwd: boolean): string[] => {
  const roots: string[] = []
  const addRoot = (dir: string) => {
    const canonical = canonicalRoot(dir)
    if (canonical && !roots.includes(canonical)) roots.push(canonical)
  }
  addRoot(cwd)
  if (!relativeToCwd) {
    addRoot(tmpdir())
    if (process.platform !== "win32") addRoot("/tmp")
  }
  return roots
}

const readBounded = (fd: number, maxBytes: number): Buffer | null => {
  const chunks: Buffer[] = []
  let total = 0
  const limit = maxBytes + 1
  while (total < limit) {
    const want = Math.min(READ_CHUNK_BYTES, limit - total)
    const chunk = Buffer.allocUnsafe(want)
    const bytesRead = readSync(fd, chunk, 0, want, total)
    if (bytesRead <= 0) break
    total += bytesRead
    if (total > maxBytes) return null
    chunks.push(bytesRead === want ? chunk : chunk.subarray(0, bytesRead))
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
}

const matchesImageMagic = (type: string, bytes: Buffer): boolean => {
  switch (type) {
    case "image/png":
      return bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC)
    case "image/jpeg":
      return (
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff
      )
    case "image/gif":
      return (
        bytes.length >= 6 &&
        (bytes.subarray(0, 6).equals(GIF87A_MAGIC) ||
          bytes.subarray(0, 6).equals(GIF89A_MAGIC))
      )
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).equals(RIFF_MAGIC) &&
        bytes.subarray(8, 12).equals(WEBP_MAGIC)
      )
    default:
      return false
  }
}

// A decoded name can hold a NUL, which no file has in its name.
const isMissingFileError = (err: unknown): boolean =>
  ["ENOENT", "ENOTDIR", "ERR_INVALID_ARG_VALUE"].includes(
    (err as NodeJS.ErrnoException).code ?? "",
  )

type ImageData = { dataUrl: string; bytes: number }

// The image a local file holds, as a data URL; null when it is outside the
// allowed roots, a symlink, too large, or its bytes do not match its declared
// image type. Only a regular file is read via a bounded fd read.
const imageDataOf = (
  target: LocalTarget,
  cwd: string,
  maxBytes: number,
): ImageData | "missing" | null => {
  const { path, relativeToCwd } = target
  if (maxBytes <= 0 || /[\\/]$/.test(path)) return null
  const type = IMAGE_TYPES[extname(path).toLowerCase()]
  if (!type) return null
  const roots = allowedRootsFor(cwd, relativeToCwd)
  if (roots.length === 0) return null
  let fd: number | null = null
  try {
    const canonicalParent = realpathSync(dirname(path))
    if (!roots.some((root) => isWithinRoot(canonicalParent, root))) return null
    const canonicalPath = join(canonicalParent, basename(path))
    const lstat = lstatSync(canonicalPath, { bigint: true })
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null
    fd = openSync(canonicalPath, OPEN_FLAGS)
    const stats = fstatSync(fd, { bigint: true })
    if (
      !stats.isFile() ||
      stats.dev !== lstat.dev ||
      stats.ino !== lstat.ino ||
      stats.size > BigInt(maxBytes) ||
      realpathSync(canonicalPath) !== canonicalPath
    ) {
      return null
    }
    const bytes = readBounded(fd, maxBytes)
    if (!bytes || !matchesImageMagic(type, bytes)) return null
    return {
      dataUrl: `data:${type};base64,${bytes.toString("base64")}`,
      bytes: bytes.length,
    }
  } catch (err) {
    return isMissingFileError(err) ? "missing" : null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

// The image of the first target that is there, even if it can't be shown.
const firstImageOf = (
  targets: LocalTarget[],
  cwd: string,
  maxBytes: number,
): ImageData | null => {
  for (const target of targets) {
    const image = imageDataOf(target, cwd, maxBytes)
    if (image !== "missing") return image
  }
  return null
}

// An image the reply shows, written in as data; one that is outside allowed
// roots, missing, too large, over the turn budget, or not an image stays as
// the agent wrote it.
const inlineImage = (
  whole: string,
  label: string,
  target: string,
  cwd: string,
  budget: ImageBudget,
): string => {
  if (budget.remainingImages <= 0 || budget.remainingBytes <= 0) return whole
  const maxBytes = Math.min(MAX_IMAGE_BYTES, budget.remainingBytes)
  const image = firstImageOf(localTargetsOf(target, cwd), cwd, maxBytes)
  if (!image) return whole
  budget.remainingImages -= 1
  budget.remainingBytes -= image.bytes
  return `![${label}](${image.dataUrl})`
}

// How much of a reply's tail may stay undecided until the rest of an image, a
// line or inline code arrives.
const MAX_HELD_CHARS = 4_000

// Whether the tail of a reply from its last "![" may still become an image;
// one that is complete, or cannot be one, need not wait.
const mayBecomeImage = (tail: string): boolean => {
  if (tail.length >= MAX_HELD_CHARS || !tail.startsWith("![")) return false
  if (COMPLETE_IMAGE_AT_START.test(tail)) return false
  if (tail.includes("\n")) return false
  const closeBracket = tail.indexOf("]")
  if (closeBracket < 0) return !tail.slice(2).includes("[")
  if (tail.slice(2, closeBracket).includes("[")) return false
  if (closeBracket === tail.length - 1) return true
  if (tail[closeBracket + 1] !== "(") return false
  let i = closeBracket + 2
  while (i < tail.length && (tail[i] === " " || tail[i] === "\t")) i++
  if (i === tail.length) return true
  if (tail[i] === "<") {
    const closeAngle = tail.indexOf(">", i + 1)
    if (closeAngle < 0) return true
    if (closeAngle === i + 1) return false
    i = closeAngle + 1
  } else {
    const start = i
    while (
      i < tail.length &&
      tail[i] !== ")" &&
      tail[i] !== " " &&
      tail[i] !== "\t"
    ) {
      i++
    }
    if (i === start) return false
    if (i === tail.length) return true
    if (tail[i] === ")") return false
  }
  const beforeTitle = i
  while (i < tail.length && (tail[i] === " " || tail[i] === "\t")) i++
  if (i === tail.length) return true
  if (tail[i] === '"' && i > beforeTitle) {
    const closeQuote = tail.indexOf('"', i + 1)
    if (closeQuote < 0) return true
    i = closeQuote + 1
    while (i < tail.length && (tail[i] === " " || tail[i] === "\t")) i++
    return i === tail.length
  }
  return false
}

// Where an unfinished image may start in the text from `from` to `to`; -1
// when none may. A lone "!" at the end may start an image.
const unfinishedImageAt = (all: string, from: number, to: number): number => {
  const found = all.slice(from, to).lastIndexOf("![")
  const start = found < 0 ? -1 : from + found
  if (start >= 0 && mayBecomeImage(all.slice(start))) return start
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
  budget: ImageBudget,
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
    const image = final ? -1 : unfinishedImageAt(all, i, at)
    if (image >= 0) {
      text += all.slice(i, image)
      return holdFrom(image)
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
    text += inlineImage(token[0], token[1], token[2], cwd, budget)
    i = end
    lineStart = false
  }
  return { text, rest: "", position: { fence, lineStart } }
}

// The reply with each local image it shows written in as data.
export const inlineLocalImages = (
  text: string,
  cwd: string,
  limits?: LocalImageLimits,
): string =>
  inlineOutsideCode(text, REPLY_START, cwd, createImageBudget(limits), true)
    .text

// An image that is complete, or may still become one, up to its path.
const POSSIBLE_IMAGE = /!\[[^\]\n]*(\]?$|\]\()/

// Replies stream in pieces, and an image's markdown, inline code or the line
// that opens or closes a fenced block can be split between them. The piece
// that may still read differently is read again with the next. Only an image
// in it waits: all other text goes out as written, however it reads.
export class LocalImageStream {
  private undecided = ""
  // How much of the undecided text is out already.
  private sent = 0
  private position = REPLY_START
  private budget: ImageBudget

  constructor(
    private cwd: string,
    limits?: LocalImageLimits,
  ) {
    this.budget = createImageBudget(limits)
  }

  private read(added: string, final: boolean): string {
    const { text, rest, position } = inlineOutsideCode(
      this.undecided + added,
      this.position,
      this.cwd,
      this.budget,
      final,
    )
    const image = rest.search(POSSIBLE_IMAGE)
    const ready = text + (image < 0 ? rest : rest.slice(0, image))
    const unsent = ready.slice(this.sent)
    this.sent = Math.max(this.sent, ready.length) - text.length
    this.undecided = rest
    this.position = position
    return unsent
  }

  push(text: string): string {
    return this.read(text, false)
  }

  // The image that waited, as far as it came. The next piece starts a new
  // message, or a new line of this one when `messageGoesOn`.
  flush(messageGoesOn = false): string {
    const text = this.read("", true)
    this.position = {
      ...REPLY_START,
      fence: messageGoesOn ? this.position.fence : null,
    }
    return text
  }
}
