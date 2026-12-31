import { describe, expect, it } from "vitest"
import { INCOMPLETE_REPLY, KeptFrames } from "../agent/keptFrames.js"

const ids = (turnId: string) => ({
  v: "0.6.0",
  conversationId: `chat-${turnId}`,
  turnId,
})

// Sends parts of a reply as the chat does, until one costs a reply. Returns
// the turns of lost replies.
const send = (
  kept: KeptFrames,
  turnId: string,
  count: number,
  written: boolean,
  text = "x",
): string[] => {
  for (let i = 0; i < count; i++) {
    const frame = kept.add({
      ...ids(turnId),
      type: "agent_update",
      update: { kind: "message_chunk", messageId: null, text },
    })
    frame.written = written
    const lost = kept.fit()
    if (lost.size > 0) return [...lost]
  }
  return []
}

const end = (kept: KeptFrames, turnId: string, written: boolean) => {
  const result = {
    outcome: "completed",
    stopReason: "end_turn",
    usage: null,
  } as const
  const frame = kept.add({ ...ids(turnId), type: "agent_turn_end", result })
  frame.written = written
}

const partsOf = (kept: KeptFrames, turnId: string) =>
  kept
    .all()
    .filter(({ msg }) => msg.type === "agent_update" && msg.turnId === turnId)
    .length

const endsOf = (kept: KeptFrames) =>
  kept
    .all()
    .flatMap(({ msg }) =>
      msg.type === "agent_turn_end" ? [[msg.turnId, msg.result]] : [],
    )

const INCOMPLETE = { outcome: "failed", error: INCOMPLETE_REPLY }
const COMPLETED = { outcome: "completed", stopReason: "end_turn", usage: null }

describe("KeptFrames at the limit of 5,000 updates", () => {
  // The small reply has 5 parts written before the large one, and 100 after.
  it.each(
    [true, false].flatMap((isFinished) =>
      [true, false].flatMap((isAttached) => [
        { isFinished, isAttached, has: "all of it", large: 0, small: 100 },
        { isFinished, isAttached, has: "none of it", large: 1, small: 102 },
      ]),
    ),
  )(
    "makes room for a small reply after a large one that was written, for a console that has $has (finished: $isFinished, attached: $isAttached)",
    ({ isFinished, isAttached, large, small }) => {
      // Given
      const kept = new KeptFrames()
      expect(send(kept, "small", 5, true)).toEqual([])
      expect(send(kept, "large", 5_200, true)).toEqual([])
      if (isFinished) end(kept, "large", true)

      // When the small reply goes on, and the console comes back
      const lost = send(kept, "small", 100, isAttached)
      const incomplete = kept.leaveMissing(
        large ? 3 : 5_205 + (isFinished ? 1 : 0),
      )

      // Then only the large one can be incomplete
      expect(lost).toEqual([])
      expect([...incomplete]).toEqual(large ? ["large"] : [])
      expect(partsOf(kept, "small")).toBe(small)
      expect(partsOf(kept, "large")).toBe(0)
      expect(endsOf(kept)).toEqual(
        large && isFinished ? [["large", INCOMPLETE]] : [],
      )
    },
  )

  it.each([
    { flood: "written", sender: "large" },
    { flood: "not written", sender: "large" },
    { flood: "not written, and finished", sender: "small" },
  ])(
    "leaves a finished small reply whole when a large one is $flood, and $sender sends",
    ({ flood, sender }) => {
      // Given a small reply, of which the console missed a part
      const isWritten = flood === "written"
      const kept = new KeptFrames()
      send(kept, "small", 10, true)
      if (sender === "large") end(kept, "small", true)

      // When a large one goes over the limit
      const lost = send(kept, "large", 4_990, isWritten)
      expect(lost).toEqual([])
      if (sender === "small") end(kept, "large", false)
      const lostNow = send(kept, sender, 1, isWritten)
      const incomplete = kept.leaveMissing(4)

      // Then only that one pays
      expect(lostNow).toEqual(isWritten ? [] : ["large"])
      expect([...incomplete]).toEqual(["large"])
      expect(partsOf(kept, "large")).toBe(0)
      expect(partsOf(kept, "small")).toBe(sender === "small" ? 7 : 6)
      expect(endsOf(kept)).toEqual(
        sender === "small" ? [["large", INCOMPLETE]] : [["small", COMPLETED]],
      )
    },
  )

  it.each([
    { written: 5_200, unwritten: 5_000, isLost: false },
    { written: 5_200, unwritten: 5_001, isLost: true },
    { written: 0, unwritten: 5_001, isLost: true },
  ])(
    "gives up a reply's own written parts before the others ($written written, $unwritten not)",
    ({ written, unwritten, isLost }) => {
      // Given
      const kept = new KeptFrames()
      send(kept, "large", written, true)

      // When
      const lost = send(kept, "large", unwritten, false)

      // Then a console that has the written parts gets all others, or none
      expect(lost).toEqual(isLost ? ["large"] : [])
      expect([...kept.leaveMissing(written)]).toEqual(isLost ? ["large"] : [])
      expect(partsOf(kept, "large")).toBe(isLost ? 0 : unwritten)
    },
  )

  it("shares the cost among large written replies of the same size", () => {
    // Given
    const kept = new KeptFrames()
    send(kept, "a", 2_000, true)
    send(kept, "b", 2_000, true)
    send(kept, "small", 1_000, true)

    // When
    const lost = send(kept, "c", 1_200, false)

    // Then
    expect(lost).toEqual([])
    expect(
      ["a", "b", "c", "small"].map((turnId) => partsOf(kept, turnId)),
    ).toEqual([1_400, 1_400, 1_200, 1_000])
    expect([...kept.leaveMissing(5_000)]).toEqual([])
    expect(partsOf(kept, "c")).toBe(1_200)
  })

  it("loses only one of two unwritten replies of the same size", () => {
    // Given
    const kept = new KeptFrames()
    send(kept, "a", 2_500, false)
    send(kept, "b", 2_500, false)

    // When
    const lost = send(kept, "small", 1, false)

    // Then
    expect(lost).toEqual(["a"])
    expect([...kept.leaveMissing(0)]).toEqual(["a"])
    expect(partsOf(kept, "b")).toBe(2_500)
    expect(partsOf(kept, "small")).toBe(1)
  })

  it.each([
    { over: "bytes", many: 100, pays: "image" },
    { over: "updates", many: 4_999, pays: "many" },
  ])("lets the reply with the most $over pay", ({ many, pays }) => {
    // Given many small parts, and a few large ones
    const kept = new KeptFrames(5_000_000)
    const image = "i".repeat(1_000_000)
    send(kept, "many", many, true)
    send(kept, "image", 1, true, image)

    // When
    if (pays === "image") send(kept, "image", 4, true, image)
    else send(kept, "many", 1, true)

    // Then
    const total = partsOf(kept, "many") + partsOf(kept, "image")
    expect(total).toBe(pays === "image" ? many + 4 : 5_000)
    expect(partsOf(kept, "image")).toBe(pays === "image" ? 4 : 1)
    expect([...kept.leaveMissing(0)]).toEqual([pays])
  })
})

describe("KeptFrames after the grace period", () => {
  it("keeps that a question was closed when the replies expire", () => {
    // Given
    const kept = new KeptFrames()
    kept.add({ v: "0.6.0", type: "agent_question_closed", requestId: "q1" })

    // When
    kept.expire()

    // Then
    expect(kept.all()).toMatchObject([{ msg: { requestId: "q1" } }])
  })
})
