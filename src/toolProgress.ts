import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js"
import type {
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js"
import type { Log } from "./types.js"

// OpenCode and Pi give up on a call after 60 s. Each progress notification
// starts that wait again.
const PROGRESS_INTERVAL_MS = 20_000

// Runs a tool call, and tells a client that asked for progress that the call
// still runs.
export const withProgress = async <T>(
  extra: Pick<
    RequestHandlerExtra<ServerRequest, ServerNotification>,
    "_meta" | "sendNotification"
  >,
  log: Log | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  const progressToken = extra._meta?.progressToken
  if (progressToken === undefined) return run()
  let progress = 0
  const timer = setInterval(() => {
    progress += 1
    // Pi shows the message as the output of the call, also after the
    // call was stopped. Without a message it shows "Progress 1".
    extra
      .sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress, message: "" },
      })
      .catch((err: unknown) => log?.("DEBUG", "mcp progress not sent:", err))
  }, PROGRESS_INTERVAL_MS)
  try {
    return await run()
  } finally {
    clearInterval(timer)
  }
}
