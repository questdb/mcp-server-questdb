import type {
  AgentOutboundMessage,
  AgentTurnEndMessage,
  AgentUpdateMessage,
} from "../agentProtocol.js"
import { MAX_REPLAY_BYTES } from "../wsServer.js"

const MAX_KEPT_UPDATES = 5_000
export const EXPIRED_REPLY =
  "The reply expired while the Console was disconnected. Please retry."
export const INCOMPLETE_REPLY =
  "The reply was too large to restore after reconnecting. Please retry."

type NumberedMessage = Exclude<
  AgentOutboundMessage,
  { type: "agent_status" | "agent_question" }
>

type Frame<M = NumberedMessage> = {
  msg: M & { seq: number }
  bytes: number
  // Whether it was written to a socket. Only then can the console have it.
  written: boolean
}

type Part = Frame<AgentUpdateMessage>

const isPartOfReply = (frame: Frame): frame is Part =>
  frame.msg.type === "agent_update" && frame.msg.update.kind !== "dispatched"

const isEnd = (frame: Frame): frame is Frame<AgentTurnEndMessage> =>
  frame.msg.type === "agent_turn_end"

const withFailedEnd = (frame: Frame, error: string): Frame => {
  if (!isEnd(frame)) return frame
  const { result } = frame.msg
  return result.outcome === "failed" || result.stopReason === "cancelled"
    ? frame
    : { ...frame, msg: { ...frame.msg, result: { outcome: "failed", error } } }
}

// The kept parts of one reply, oldest first. The written ones come before the
// others: a frame that could not be written waits for the next connection with
// all that follow.
class Reply {
  parts: Part[] = []
  bytes = 0

  add(part: Part): void {
    this.parts.push(part)
    this.bytes += part.bytes
  }

  removeOldest(): void {
    this.bytes -= this.parts.shift()?.bytes ?? 0
  }
}

type Measure = (reply: Reply) => number
const updatesOf: Measure = ({ parts }) => parts.length
const bytesOf: Measure = ({ bytes }) => bytes

// The frames that a reconnect cannot rebuild, until the console is known to
// have them. Writing one to a socket does not tell: the console's end can be
// closed already.
export class KeptFrames {
  private lastSeq = 0
  private replies = new Map<string, Reply>()
  // The other frames are few, small and always kept: whether the agent got a
  // message, how a turn ended and which question was closed.
  private others: Frame[] = []
  // The last part given up of a reply, by turn ID. The console can still have
  // it if it was written.
  private givenUp = new Map<string, number>()

  constructor(private readonly maxBytes = MAX_REPLAY_BYTES) {}

  // In the order they were added.
  all(): readonly Frame[] {
    const parts = [...this.replies.values()].flatMap((reply) => reply.parts)
    return [...parts, ...this.others].sort((a, b) => a.msg.seq - b.msg.seq)
  }

  add(msg: NumberedMessage): Frame {
    const numbered = { ...msg, seq: ++this.lastSeq }
    const frame: Frame = {
      msg: numbered,
      bytes: Buffer.byteLength(JSON.stringify(numbered)),
      written: false,
    }
    if (isPartOfReply(frame)) this.addPart(frame)
    else this.others.push(frame)
    return frame
  }

  // For a message about delivery that was not written.
  remove(frame: Frame): void {
    this.others = this.others.filter((other) => other !== frame)
  }

  // Over the limit, the largest reply gives up its oldest parts, so a small one
  // never pays for it. Once that part was never written, no console can have
  // it, and the reply is lost. Returns the turns of lost replies.
  fit(): Set<string> {
    const lost = new Set<string>()
    for (;;) {
      const replies = [...this.replies.values()]
      const measure = this.measureOver(replies)
      if (!measure) return lost
      const largest = replies.reduce((a, b) =>
        measure(b) > measure(a) ? b : a,
      )
      const [{ msg, written }] = largest.parts
      this.givenUp.set(msg.turnId, msg.seq)
      largest.removeOldest()
      if (!written) lost.add(msg.turnId)
      if (!written || largest.parts.length === 0)
        this.replies.delete(msg.turnId)
    }
  }

  // Notes what has been sent so far. Call the result once the console is known
  // to have handled that.
  mark(): () => void {
    const seq = this.lastSeq
    return () => this.confirm(seq)
  }

  hasEnd(turnId: string): boolean {
    return this.others.some(
      (frame) => isEnd(frame) && frame.msg.turnId === turnId,
    )
  }

  // Leaves what the returning console has to be sent, given the last frame it
  // handled, or undefined if it does not say. Returns the turns whose replies
  // it would get with a gap, and ends them as incomplete.
  leaveMissing(lastSeq: number | undefined): Set<string> {
    if (lastSeq !== undefined) this.confirm(lastSeq)
    const incomplete = new Set(this.givenUp.keys())
    if (lastSeq === undefined)
      for (const [turnId, { parts }] of this.replies)
        if (parts[0].written) incomplete.add(turnId)
    this.givenUp.clear()
    for (const turnId of incomplete) this.replies.delete(turnId)
    this.others = this.others.map((frame) =>
      isEnd(frame) && incomplete.has(frame.msg.turnId)
        ? withFailedEnd(frame, INCOMPLETE_REPLY)
        : frame,
    )
    return incomplete
  }

  // The console stayed away for too long: no reply is restored any more.
  expire(): void {
    this.givenUp.clear()
    this.replies.clear()
    this.others = this.others.map((frame) =>
      withFailedEnd(frame, EXPIRED_REPLY),
    )
  }

  clear(): void {
    this.givenUp.clear()
    this.replies.clear()
    this.others = []
  }

  // What the replies together have too much of, if anything.
  private measureOver(replies: Reply[]): Measure | null {
    const sum = (measure: Measure) =>
      replies.reduce((total, reply) => total + measure(reply), 0)
    if (sum(updatesOf) > MAX_KEPT_UPDATES) return updatesOf
    return sum(bytesOf) > this.maxBytes ? bytesOf : null
  }

  private addPart(part: Part): void {
    const { turnId } = part.msg
    const reply = this.replies.get(turnId) ?? new Reply()
    reply.add(part)
    this.replies.set(turnId, reply)
  }

  private confirm(seq: number): void {
    const parts = [...this.replies.values()].flatMap((reply) => reply.parts)
    this.replies.clear()
    for (const part of parts) if (part.msg.seq > seq) this.addPart(part)
    this.others = this.others.filter(({ msg }) => msg.seq > seq)
    for (const [turnId, last] of this.givenUp)
      if (last <= seq) this.givenUp.delete(turnId)
  }
}
