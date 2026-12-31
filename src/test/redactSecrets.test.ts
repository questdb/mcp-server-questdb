import { describe, expect, it } from "vitest"
import {
  redactKnownSecrets,
  redactSecretVariants,
  SecretRedactionStream,
  secretVariantsOf,
} from "../redactSecrets.js"

const feed = (stream: SecretRedactionStream, chunks: readonly string[]) => {
  const emitted = chunks.map((chunk) => stream.push(chunk))
  const flushed = stream.flush()
  return { emitted, flushed, combined: emitted.join("") + flushed }
}

describe("redactSecrets", () => {
  it("computes raw and uppercase/lowercase URL-encoded variants sorted longest first", () => {
    // Given a secret containing characters that change under encodeURIComponent
    const secret = "tok+en/1="

    // When deriving variants
    const variants = secretVariantsOf(["", secret, "plain"])

    // Then raw, uppercase-hex, and lowercase-hex variants are present, longest first
    expect(variants).toEqual([
      "tok%2Ben%2F1%3D",
      "tok%2ben%2f1%3d",
      "tok+en/1=",
      "plain",
    ])
    expect(
      redactSecretVariants(
        "a=tok+en/1= b=tok%2Ben%2F1%3D c=tok%2ben%2f1%3d",
        variants,
      ),
    ).toBe("a=[redacted] b=[redacted] c=[redacted]")
    expect(redactKnownSecrets("safe", [])).toBe("safe")
  })
})

describe("SecretRedactionStream", () => {
  it("emits normal text immediately with zero holdback and passes through without secrets", () => {
    // Given streams with and without secrets
    const withSecret = new SecretRedactionStream(["secretToken123"])
    const withoutSecret = new SecretRedactionStream()

    // When pushing ordinary chunks that do not end in a secret prefix
    // Then each chunk is returned immediately with nothing left for flush
    expect(withSecret.push("hello world!")).toBe("hello world!")
    expect(withSecret.flush()).toBe("")
    expect(withoutSecret.push("secretToken123")).toBe("secretToken123")
    expect(withoutSecret.flush()).toBe("")
  })

  it.each([
    ["2 chunks", ["Bearer sec", "retToken123 done"]],
    ["3 chunks", ["Bearer se", "cretTo", "ken123 done"]],
    ["1 character at a time", [..."Bearer secretToken123 done"]],
  ])("redacts a secret split across %s", (_label, chunks) => {
    // Given a streaming redactor with a known secret
    const stream = new SecretRedactionStream(["secretToken123"])

    // When feeding the split chunks
    const { combined } = feed(stream, chunks)

    // Then the full secret is replaced and surrounding text is preserved
    expect(combined).toBe("Bearer [redacted] done")
  })

  it("redacts back-to-back secrets split across chunk boundaries", () => {
    // Given two distinct secrets appearing back-to-back across chunks
    const stream = new SecretRedactionStream(["alphaToken", "betaToken"])

    // When pushing split chunks covering both secrets consecutively
    const { combined } = feed(stream, [
      "start:",
      "alp",
      "haTokenbet",
      "aTok",
      "en:end",
    ])

    // Then both secrets are completely redacted
    expect(combined).toBe("start:[redacted][redacted]:end")
  })

  it("redacts uppercase and lowercase URL-encoded secret variants split across chunks", () => {
    // Given a secret whose URL encoding differs from its raw value
    const stream = new SecretRedactionStream(["a+b/c="])

    // When both uppercase and lowercase percent-encoded forms span chunk boundaries
    const upper = feed(stream, ["?t=a%2", "Bb%2Fc", "%3D&ok=1"])
    const lower = feed(stream, ["?t=a%2", "bb%2fc", "%3d&ok=2"])

    // Then both encoded forms are completely redacted
    expect(upper.combined).toBe("?t=[redacted]&ok=1")
    expect(lower.combined).toBe("?t=[redacted]&ok=2")
  })

  it("releases a false prefix immediately once a non-matching character arrives", () => {
    // Given a stream watching for secret123
    const stream = new SecretRedactionStream(["secret123"])

    // When a partial prefix is followed by a non-matching continuation
    const first = stream.push("prefix sec")
    const second = stream.push("ond word")
    const tail = stream.flush()

    // Then only the partial prefix was held and it releases immediately on mismatch
    expect(first).toBe("prefix ")
    expect(second).toBe("second word")
    expect(tail).toBe("")
  })

  it("handles overlapping partial prefixes and self-overlapping secrets accurately", () => {
    // Given overlapping patterns ababc and aba
    const overlapping = new SecretRedactionStream(["ababc"])
    const selfOverlapping = new SecretRedactionStream(["aba"])

    // When feeding a shifted match and a self-overlapping repeat across chunks
    const shifted = feed(overlapping, ["abab", "ab", "c!"])
    const mismatched = feed(overlapping, ["abab", "x"])
    const repeated = feed(selfOverlapping, ["aba", "ba", "ba"])

    // Then non-secret leading characters release cleanly and secrets are redacted
    expect(shifted.combined).toBe("ab[redacted]!")
    expect(mismatched.combined).toBe("ababx")
    expect(repeated.combined).toBe("[redacted]b[redacted]")
  })

  it("redacts prefix-overlapping secrets without leaking the longer secret suffix", () => {
    // Given one secret that is a strict prefix of another secret
    const stream = new SecretRedactionStream(["token", "token-extended"])

    // When the longer secret is split right after the shorter secret
    const first = stream.push("value=token")
    const second = stream.push("-extended!")

    // Then the shorter match waits for disambiguation and redacts the entire longer secret
    expect(first).toBe("value=")
    expect(second).toBe("[redacted]!")
    expect(stream.flush()).toBe("")

    // And when the stream ends after only the shorter secret, flush redacts it and resets state
    expect(stream.push("only token")).toBe("only ")
    expect(stream.flush()).toBe("[redacted]")
    expect(stream.flush()).toBe("")
    expect(stream.push("after")).toBe("after")
  })
})
