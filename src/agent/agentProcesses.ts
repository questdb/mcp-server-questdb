import {
  AcpAgentProcess,
  agentStopped,
  type AcpAgentHandlers,
} from "./acpAgentProcess.js"
import type { AgentLaunch } from "./agentPresets.js"
import type { Log } from "../types.js"

// How many conversations keep their own agent process when the agent runs one
// per conversation. Past that, the least recently used idle one is stopped;
// its session is reopened from the store on its next message.
export const MAX_CONVERSATION_PROCESSES = 4

type AgentProcessesConfig = {
  launch: AgentLaunch
  cwd: string
  handlers: AcpAgentHandlers
  log: Log
  secrets?: readonly string[]
  // Whether a conversation's turn is running, so its process is kept.
  isBusy: (conversationId: string) => boolean
  // Called when a conversation's own process exits or is stopped to make room;
  // its next message starts another. handlers.onExit is for a shared process
  // or an unclaimed spare process.
  onRetired: (conversationId: string) => void
}

// The agent processes behind a chat. Most agents serve every conversation
// from one process. An agent that shares its sessions' MCP servers would send
// one conversation's QuestDB tool calls to another's route, so it gets a
// process per conversation instead.
export class AgentProcesses {
  private readonly shared: AcpAgentProcess | null
  // Most recently used last.
  private readonly byConversation = new Map<string, AcpAgentProcess>()
  // Started before the first message; the first conversation adopts it.
  private spare: AcpAgentProcess | null = null
  private stopped = false
  // In-flight teardowns from stopAll() and retireExtra() so shutdown always
  // waits for every evicted or concurrent stop to finish exiting.
  private readonly pendingStops = new Set<Promise<void>>()
  // Recently exited per-conversation or spare processes whose orphan-group or
  // post-abort grace teardown is still settling, so stopAll can end them too.
  private readonly retiring = new Set<AcpAgentProcess>()

  constructor(private readonly config: AgentProcessesConfig) {
    this.shared = config.launch.processPerConversation ? null : this.create()
  }

  get perConversation(): boolean {
    return this.shared === null
  }

  // The process that opens the session started before the first message.
  forWarmSession(): AcpAgentProcess {
    if (this.stopped) throw agentStopped()
    if (this.shared) return this.shared
    this.spare ??= this.create()
    return this.spare
  }

  forConversation(conversationId: string): AcpAgentProcess {
    if (this.stopped) throw agentStopped()
    if (this.shared) return this.shared
    const existing = this.byConversation.get(conversationId)
    if (existing) {
      this.byConversation.delete(conversationId)
      this.byConversation.set(conversationId, existing)
      return existing
    }
    const agentProcess = this.spare ?? this.create()
    this.spare = null
    this.byConversation.set(conversationId, agentProcess)
    this.retireExtra()
    return agentProcess
  }

  async stopAll({ dispose = true }: { dispose?: boolean } = {}): Promise<void> {
    if (dispose) this.stopped = true
    const all = new Set([
      ...(this.shared ? [this.shared] : []),
      ...(this.spare ? [this.spare] : []),
      ...this.byConversation.values(),
      ...this.retiring,
    ])
    this.spare = null
    this.byConversation.clear()
    this.retiring.clear()
    for (const agentProcess of all) {
      const shouldDispose = this.stopped || agentProcess !== this.shared
      void this.trackStop(
        shouldDispose ? agentProcess.dispose() : agentProcess.stop(),
      )
    }
    await Promise.all([...this.pendingStops])
  }

  private trackRetiring(agentProcess: AcpAgentProcess): void {
    this.retiring.add(agentProcess)
    void agentProcess.whenSettled().finally(() => {
      this.retiring.delete(agentProcess)
    })
  }

  private trackStop(stopping: Promise<void>): Promise<void> {
    const tracked = stopping.finally(() => {
      this.pendingStops.delete(tracked)
    })
    this.pendingStops.add(tracked)
    return tracked
  }

  private create(): AcpAgentProcess {
    if (this.stopped) throw agentStopped()
    const { launch, cwd, handlers, log, secrets } = this.config
    const agentProcess: AcpAgentProcess = new AcpAgentProcess({
      launch,
      cwd,
      handlers: {
        ...handlers,
        onExit: (generation) => {
          if (this.shared) return handlers.onExit(generation)
          if (this.spare === agentProcess) {
            this.spare = null
            this.trackRetiring(agentProcess)
            return handlers.onExit(generation)
          }
          for (const [conversationId, owned] of this.byConversation) {
            if (owned === agentProcess) {
              this.byConversation.delete(conversationId)
              this.trackRetiring(agentProcess)
              this.config.onRetired(conversationId)
            }
          }
        },
      },
      log,
      secrets,
    })
    return agentProcess
  }

  // Stops a conversation's own process; its next message starts another.
  // Resolves once the process has ended.
  release(conversationId: string): Promise<void> {
    const agentProcess = this.byConversation.get(conversationId)
    if (!agentProcess) return Promise.resolve()
    this.byConversation.delete(conversationId)
    const stopping = this.trackStop(agentProcess.dispose())
    this.config.onRetired(conversationId)
    return stopping
  }

  retireExtra(): void {
    if (this.stopped) return
    for (const conversationId of this.byConversation.keys()) {
      if (this.byConversation.size <= MAX_CONVERSATION_PROCESSES) return
      if (this.config.isBusy(conversationId)) continue
      void this.release(conversationId)
      this.config.log(
        "INFO",
        `stopped the idle agent process of conversation ${conversationId}`,
      )
    }
  }
}
