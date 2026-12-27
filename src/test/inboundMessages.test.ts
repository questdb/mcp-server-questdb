import { describe, expect, it } from "vitest"
import { parseInboundAgentMessage } from "../agent/inboundMessages.js"
import { MCP_BRIDGE_VERSION } from "../protocolVersion.js"

describe("parseInboundAgentMessage", () => {
  it("takes a few images in a prompt, and rejects others", () => {
    const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
    const promptWith = (...blocks: unknown[]) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: [{ type: "text", text: "hi" }, ...blocks],
      })
    expect(promptWith(image)).not.toBeNull()
    expect(promptWith({ ...image, mimeType: "image/svg+xml" })).toBeNull()
    expect(promptWith({ ...image, data: "not base64!" })).toBeNull()
    expect(promptWith(image, image, image, image, image)).toBeNull()
  })

  it("takes text and images up to their limits, and nothing past them", () => {
    const promptWith = (...blocks: unknown[]) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_prompt",
        conversationId: "c1",
        turnId: "t1",
        prompt: blocks,
      })
    const text = (length: number) => ({
      type: "text",
      text: "x".repeat(length),
    })
    const image = (length: number) => ({
      type: "image",
      mimeType: "image/png",
      data: "A".repeat(length),
    })
    expect(promptWith(text(600_000), text(400_000))).not.toBeNull()
    expect(promptWith(text(600_000), text(400_001))).toBeNull()
    expect(promptWith(text(1), image(7_000_000))).not.toBeNull()
    expect(promptWith(text(1), image(7_000_001))).toBeNull()
  })

  it("takes long answers to a question, up to a million characters in all", () => {
    const answerWith = (answers: Record<string, string | string[]>) =>
      parseInboundAgentMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_question_answer",
        requestId: "r1",
        answers,
      })
    const fields = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [`f${i}`, "a"]),
      )
    expect(answerWith({ note: "x".repeat(10_001) })).not.toBeNull()
    expect(answerWith({ note: "x".repeat(1_000_000) })).not.toBeNull()
    expect(
      answerWith({ a: "x".repeat(600_000), b: ["y".repeat(400_001)] }),
    ).toBeNull()
    expect(answerWith(fields(50))).not.toBeNull()
    expect(answerWith(fields(51))).toBeNull()
  })
})
