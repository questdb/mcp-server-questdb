const REDACTED = "[redacted]"

export const secretVariantsOf = (secrets: readonly string[]): string[] => {
  const variants = new Set<string>()
  for (const raw of secrets) {
    if (!raw) continue
    variants.add(raw)
    const encoded = encodeURIComponent(raw)
    if (encoded !== raw) {
      variants.add(encoded)
      variants.add(encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()))
    }
  }
  return [...variants].sort((a, b) => b.length - a.length)
}

export const redactSecretVariants = (
  text: string,
  variants: readonly string[],
): string => {
  if (!text || variants.length === 0) return text
  let redacted = text
  for (const variant of variants) {
    if (redacted.includes(variant)) {
      redacted = redacted.replaceAll(variant, REDACTED)
    }
  }
  return redacted
}

export const redactKnownSecrets = (
  text: string,
  secrets?: readonly string[],
): string => {
  if (!text || !secrets || secrets.length === 0) return text
  return redactSecretVariants(text, secretVariantsOf(secrets))
}

export class SecretRedactionStream {
  private readonly variants: string[]
  private readonly maxLength: number
  private pending = ""

  constructor(secrets?: readonly string[]) {
    this.variants = secrets ? secretVariantsOf(secrets) : []
    this.maxLength = this.variants[0]?.length ?? 0
  }

  push(chunk: string): string {
    if (!chunk || this.variants.length === 0) return chunk
    const buffer = this.pending + chunk
    const hasMatch = this.variants.some((variant) => buffer.includes(variant))
    if (!hasMatch) {
      const holdFrom = this.strictPrefixStart(
        buffer,
        Math.max(0, buffer.length - (this.maxLength - 1)),
      )
      if (holdFrom < 0) {
        this.pending = ""
        return buffer
      }
      this.pending = buffer.slice(holdFrom)
      return buffer.slice(0, holdFrom)
    }

    let output = ""
    let copyStart = 0
    let i = 0
    while (i < buffer.length) {
      if (
        buffer.length - i < this.maxLength &&
        this.isStrictPrefixAt(buffer, i)
      ) {
        output += buffer.slice(copyStart, i)
        this.pending = buffer.slice(i)
        return output
      }
      const match = this.matchAt(buffer, i)
      if (match !== null) {
        output += buffer.slice(copyStart, i) + REDACTED
        i += match.length
        copyStart = i
      } else {
        i += 1
      }
    }
    this.pending = ""
    return output + buffer.slice(copyStart)
  }

  flush(): string {
    if (!this.pending) return ""
    const remaining = this.pending
    this.pending = ""
    return redactSecretVariants(remaining, this.variants)
  }

  private isStrictPrefixAt(text: string, index: number): boolean {
    const tail = text.slice(index)
    for (const variant of this.variants) {
      if (variant.length <= tail.length) break
      if (variant.startsWith(tail)) return true
    }
    return false
  }

  private strictPrefixStart(text: string, from: number): number {
    for (let i = from; i < text.length; i += 1) {
      if (this.isStrictPrefixAt(text, i)) return i
    }
    return -1
  }

  private matchAt(text: string, index: number): string | null {
    for (const variant of this.variants) {
      if (text.startsWith(variant, index)) return variant
    }
    return null
  }
}
