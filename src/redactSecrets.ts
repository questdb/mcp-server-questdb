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
      redacted = redacted.replaceAll(variant, "[redacted]")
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
