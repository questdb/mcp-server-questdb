import { describe, expect, it } from "vitest"
import {
  configChanges,
  SESSION_MODEL_ID,
  toAgentConfig,
} from "../agent/agentConfig.js"

describe("agent config", () => {
  const options = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "opus",
      options: [
        {
          group: "anthropic",
          name: "Anthropic",
          options: [
            { value: "opus", name: "Opus" },
            { value: "sonnet", name: "Sonnet" },
          ],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Effort",
      type: "select" as const,
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ]

  it("finds the model by category and the effort by its well known id, flattening groups", () => {
    // When
    const config = toAgentConfig({ configOptions: options })

    // Then
    expect(config.model).toEqual({
      id: "model",
      current: "opus",
      choices: [
        { value: "opus", name: "Opus", description: null, group: "Anthropic" },
        {
          value: "sonnet",
          name: "Sonnet",
          description: null,
          group: "Anthropic",
        },
      ],
    })
    expect(config.effort?.id).toBe("reasoning_effort")
  })

  it("keeps the first entry for each model ID rather than each label", () => {
    // Given a model ID repeated across groups and two distinct IDs with the same label
    const model = {
      id: "model",
      name: "Model",
      type: "select" as const,
      currentValue: "auto",
      options: [
        {
          group: "recommended",
          name: "Recommended",
          options: [
            {
              value: "auto",
              name: "Auto",
              description: "Let Copilot pick the best model",
            },
          ],
        },
        {
          group: "models",
          name: "Models",
          options: [
            { value: "auto", name: "Auto", description: "Auto" },
            { value: "agent-auto", name: "Auto" },
          ],
        },
      ],
    }

    // When
    const config = toAgentConfig({ configOptions: [model] })

    // Then
    expect(config.model).toEqual({
      id: "model",
      current: "auto",
      choices: [
        {
          value: "auto",
          name: "Auto",
          description: "Let Copilot pick the best model",
          group: "Recommended",
        },
        {
          value: "agent-auto",
          name: "Auto",
          description: null,
          group: "Models",
        },
      ],
    })
  })

  it("changes only settings that differ and that the agent offers", () => {
    // Given
    const config = toAgentConfig({ configOptions: options })

    // When
    const changes = configChanges(config, {
      model: "sonnet",
      effort: "extreme",
    })

    // Then
    expect(changes).toEqual([{ configId: "model", value: "sonnet" }])
  })
})

describe("agent models outside config options", () => {
  it("deduplicates the session's models field by model ID too", () => {
    // Given the same model ID twice in the legacy list
    const models = {
      currentModelId: "auto",
      availableModels: [
        { modelId: "auto", name: "Auto", description: "Pick a model" },
        { modelId: "auto", name: "Auto" },
      ],
    }

    // When
    const config = toAgentConfig({ models })

    // Then
    expect(config.model?.choices).toEqual([
      { value: "auto", name: "Auto", description: "Pick a model", group: null },
    ])
  })

  it("offers the models of a session's models field, switched with session/set_model", () => {
    // Given a session that lists its models the way Gemini CLI does
    const config = toAgentConfig({
      configOptions: [],
      models: {
        currentModelId: "auto",
        availableModels: [
          { modelId: "auto", name: "Auto" },
          { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
        ],
      },
    })

    // When
    const changes = configChanges(config, {
      model: "gemini-2.5-pro",
      effort: null,
    })

    // Then
    expect(config.model?.choices.map((choice) => choice.name)).toEqual([
      "Auto",
      "Gemini 2.5 Pro",
    ])
    expect(changes).toEqual([
      { configId: SESSION_MODEL_ID, value: "gemini-2.5-pro" },
    ])
  })
})
