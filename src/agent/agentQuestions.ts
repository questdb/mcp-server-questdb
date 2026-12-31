import type * as acp from "@agentclientprotocol/sdk"
import {
  answerValues,
  numericAnswer,
  type AgentQuestionField,
  type AgentQuestionOption,
} from "../agentProtocol.js"

// Agents ask the user questions through ACP form elicitation: a message and a
// flat JSON Schema of fields. The console shows each field as a choice or a
// text box; booleans become a Yes/No choice and numbers a text box, and the
// answers are turned back into the types the schema asked for.
//
// Agents also offer the user's own answer to a choice as a text field right
// after it, using specific optional fields: Claude Code's
// `question_0_custom`, Codex's `question_0_note`. The console shows it as the
// choice's "Type your own answer" row. Codex also adds a "None of the above"
// option that only says the note is the answer; that row replaces it, and the
// bridge picks it when the user types their own answer.

type TitledOption = {
  const: string
  title: string
  description?: string | null
}

type PropertySchema = acp.ElicitationPropertySchema & {
  title?: string | null
  description?: string | null
  enum?: string[] | null
  oneOf?: TitledOption[] | null
  items?: { enum?: string[] | null; anyOf?: TitledOption[] | null }
}

const YES = "true"
const NO = "false"
const NONE_OF_THE_ABOVE = "None of the above"

type Pairing = {
  // The choice's own-answer field, by choice id.
  otherOf: Map<string, string>
  // Options that only stand for "my own answer", by choice id.
  noneOf: Map<string, string>
}

const propertiesOf = (schema: acp.ElicitationSchema) =>
  Object.entries(schema.properties ?? {}) as [string, PropertySchema][]

const optionsOf = (
  titled: TitledOption[] | null | undefined,
  plain: string[] | null | undefined,
): AgentQuestionOption[] | null => {
  if (titled?.length) {
    return titled.map((option) => ({
      value: option.const,
      label: option.title,
      description: option.description ?? null,
    }))
  }
  if (plain?.length) {
    return plain.map((value) => ({ value, label: value, description: null }))
  }
  return null
}

const isChoice = (property: PropertySchema): boolean =>
  (property.type === "string" &&
    !!(property.oneOf?.length || property.enum?.length)) ||
  (property.type === "array" &&
    !!(property.items?.anyOf?.length || property.items?.enum?.length))

const isPlainText = (property: PropertySchema): boolean =>
  property.type === "string" &&
  !property.oneOf?.length &&
  !property.enum?.length

const pairingOf = (schema: acp.ElicitationSchema): Pairing => {
  const pairing: Pairing = { otherOf: new Map(), noneOf: new Map() }
  const properties = propertiesOf(schema)
  properties.forEach(([id, property], index) => {
    const next = properties[index + 1]
    if (!next || !isChoice(property) || !isPlainText(next[1])) return
    const [otherId] = next
    if (schema.required?.includes(otherId)) return
    const none = property.oneOf?.find(
      (option) => option.const === NONE_OF_THE_ABOVE,
    )
    // Pairing lets the user send only the text. A required choice still
    // needs an option the bridge can supply for that answer.
    if (schema.required?.includes(id) && !none) return
    if (otherId !== `${id}_custom` && !(otherId === `${id}_note` && none))
      return
    pairing.otherOf.set(id, otherId)
    if (none) pairing.noneOf.set(id, none.const)
  })
  return pairing
}

const fieldOf = (
  id: string,
  property: PropertySchema,
  required: boolean,
  pairing: Pairing,
): AgentQuestionField | null => {
  const title = property.title ?? null
  const prompt = property.description ?? null
  const otherFieldId = pairing.otherOf.get(id) ?? null
  const none = pairing.noneOf.get(id)
  const choice = (options: AgentQuestionOption[], multiple: boolean) =>
    ({
      id,
      kind: "choice",
      title,
      prompt,
      options: options.filter((option) => option.value !== none),
      multiple,
      required,
      otherFieldId,
    }) satisfies AgentQuestionField
  switch (property.type) {
    case "string": {
      const options = optionsOf(property.oneOf, property.enum)
      return options
        ? choice(options, false)
        : { id, kind: "text", title, prompt, required }
    }
    case "array": {
      const options = optionsOf(property.items?.anyOf, property.items?.enum)
      return options ? choice(options, true) : null
    }
    case "boolean":
      return choice(
        [
          { value: YES, label: "Yes", description: null },
          { value: NO, label: "No", description: null },
        ],
        false,
      )
    case "number":
    case "integer":
      return {
        id,
        kind: "text",
        numericType: property.type,
        title,
        prompt,
        required,
      }
    default:
      return null
  }
}

// The fields the console shows for a form, or null for a form it cannot show
// (no fields, or a field type it does not know), which the agent is told was
// cancelled.
export const questionFieldsOf = (
  schema: acp.ElicitationSchema,
): AgentQuestionField[] | null => {
  const required = new Set(schema.required ?? [])
  const pairing = pairingOf(schema)
  const ownAnswerFields = new Set(pairing.otherOf.values())
  const fields: AgentQuestionField[] = []
  for (const [id, property] of propertiesOf(schema)) {
    if (ownAnswerFields.has(id)) continue
    const field = fieldOf(id, property, required.has(id), pairing)
    if (!field) return null
    fields.push(field)
  }
  return fields.length > 0 ? fields : null
}

// The user's answers as the form's content. Fields left empty are left out.
export const elicitationContentOf = (
  schema: acp.ElicitationSchema,
  answers: Record<string, string | string[]>,
): Record<string, acp.ElicitationContentValue> => {
  // Build in a Map so field IDs matching Object.prototype keys (such as
  // "constructor", "toString", or "__proto__") never collide with inherited
  // properties or the __proto__ setter.
  const content = new Map<string, acp.ElicitationContentValue>()
  for (const [id, property] of propertiesOf(schema)) {
    const values = answerValues(answers, id, isChoice(property))
    if (!values.length) continue
    switch (property.type) {
      case "array":
        content.set(id, values)
        break
      case "boolean": {
        const text = values[0].trim()
        if (text === YES || text === NO) content.set(id, text === YES)
        break
      }
      case "number":
      case "integer": {
        const number = numericAnswer(property.type, values[0])
        if (number !== null) content.set(id, number)
        break
      }
      default:
        content.set(id, values[0])
    }
  }
  // An own answer to a choice whose agent marks it with an option of its own.
  const pairing = pairingOf(schema)
  for (const [choiceId, none] of pairing.noneOf) {
    const otherId = pairing.otherOf.get(choiceId)
    if (otherId && content.has(otherId) && !content.has(choiceId)) {
      content.set(choiceId, none)
    }
  }
  return Object.fromEntries(content)
}

// What the agent reads for each question the user skipped, where a skip has to
// be sent as an answer.
export const SKIPPED_ANSWER =
  "The user skipped this question without answering."

// A skip written as an answer: the skip in every free-text field and in every
// choice's own-answer field, and nothing chosen.
export const skippedContentOf = (
  schema: acp.ElicitationSchema,
): Record<string, acp.ElicitationContentValue> => {
  const pairing = pairingOf(schema)
  const ownAnswerFields = new Set(pairing.otherOf.values())
  const answers = new Map<string, string>()
  for (const [id, property] of propertiesOf(schema)) {
    const own = pairing.otherOf.get(id)
    if (own) {
      answers.set(own, SKIPPED_ANSWER)
    } else if (
      !ownAnswerFields.has(id) &&
      property.type === "string" &&
      !property.enum?.length &&
      !property.oneOf?.length
    ) {
      answers.set(id, SKIPPED_ANSWER)
    }
  }
  return elicitationContentOf(schema, Object.fromEntries(answers))
}
