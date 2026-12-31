import { describe, expect, it } from "vitest"
import {
  elicitationContentOf,
  questionFieldsOf,
  skippedContentOf,
  SKIPPED_ANSWER,
} from "../agent/agentQuestions.js"
import { questionAnswerError } from "../agentProtocol.js"

describe("agent questions", () => {
  it.each([
    ["9007199254740991", "9007199254740991"],
    ["9007199254740992", "9007199254740992"],
    ["9007199254740993", undefined],
    ["-9.007199254740993e15", undefined],
    ["1000000000000000128", undefined],
    ["10e20", "1e+21"],
    ["+001.2300E-2", "0.0123"],
    [".100000000000000000", "0.1"],
    [".100000000000000001", undefined],
    ["-0.0e+42", "0"],
    ["1e-324", undefined],
  ] as const)(
    "accepts %s only if the agent receives the same decimal value",
    (text, expected) => {
      // Given a required number, not an integer
      const schema = {
        type: "object" as const,
        properties: { amount: { type: "number" as const } },
        required: ["amount"],
      }
      const [field] = questionFieldsOf(schema) ?? []
      const answers = { amount: text }

      // When the bridge validates the answer and converts it to ACP content
      const error = questionAnswerError(field, answers)
      const content = elicitationContentOf(schema, answers)

      // Then a lossy answer is refused, not just dropped from the form
      expect(JSON.stringify(content.amount)).toBe(expected)
      if (expected === undefined) expect(error).toMatch(/round/)
      else expect(error).toBeNull()
    },
  )

  it.each([
    ["table_alias", false],
    ["table_alias", true],
    ["table_custom", false],
    ["table_custom", true],
    ["table_note", true],
  ] as const)(
    "keeps %s independent of table (required: %s)",
    (name, required) => {
      // Given a choice and a separate text field with a shared prefix
      const schema = {
        type: "object" as const,
        properties: {
          table: { type: "string" as const, enum: ["trades", "quotes"] },
          [name]: { type: "string" as const },
        },
        required: required ? ["table", name] : ["table"],
      }

      // When the console asks for both values
      const fields = questionFieldsOf(schema)

      // Then the user can supply both
      expect(fields).toMatchObject([
        { id: "table", kind: "choice", required: true, otherFieldId: null },
        { id: name, kind: "text", required },
      ])
      expect(
        elicitationContentOf(schema, { table: "trades", [name]: "t" }),
      ).toEqual({
        table: "trades",
        [name]: "t",
      })
    },
  )

  it("turns Claude Code's per-question Other box into the question's own answer", () => {
    // Given a question the way Claude Code asks it
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Database",
          oneOf: [
            { const: "QuestDB", title: "QuestDB" },
            { const: "Postgres", title: "Postgres" },
          ],
        },
        question_0_custom: { type: "string" as const, title: "Other" },
      },
    }

    // When
    const fields = questionFieldsOf(schema)
    const content = elicitationContentOf(schema, {
      question_0_custom: "SQLite",
    })

    // Then
    expect(fields).toHaveLength(1)
    expect(fields?.[0]).toMatchObject({
      id: "question_0",
      otherFieldId: "question_0_custom",
    })
    expect(content).toEqual({ question_0_custom: "SQLite" })
  })

  it("replaces Codex's None of the above with the own answer and picks it when the user types one", () => {
    // Given a question the way Codex asks it
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Which database should we use?",
          oneOf: [
            { const: "QuestDB", title: "QuestDB" },
            { const: "None of the above", title: "None of the above" },
          ],
        },
        question_0_note: {
          type: "string" as const,
          title: "Additional answer or note",
        },
      },
      required: ["question_0"],
    }

    // When
    const fields = questionFieldsOf(schema)
    const ownAnswer = elicitationContentOf(schema, {
      question_0_note: "SQLite",
    })
    const pick = elicitationContentOf(schema, { question_0: "QuestDB" })

    // Then
    expect(fields).toHaveLength(1)
    expect(fields?.[0]).toMatchObject({
      otherFieldId: "question_0_note",
      options: [{ value: "QuestDB", label: "QuestDB", description: null }],
    })
    expect(ownAnswer).toEqual({
      question_0: "None of the above",
      question_0_note: "SQLite",
    })
    expect(pick).toEqual({ question_0: "QuestDB" })
  })

  it("writes a skip as an answer in every own-answer and free-text field", () => {
    // Given a choice the way Codex asks it, and a free-text question
    const schema = {
      type: "object" as const,
      properties: {
        question_0: {
          type: "string" as const,
          title: "Which table should I analyze?",
          oneOf: [
            { const: "trades", title: "trades" },
            { const: "None of the above", title: "None of the above" },
          ],
        },
        question_0_note: {
          type: "string" as const,
          title: "Additional answer or note",
        },
        question_1: { type: "string" as const, title: "Anything else?" },
      },
      required: ["question_0"],
    }

    // When
    const content = skippedContentOf(schema)

    // Then nothing is chosen, and the agent reads that the user skipped
    expect(content).toEqual({
      question_0: "None of the above",
      question_0_note: SKIPPED_ANSWER,
      question_1: SKIPPED_ANSWER,
    })
  })

  it("rejects a form elicitation with no fields", () => {
    // Given an empty-property form schema
    const schema = { type: "object" as const, properties: {} }

    // When converting the schema into console fields
    const fields = questionFieldsOf(schema)

    // Then it returns null so the bridge cancels the unrenderable form
    expect(fields).toBeNull()
  })

  it("preserves empty and whitespace-only choice option values while still rejecting blank text", () => {
    // Given choice options with empty and tab values alongside a required text field
    const schema = {
      type: "object" as const,
      properties: {
        delimiter: {
          type: "string" as const,
          oneOf: [
            { const: "\t", title: "Tab" },
            { const: "", title: "None" },
          ],
        },
        prefixes: {
          type: "array" as const,
          items: {
            anyOf: [
              { const: "", title: "None" },
              { const: " ", title: "Space" },
            ],
          },
        },
        note: { type: "string" as const },
      },
      required: ["delimiter", "prefixes", "note"],
    }
    const fields = questionFieldsOf(schema) ?? []
    const answers = { delimiter: "", prefixes: ["", "\t"], note: "   " }

    // When validating answers and building ACP elicitation content
    const errors = fields.map((field) => questionAnswerError(field, answers))
    const content = elicitationContentOf(schema, answers)

    // Then choice fields accept blank option values while text still requires non-whitespace
    expect(errors).toEqual([null, null, "This question requires an answer."])
    expect(content).toEqual({ delimiter: "", prefixes: ["", "\t"] })
  })
})
