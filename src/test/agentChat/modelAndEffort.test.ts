import * as acp from "@agentclientprotocol/sdk"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { MCP_BRIDGE_VERSION } from "../../protocolVersion.js"
import { confirmedModelName } from "../../agent/agentConfig.js"
import {
  type Harness,
  startChat,
  useAgent,
  say,
  pick,
  stopTurn,
  restartAgent,
  prompt,
  waitFor,
  turnEnd,
  isReady,
  configOf,
  replyText,
} from "./harness.js"

describe("AgentChat", () => {
  it("reports the model and effort of each conversation's own session", async () => {
    // Given an earlier conversation with its own model and effort
    const { chat, outbox } = await startChat()
    prompt(chat, "earlier", "hello")
    await waitFor(outbox, turnEnd("earlier"))

    // When the agent updates both sessions during the current reply
    prompt(chat, "current", "refresh options")
    const end = await waitFor(outbox, turnEnd("current"))

    // Then each conversation has its own choices and current selection
    expect(end.result).toMatchObject({
      outcome: "completed",
      modelName: "Deep",
    })
    const config = configOf(outbox, "current")
    expect(config?.model?.current).toBe("deep")
    expect(config?.model?.choices.map(({ value }) => value)).toEqual([
      "fast",
      "deep",
      "pro",
    ])
    expect(config?.effort?.current).toBe("low")
    expect(config?.effort?.choices.map(({ value }) => value)).toEqual([
      "low",
      "high",
      "max",
    ])

    const earlier = configOf(outbox, "earlier")
    expect(earlier?.model?.current).toBe("fast")
    expect(earlier?.model?.choices).toEqual(config?.model?.choices)

    // And a new conversation starts with what the agent gives a new session
    const status = outbox.filter(isReady).at(-1)
    expect(status?.config?.model?.current).toBe("fast")
    expect(status?.config?.effort?.current).toBe("high")

    // When ten more conversations are used, then only theirs are reported
    const next = Array.from({ length: 10 }, (_, index) => `next-${index}`)
    for (const id of next) {
      prompt(chat, id, "hello")
      await waitFor(outbox, turnEnd(id))
    }
    expect(
      Object.keys(
        outbox.filter(isReady).at(-1)?.conversationConfigs ?? {},
      ).sort(),
    ).toEqual(next)
  })

  it.each([
    [["Recommended", "Models"], "Auto (Recommended)", "Auto (Models)"],
    [["Models", " models "], "Auto (auto)", "Auto (agent-auto)"],
    [[null, null], "Auto (auto)", "Auto (agent-auto)"],
  ] as const)(
    "tells replies from two Auto models with groups %j apart",
    (groups, first, second) => {
      // Given
      const choices = ["auto", "agent-auto"].map((value, i) => ({
        value,
        name: "Auto",
        description: null,
        group: groups[i],
      }))

      // When
      const nameOf = (current: string) =>
        confirmedModelName({ id: "model", current, choices })

      // Then
      expect([nameOf("auto"), nameOf("agent-auto")]).toEqual([first, second])
    },
  )

  it("answers a message with the model it was sent with when another tab changes the model before its session is ready", async () => {
    // Given a message sent with Auto
    const { chat, outbox } = await startChat({
      launch: { env: { FAKE_AGENT_SESSION_MODELS: "1" } },
    })
    const choose = (model: string) => pick(chat, model)
    choose("auto")
    prompt(chat, "c1", "model")

    // When another tab picks Pro while the session is still opening
    choose("pro")
    await waitFor(outbox, turnEnd("c1"))
    const sentReply = replyText(outbox, "c1")
    outbox.length = 0
    prompt(chat, "c1", "model again")
    await waitFor(outbox, turnEnd("c1"))

    // Then the sent message keeps Auto, and the next one uses Pro
    expect(sentReply).toBe("model:auto")
    expect(replyText(outbox, "c1")).toBe("model:pro")
  })

  it("applies settings to the open session while it is idle, and reports what the agent uses", async () => {
    // Given an agent whose effort levels depend on the model, which switches
    // to Deep slowly and refuses Locked
    const levels: Record<string, string[]> = {
      deep: ["low", "high"],
      lite: ["low"],
      locked: ["low"],
    }
    const used = { model: "deep", effort: "high" }
    const options = (
      id: string,
      currentValue: string,
      values: string[],
    ): acp.SessionConfigOption => ({
      id,
      name: id,
      type: "select",
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    })
    const configOptions = () => [
      options("model", used.model, Object.keys(levels)),
      options("effort", used.effort, levels[used.model]),
    ]
    const requested: string[] = []
    const prompted: (typeof used)[] = []
    let finishTurn = () => {}
    const app = acp
      .agent()
      .onRequest("initialize", () => {
        requested.push("initialize")
        return { protocolVersion: acp.PROTOCOL_VERSION }
      })
      .onRequest("session/new", () => {
        requested.push("session/new")
        return { sessionId: "s", configOptions: configOptions() }
      })
      .onRequest("session/set_config_option", async ({ params }) => {
        const value = String(params.value)
        requested.push(value)
        if (value === "locked") throw new Error("Not in your plan")
        if (value === "deep") await new Promise((r) => setTimeout(r, 50))
        if (params.configId === "model") {
          used.model = value
          if (!levels[value].includes(used.effort))
            used.effort = levels[value][0]
        } else used.effort = value
        return { configOptions: configOptions() }
      })
      .onRequest("session/prompt", async ({ params }) => {
        prompted.push({ ...used })
        const last = params.prompt.at(-1)
        if (last?.type === "text" && last.text === "hold")
          await new Promise<void>((resolve) => (finishTurn = resolve))
        return { stopReason: "end_turn" }
      })
    useAgent(app)
    const { chat, outbox } = await startChat()
    await waitFor(outbox, isReady)
    const choose = (model: string, effort: string | null) => {
      outbox.length = 0
      chat.handleBrowserMessage({
        v: MCP_BRIDGE_VERSION,
        type: "agent_settings",
        model,
        effort,
      })
    }
    const reported = async () => {
      const { config } = await waitFor(outbox, isReady)
      return {
        model: config?.model?.current,
        effort: config?.effort?.current,
        levels: config?.effort?.choices.map(({ value }) => value),
      }
    }
    const onLite = { model: "lite", effort: "low", levels: ["low"] }

    // When the user picks a model without the chosen level, then one the
    // agent refuses, the console learns what the session uses each time
    choose("lite", "high")
    expect(await reported()).toEqual(onLite)
    choose("locked", null)
    expect(await reported()).toEqual(onLite)

    // When two changes and a message follow each other at once, the message
    // uses the last change
    choose("deep", null)
    choose("lite", null)
    prompt(chat, "c1", "hello")
    await waitFor(outbox, turnEnd("c1"))
    expect(prompted).toEqual([{ model: "lite", effort: "low" }])

    // When the settings change during a turn, the session takes them as soon
    // as the turn ends, and the console learns what it uses
    outbox.length = 0
    prompt(chat, "c1", "hold")
    await vi.waitFor(() => expect(prompted).toHaveLength(2))
    choose("deep", "high")
    finishTurn()
    await waitFor(outbox, turnEnd("c1"))
    expect(requested).toEqual([
      "initialize",
      "session/new",
      "lite",
      "locked",
      "deep",
      "lite",
      "deep",
    ])
    await vi.waitFor(() =>
      expect(configOf(outbox, "c1")).toMatchObject({
        model: { current: "deep" },
        effort: { current: "high" },
      }),
    )
    outbox.length = 0
    prompt(chat, "c1", "again")
    await waitFor(outbox, turnEnd("c1"))
    expect(prompted.at(-1)).toEqual({ model: "deep", effort: "high" })
  })

  // An agent whose effort levels depend on the model: Deep, its default, has
  // two, Lite one and Pro three. Its sessions have a model each, or all share
  // one. They start on High, and a switch lowers them to Low.
  const installAgentWithLevels = ({
    sharesModel = false,
    startup = Promise.resolve(),
    beforeSwitch = () => Promise.resolve(),
    reportsReopened = "in its answer",
  }: {
    sharesModel?: boolean
    startup?: Promise<void>
    beforeSwitch?: (model: string) => Promise<void>
    reportsReopened?: "in its answer" | "in an update" | "not at all"
  } = {}) => {
    const levels: Record<string, string[]> = {
      deep: ["low", "high"],
      lite: ["low"],
      pro: ["low", "high", "max"],
    }
    const own = { defaultModel: "deep", failsToStart: false }
    const models: string[] = []
    const modelOf = (sessionId: string) =>
      sharesModel ? 0 : Number(sessionId.slice(2))
    const select = (id: string, currentValue: string, values: string[]) => ({
      id,
      name: id,
      type: "select" as const,
      currentValue,
      options: values.map((value) => ({ value, name: value })),
    })
    const configOptions = (
      model: string,
      effort = "high",
    ): acp.SessionConfigOption[] => [
      select("model", model, Object.keys(levels)),
      select("effort", effort, levels[model]),
    ]
    let opened = 0
    const answeredOn: string[] = []
    const metas: unknown[] = []
    const app = acp
      .agent()
      .onRequest("initialize", async () => {
        await startup
        if (own.failsToStart) throw new Error("Invalid configuration")
        return {
          protocolVersion: acp.PROTOCOL_VERSION,
          agentCapabilities:
            reportsReopened === "in an update"
              ? { loadSession: true }
              : { sessionCapabilities: { resume: {} } },
        }
      })
      .onRequest("session/new", ({ params }) => {
        metas.push(params._meta)
        const sessionId = `s-${opened++}`
        const model = (models[modelOf(sessionId)] ??= own.defaultModel)
        return { sessionId, configOptions: configOptions(model) }
      })
      .onRequest("session/resume", ({ params }) => {
        metas.push(params._meta)
        return reportsReopened === "in its answer"
          ? { configOptions: configOptions(models[modelOf(params.sessionId)]) }
          : {}
      })
      .onRequest("session/load", async ({ client, params }) => {
        metas.push(params._meta)
        const { sessionId } = params
        await client.notify("session/update", say(sessionId, "old reply"))
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: configOptions(models[modelOf(sessionId)]),
          },
        })
        return {}
      })
      .onRequest("session/set_config_option", async ({ params }) => {
        const session = modelOf(params.sessionId)
        const value = String(params.value)
        if (params.configId === "effort")
          return { configOptions: configOptions(models[session], value) }
        await beforeSwitch(value)
        models[session] = value
        return { configOptions: configOptions(value, "low") }
      })
      .onRequest("session/prompt", ({ params }) => {
        answeredOn.push(models[modelOf(params.sessionId)])
        return { stopReason: "end_turn" }
      })
    useAgent(app)
    return { answeredOn, metas, models, own }
  }

  it.each(["in an update", "not at all"] as const)(
    "gives a reopened session the chosen settings when the agent reports its own %s",
    async (reportsReopened) => {
      // Given a saved conversation on Deep and High, and other settings picked
      const { answeredOn, metas, models } = installAgentWithLevels({
        reportsReopened,
      })
      const { chat, outbox, store } = await startChat()
      await waitFor(outbox, isReady)
      models[9] = "deep"
      await store.compareAndSet("c1", undefined, {
        sessionId: "s-9",
        instructionsPending: false,
      })
      pick(chat, "pro", "max")
      await vi.waitFor(() =>
        expect(outbox.filter(isReady).at(-1)?.config?.effort?.current).toBe(
          "max",
        ),
      )

      // When the conversation goes on
      prompt(chat, "c1", "hello")
      const end = await waitFor(outbox, turnEnd("c1"))

      // Then it is answered with them, without the history the agent replays
      expect(answeredOn).toEqual(["pro"])
      expect(end.result).toMatchObject({ modelName: "pro" })
      expect(replyText(outbox, "c1")).toBe("")
      const config = configOf(outbox, "c1")
      expect(config?.model?.choices).toHaveLength(3)
      expect(config?.effort).toMatchObject({ current: "max" })

      // And Claude Code was told each time that it need not ask for our tools
      const options = { allowedTools: ["mcp__questdb_console"] }
      expect(metas).toEqual(Array(2).fill({ claudeCode: { options } }))

      // And one for which nothing is picked keeps the model the agent reports
      if (reportsReopened === "not at all") return
      pick(chat, null)
      models[8] = "lite"
      await store.compareAndSet("c2", undefined, {
        sessionId: "s-8",
        instructionsPending: false,
      })
      prompt(chat, "c2", "hello")
      const { result } = await waitFor(outbox, turnEnd("c2"))
      expect(result).toMatchObject({ modelName: "lite" })
    },
  )

  it.each(["the agent was started again", "the first message was stopped"])(
    "reports the chosen model's effort levels before the next message after %s",
    async (route) => {
      // Given an agent whose first session no conversation uses
      let finishStartup = () => {}
      installAgentWithLevels({
        startup: new Promise((resolve) => (finishStartup = resolve)),
      })
      const { chat, outbox } = await startChat()
      if (route === "the first message was stopped") {
        prompt(chat, "c1", "hello")
        stopTurn(chat, "c1")
        await waitFor(outbox, turnEnd("c1"))
      }
      finishStartup()
      await waitFor(outbox, isReady)

      // When the user picks another model
      pick(chat, "lite")
      if (route === "the agent was started again") {
        outbox.length = 0
        restartAgent(chat)
        await waitFor(outbox, isReady)
      }

      // Then that session has it, and the console knows its levels
      await vi.waitFor(() => {
        const config = outbox.filter(isReady).at(-1)?.config
        expect(config?.model?.current).toBe("lite")
        expect(config?.effort?.choices.map(({ value }) => value)).toEqual([
          "low",
        ])
      })
    },
  )

  it.each(["takes a moment to switch", "never answers a switch"])(
    "answers on the model picked last when Stop interrupts a change to another and the agent %s",
    async (agent) => {
      // Given a conversation on Deep
      let finishSwitch: (() => void) | undefined
      const { answeredOn } = installAgentWithLevels({
        beforeSwitch: async (model) => {
          if (model === "lite" || agent === "never answers a switch")
            await new Promise<void>((resolve) => (finishSwitch = resolve))
        },
      })
      const { chat, outbox } = await startChat()
      prompt(chat, "c1", "hello")
      await waitFor(outbox, turnEnd("c1"))

      // When a message on Lite is stopped during the switch, and the next ones
      // are sent on Deep
      if (agent === "never answers a switch")
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
      onTestFinished(() => void vi.useRealTimers())
      pick(chat, "lite")
      prompt(chat, "c1", "stopped")
      await vi.waitFor(() => expect(finishSwitch).toBeDefined())
      stopTurn(chat, "c1")
      await new Promise((resolve) => setImmediate(resolve))
      pick(chat, "deep")
      if (agent === "takes a moment to switch") setTimeout(finishSwitch!, 50)
      for (const text of ["second", "third"]) {
        outbox.length = 0
        prompt(chat, "c1", text)
        await vi.waitFor(
          () => {
            // A minute at most: 30 seconds for each change
            if (vi.isFakeTimers() && text === "second")
              vi.advanceTimersByTime(1_000)
            expect(outbox.some(turnEnd("c1"))).toBe(true)
          },
          { timeout: 4_000, interval: 10 },
        )
        // By then the switch to Lite has ended, if it ever does
        if (!vi.isFakeTimers())
          await new Promise((resolve) => setTimeout(resolve, 60))
      }

      // Then
      expect(answeredOn).toEqual(["deep", "deep", "deep"])
    },
  )

  const answered = async (
    { chat, outbox }: Pick<Harness, "chat" | "outbox">,
    conversationId: string,
  ) => {
    outbox.length = 0
    prompt(chat, conversationId, "hello")
    await waitFor(outbox, turnEnd(conversationId))
  }

  const pickInTurn =
    (...picked: string[]) =>
    async (harness: Harness) => {
      await answered(harness, "c1")
      for (const model of picked) {
        pick(harness.chat, model)
        await vi.waitFor(() =>
          expect(configOf(harness.outbox, "c1")?.model?.current).toBe(model),
        )
      }
    }

  it.each<{
    after: string
    failsToStart?: boolean
    steps: (
      harness: Harness,
      agent: ReturnType<typeof installAgentWithLevels>,
    ) => Promise<void>
    expected: { model: string; levels: string[]; effort: string | null }
  }>([
    {
      after: "an older conversation is used once the agent's default changed",
      steps: async (harness, { own }) => {
        await answered(harness, "c1")
        own.defaultModel = "lite"
        await answered(harness, "c2")
        await answered(harness, "c1")
      },
      expected: { model: "lite", levels: ["low"], effort: "high" },
    },
    {
      after: "a browser without a picked model follows one that picked Lite",
      steps: async (harness) => {
        pick(harness.chat, "lite")
        await answered(harness, "c1")
        harness.chat.onBrowserDetached()
        harness.chat.onBrowserAttached(false)
        pick(harness.chat, null)
      },
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
    {
      after: "one model is picked after another",
      steps: pickInTurn("lite", "pro"),
      // Its Low can come from Lite, so nobody knows what a new one starts with
      expected: { model: "pro", levels: ["low", "high", "max"], effort: null },
    },
    {
      after: "another model is picked and changed back",
      steps: pickInTurn("lite", "deep"),
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
    {
      after: "a saved conversation is used once a failed start is fixed",
      failsToStart: true,
      steps: async (harness, { models, own }) => {
        await vi.waitFor(() =>
          expect(harness.outbox.at(-1)).toMatchObject({ state: "error" }),
        )
        own.failsToStart = false
        models[9] = "lite"
        await harness.store.compareAndSet("c1", undefined, {
          sessionId: "s-9",
          instructionsPending: false,
        })
        await answered(harness, "c1")
        const ready = harness.outbox.filter(isReady)
        expect(ready).not.toHaveLength(0)
        expect(ready.every(({ config }) => config?.model)).toBe(true)
      },
      expected: { model: "deep", levels: ["low", "high"], effort: "high" },
    },
  ])(
    "reports what a new conversation starts with after $after",
    async ({ failsToStart = false, steps, expected }) => {
      const agent = installAgentWithLevels()
      agent.own.failsToStart = failsToStart
      const harness = await startChat({
        launch: { processPerConversation: failsToStart },
      })
      await steps(harness, agent)
      await vi.waitFor(() => {
        const config = harness.outbox.filter(isReady).at(-1)?.config
        expect({
          model: config?.model?.current,
          levels: config?.effort?.choices.map(({ value }) => value),
          effort: config?.effort?.current,
        }).toEqual(expected)
      })
    },
  )

  it("asks again for a model the agent never reported when it does not answer the first request", async () => {
    // Given a saved conversation on Deep, Lite picked, and an agent that says
    // nothing about the settings of a session it reopens
    let switches = 0
    const { answeredOn, models } = installAgentWithLevels({
      reportsReopened: "not at all",
      beforeSwitch: () =>
        ++switches === 2 ? new Promise(() => {}) : Promise.resolve(),
    })
    const { chat, outbox, store } = await startChat()
    await waitFor(outbox, isReady)
    models[9] = "deep"
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })
    pick(chat, "lite")
    await vi.waitFor(() => expect(models[0]).toBe("lite"))

    // When a message is stopped while the agent holds the change, and the next
    // one is sent once the change is too old
    prompt(chat, "c1", "stopped")
    await vi.waitFor(() => expect(switches).toBe(2))
    stopTurn(chat, "c1")
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30_000 })
    onTestFinished(() => void vi.useRealTimers())
    outbox.length = 0
    prompt(chat, "c1", "second")
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(answeredOn).toEqual(["lite"])
  })

  it("reports the model a conversation uses once a change that Stop interrupted is done", async () => {
    // Given a saved conversation on Deep, Lite picked, and an agent that
    // takes a moment to switch
    let finishSwitch: (() => void) | undefined
    const { models } = installAgentWithLevels({
      beforeSwitch: () =>
        new Promise<void>((resolve) => (finishSwitch = resolve)),
    })
    const { chat, outbox, store } = await startChat()
    await waitFor(outbox, isReady)
    models[9] = "deep"
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })
    pick(chat, "lite")
    await vi.waitFor(() => expect(finishSwitch).toBeDefined())
    finishSwitch!()
    finishSwitch = undefined

    // When a new page stops its message during the switch
    prompt(chat, "c1", "stopped")
    await vi.waitFor(() => expect(finishSwitch).toBeDefined())
    chat.onBrowserDetached()
    chat.onBrowserAttached(false)
    finishSwitch!()

    // Then
    await vi.waitFor(() =>
      expect(configOf(outbox, "c1")?.model?.current).toBe("lite"),
    )
  })

  it("answers on the chosen model when the agent has one model for all sessions", async () => {
    // Given two conversations, and Lite picked after both used Deep
    const { answeredOn, models } = installAgentWithLevels({ sharesModel: true })
    const { chat, outbox } = await startChat()
    for (const id of ["c1", "c2"]) {
      prompt(chat, id, "hello")
      await waitFor(outbox, turnEnd(id))
    }
    pick(chat, "lite")
    await vi.waitFor(() => expect(models).toEqual(["lite"]))

    // When a new conversation's first message is stopped, Deep is picked again
    // and the first conversation goes on
    prompt(chat, "c3", "hello")
    stopTurn(chat, "c3")
    pick(chat, "deep")
    outbox.length = 0
    prompt(chat, "c1", "again")
    await waitFor(outbox, turnEnd("c1"))

    // Then
    expect(answeredOn).toEqual(["deep", "deep", "deep"])
  })

  it("says why the agent did not start when the first message of a saved chat fails", async () => {
    // Given a saved chat, and an agent that will not start
    let start = () => {}
    const { own } = installAgentWithLevels({
      startup: new Promise((resolve) => (start = resolve)),
    })
    own.failsToStart = true
    const { chat, outbox, store } = await startChat({
      launch: { processPerConversation: true },
    })
    await store.compareAndSet("c1", undefined, {
      sessionId: "s-9",
      instructionsPending: false,
    })

    // When its message is sent while the agent starts
    prompt(chat, "c1", "hello")
    start()

    // Then the message and the status say why
    const error = "Invalid configuration"
    const end = await waitFor(outbox, turnEnd("c1"))
    expect(end.result).toEqual({ outcome: "failed", error })
    const { state, error: shown } = outbox
      .filter((msg) => msg.type === "agent_status")
      .at(-1)!
    expect([state, shown]).toEqual(["error", error])
  })

  it.each<{
    label: string
    method: "config" | "model"
    reopened?: boolean
    followUp: "none" | "cancel" | "wait" | "repick"
    expectedCalls: number
  }>([
    {
      label: "session/set_config_option after Stop with no follow-up turn",
      method: "config",
      followUp: "none",
      expectedCalls: 1,
    },
    {
      label: "session/set_config_option after Stop and a cancelled follow-up",
      method: "config",
      followUp: "cancel",
      expectedCalls: 2,
    },
    {
      label: "session/set_model after Stop while a follow-up waits",
      method: "model",
      followUp: "wait",
      expectedCalls: 2,
    },
    {
      label: "guessed reopened settings after Stop while a follow-up waits",
      method: "config",
      reopened: true,
      followUp: "wait",
      expectedCalls: 2,
    },
    {
      label:
        "session/set_config_option when another model is picked before 11m",
      method: "config",
      followUp: "repick",
      expectedCalls: 1,
    },
  ])(
    "bounds retries and surfaces error on hung $label",
    async ({ method, reopened = false, followUp, expectedCalls }) => {
      // Given an agent whose setting changes hang until recovered
      let settingCalls = 0
      let inits = 0
      let hangSettings = true
      const configOptions: acp.SessionConfigOption[] = [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "deep",
          options: [
            { value: "deep", name: "Deep" },
            { value: "lite", name: "Lite" },
            { value: "pro", name: "Pro" },
          ],
        },
      ]
      const models = {
        currentModelId: "deep",
        availableModels: [
          { modelId: "deep", name: "Deep" },
          { modelId: "lite", name: "Lite" },
          { modelId: "pro", name: "Pro" },
        ],
      }
      const settings = () =>
        method === "model" ? { models } : { configOptions }
      const app = acp
        .agent()
        .onRequest("initialize", () => {
          inits++
          return {
            protocolVersion: acp.PROTOCOL_VERSION,
            agentCapabilities: { sessionCapabilities: { resume: {} } },
          }
        })
        .onRequest("session/new", () => ({ sessionId: "s-0", ...settings() }))
        .onRequest("session/resume", () => (reopened ? {} : settings()))
        .onRequest("session/set_config_option", async () => {
          if (hangSettings) {
            settingCalls++
            await new Promise(() => {})
          }
          return { configOptions }
        })
        .onRequest(
          "session/set_model",
          (params) => params,
          async () => {
            if (hangSettings) {
              settingCalls++
              await new Promise(() => {})
            }
            return {}
          },
        )
        .onRequest("session/prompt", () => ({ stopReason: "end_turn" }))
      useAgent(app)
      const { chat, outbox, store } = await startChat()
      await waitFor(outbox, isReady)
      if (reopened) {
        await store.compareAndSet("c1", undefined, {
          sessionId: "s-9",
          instructionsPending: false,
        })
      } else {
        prompt(chat, "c1", "warmup")
        await waitFor(outbox, turnEnd("c1"))
      }

      // When a turn is stopped while the setting change hangs
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
      onTestFinished(() => void vi.useRealTimers())
      pick(chat, reopened ? "deep" : "lite")
      prompt(chat, "c1", "first")
      await vi.waitFor(() => expect(settingCalls).toBe(1))
      await new Promise((resolve) => setImmediate(resolve))
      stopTurn(chat, "c1")
      outbox.length = 0

      const sendAndAwaitWaiter = async (text: string) => {
        const realGet = store.get.bind(store)
        let resolved!: () => void
        const readDone = new Promise<void>((resolve) => (resolved = resolve))
        vi.spyOn(store, "get").mockImplementationOnce(async (id) => {
          const mapping = await realGet(id)
          resolved()
          return mapping
        })
        prompt(chat, "c1", text)
        await readDone
        await new Promise((resolve) => setImmediate(resolve))
      }

      if (followUp === "wait") {
        await sendAndAwaitWaiter("second")
        await vi.advanceTimersByTimeAsync(60_000)
        expect(outbox.find(turnEnd("c1"))?.result.outcome).toBe("failed")
        await vi.advanceTimersByTimeAsync(12 * 60_000)
      } else if (followUp === "cancel") {
        await sendAndAwaitWaiter("second")
        await vi.advanceTimersByTimeAsync(35_000)
        stopTurn(chat, "c1")
        await vi.advanceTimersByTimeAsync(22 * 60_000)
      } else if (followUp === "repick") {
        await vi.advanceTimersByTimeAsync(10 * 60_000 + 45_000)
        pick(chat, "pro")
        await vi.advanceTimersByTimeAsync(12 * 60_000)
      } else {
        await vi.advanceTimersByTimeAsync(22 * 60_000)
      }

      // Then duplicate RPCs stay bounded, status becomes error, and recovery starts a fresh process
      expect(settingCalls).toBe(expectedCalls)
      expect(
        outbox.filter((msg) => msg.type === "agent_status").at(-1),
      ).toMatchObject({ state: "error" })

      vi.useRealTimers()
      hangSettings = false
      outbox.length = 0
      prompt(chat, "c1", "recover")
      const recovered = await waitFor(outbox, turnEnd("c1"))
      expect(recovered.result.outcome).toBe("completed")
      expect(inits).toBe(2)
    },
  )
})
