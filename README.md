# QuestDB MCP Server

An MCP server that connects coding agents (Claude Code, Codex, Grok Build, Antigravity,
OpenCode, Pi, GitHub Copilot, Gemini CLI) to a running QuestDB Web Console. The
agent gets tools to create notebook cells, run queries, and build charts.
Every action executes in the browser against your already-established
QuestDB session.

Your coding agent can work with the Web Console in two ways:

- **In the AI Assistant**: run `npx @questdb/mcp-server-questdb connect <console-url>`.
  Analyze your data, monitor your instance and build dashboards with the
  agent in the Web Console. See [below](#let-your-coding-agent-work-in-the-web-consoles-ai-assistant-connect).
- **From your terminal**: set it up once with the steps below, then ask it
  to connect to the QuestDB Web Console.

## Let your coding agent work in the Web Console's AI Assistant (`connect`)

`connect` turns the direction around: your coding agent works in the AI
Assistant of the Web Console. Analyze your data, monitor your instance and
build dashboards with it there.

```bash
npx @questdb/mcp-server-questdb connect https://questdb.example.com
```

Use the address from your browser's address bar. Each address has its own tabs,
notebooks and chats, so `http://localhost:9000` and `http://127.0.0.1:9000` show
different ones.

`connect` needs a QuestDB whose Web Console supports agent chat, newer than
Web Console 2.0.7. If the agent does not work in the AI Assistant a few
seconds after the console connects, `connect` tells you what to do: accept the
connection dialog or, if there is none, update QuestDB.

It asks which agent to run, with the agents you already use first and your
last choice preselected. `--agent codex` skips the question; a script must
name the agent.

1. Install and sign in to the coding agent you want to use. The MCP server looks for
   its executable on PATH and in known user install directories. If it cannot
   find the selected CLI, the command exits. Grok Build, Antigravity, OpenCode,
   GitHub Copilot, and Gemini CLI run their own ACP mode directly. Claude Code, Codex, and Pi
   also need an ACP adapter. On first use the MCP server downloads the pinned adapter
   into `~/.questdb/mcp-server/agents`. Claude Code and Codex use the selected
   executable; Pi loads the SDK from the user's Pi installation. Pi's adapter
   requires Node.js 22.19 or later and a Pi SDK version from 1.3.0 up to 2.0.0
   (exclusive). Adapter installation requires npm, and Codex archive extraction
   also uses tar. On Windows, `connect` needs the `claude.exe` of Claude Code. If it finds
   only a `claude.cmd`, set `CLAUDE_CODE_EXECUTABLE` to the absolute path of `claude.exe`.
2. It starts the agent and prints a link. Open it and accept the
   connection; the AI Assistant opens with the agent selected, and the
   terminal says that the agent is ready, or why it does not work. Once the
   agent has answered your first message, the terminal confirms that it works.
3. Pick the agent's model and effort in the AI Assistant, next to the message box.

The agent runs in `~/.questdb/mcp-server/workspace` unless you pass
`--workspace`. Each agent signs in with its own login:

| `--agent`  | Agent          | Runs                                    | Sign in                                                                 |
| ---------- | -------------- | --------------------------------------- | ----------------------------------------------------------------------- |
| `claude`   | Claude Code    | `@agentclientprotocol/claude-agent-acp` | `claude`, then /login; or `ANTHROPIC_API_KEY`                           |
| `codex`    | Codex          | `@agentclientprotocol/codex-acp`        | `codex login`; or `OPENAI_API_KEY`                                      |
| `grok`     | Grok Build     | your own `grok` CLI (or `cursor-agent`) | `grok login`; or `XAI_API_KEY` (`cursor-agent login` for classic CLI)   |
| `agy`      | Antigravity    | `agy acp`                               | Sign in with `agy`, or export `GEMINI_API_KEY` before running `connect` |
| `opencode` | OpenCode       | `opencode-ai`, `opencode acp`           | `opencode auth login` for providers that require it                     |
| `pi`       | Pi             | `@openma/pi-acp`                        | `pi`, then /login; or its provider's API key                            |
| `copilot`  | GitHub Copilot | `@github/copilot --acp`                 | `copilot login`                                                         |
| `gemini`   | Gemini CLI     | `@google/gemini-cli --acp`              | Sign in through Gemini CLI or set `GEMINI_API_KEY`                      |

Antigravity CLI 1.5.0 or later includes ACP. When `GEMINI_API_KEY` is set in
the terminal running `connect`, the MCP server selects Antigravity's Gemini API
key sign-in method. Otherwise Antigravity uses its existing sign-in.

Gemini CLI 0.70.0 or later is required. Older versions repeat earlier answers
in a new reply when a chat is continued, or cannot load the QuestDB tools on
Node.js 26. If yours came from npm, `npm install -g @google/gemini-cli@latest`
updates it.

For Gemini CLI, `connect` checks workspace trust before starting the agent
or opening the Web Console. Choose **Trust for this connection** for temporary
access, or **Always trust this folder in Gemini** to save the workspace in
Gemini’s trusted folders and skip the question on future connections.
If a saved **Do not trust** rule applies, the prompt identifies it.
Press Enter or Ctrl+C to cancel the connection.

The agent works like it does in its own CLI: whatever it asks permission for,
the MCP server approves, so file edits and commands run without asking you.
Questions the agent asks you, such as which of a few options to take, appear
in the AI Assistant in place of the message box.

Grok Build is not installed by the MCP server: install the
[Grok Build CLI](https://grok.com/build) (`grok`) yourself. `--agent grok`
(and `--agent grok-build`) prefers `grok` and falls back to a classic
`cursor-agent` CLI; `--agent cursor` prefers classic `cursor-agent` when both
are installed. A classic Cursor CLI needs a March 2026 or later release with
ACP; `cursor-agent update` updates an older one.

OpenCode and Grok Build share MCP servers across sessions. To keep tool calls
in the right conversation, the MCP server runs one process per conversation for
OpenCode, Grok Build, and custom agents launched with `--agent-command`. It
keeps up to four processes, retiring idle ones first. A retired conversation
resumes its session on the next message.

| Argument                  | Description                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `[console-url]`           | The Web Console's address. Default: `$CONSOLE_ORIGIN`, or `http://localhost:9000`.                                  |
| `--agent <name>`          | The agent to run, from the table above. Asks when left out.                                                         |
| `--workspace <dir>`       | The folder the agent works in. Default: `~/.questdb/mcp-server/workspace`.                                          |
| `--agent-command "<cmd>"` | Advanced: run another ACP agent instead, named with `--agent-name <name>`. A relative path starts at the workspace. |
| `--port <n>`              | Advanced: fixed port for the console's connection. Default: `$MCP_BRIDGE_PORT`, or a free one.                      |
| `--no-open`               | Advanced: print the console link without opening it.                                                                |
| `-h`, `--help`            | Print these arguments and exit.                                                                                     |

The QuestDB tools reach the agent as an MCP server named `questdb_console`
on a loopback port, with a separate route per conversation. If you use an HTTP
proxy, the MCP server adds `127.0.0.1` and `localhost` to the agent's
`NO_PROXY`, so the agent reaches the tools directly. If your `NO_PROXY` is
`*`, the agent does not get your proxy variables either. Conversations
keep their agent session across MCP server restarts. If the agent's own
configuration also has a QuestDB MCP server (for example from `setup`), the
agent may pick that one instead; remove it from the agent's configuration
when you use `connect`. To update the pinned packages, edit
`src/scripts/lock-agents.js` and run it; it refuses versions with high or
critical advisories.

## Let your coding agent work from your terminal (`setup`)

### Quick setup (recommended)

The interactive wizard detects your installed coding agents and
registers the QuestDB MCP server with each one:

```bash
npx @questdb/mcp-server-questdb setup
```

It walks you through two steps:

1. **Pick agents**: choose from Claude Code, Codex, Grok Build, Antigravity, OpenCode,
   Pi, GitHub Copilot, and Gemini CLI. Detected agents appear first and are preselected.
2. **Review settings**: optionally set `CONSOLE_ORIGIN` and
   `MCP_BRIDGE_PORT`; press Enter to keep the defaults.

The wizard pins each agent's config to the MCP server version that ran it. Your
QuestDB Web Console expects a specific MCP server version. If you're on an older
console, run the matching version: `npx @questdb/mcp-server-questdb@<version> setup`. The config it writes will launch that same version. (When unsure, connect first; on a version mismatch the agent is told which version to switch to.)
For versions earlier than 0.3.0, use the former package name instead:
`npx @questdb/mcp-bridge@<version> setup`.

You can run `setup` again to change these settings. `setup` and `upgrade`
change only how an existing `questdb` entry starts the MCP server, and keep the
other fields and environment variables you added, like tool limits and
`LOG_LEVEL`. `setup` also turns on an entry that you turned off; `upgrade`
leaves it off.

Codex is the exception: its own `codex mcp add` replaces the whole entry when
the version or a setting changes, or when `setup` turns it on, which removes tool
limits, timeouts and any other settings you added outside `env`. `setup` names
those that Codex lists. It cannot name others, like tool approval modes, so note
them before you run it and add them to `config.toml` again. `upgrade` does not
change a Codex entry that is turned off, as Codex would turn it on.

### Manual setup

Or add it to your MCP client's config by hand (e.g. `~/.claude/.mcp.json`):

```json
{
  "mcpServers": {
    "questdb": {
      "command": "npx",
      "args": ["-y", "@questdb/mcp-server-questdb"]
    }
  }
}
```

### Offline / restricted install (no npx)

Environments that can't run `npx` (no npm registry access, vet-then-vendor
policies) can use the standalone bundle attached to each supported version's
[GitHub Release](https://github.com/questdb/mcp-server-questdb/releases):
a single self-contained `.mjs` file needing only Node ≥ 22. In MCP (`start`)
mode, its only network connections are the local WebSocket to your Web Console
and one request to GitHub for the latest QuestDB skill version, which
`QUESTDB_SKILL_CHECK=0` turns off. In `connect` mode, it also listens on a
loopback HTTP port for QuestDB tools; direct-CLI agents (Grok Build, Antigravity,
OpenCode, GitHub Copilot, Gemini CLI) require no outbound downloads from the MCP
server, while Claude Code, Codex, and Pi install their locked ACP adapter via
`npm` on first use.

Standalone bundles are available starting with MCP server version 0.4.0. All
supported QuestDB Web Console versions request MCP server version 0.4.0 or later.

Download the bundle (`mcp-server-questdb-<version>.mjs`) and
`THIRD_PARTY_NOTICES.txt` from the release, then move the bundle to a
permanent location before setup—do not configure it from
a downloads or temporary directory—and invoke that exact path:

```bash
node /permanent/absolute/path/mcp-server-questdb-<version>.mjs setup
```

Setup writes agent configs that launch the bundle file directly (no npx
involved), so moving or deleting that exact path will prevent the MCP server
from starting. To switch versions, put the matching bundle beside the current
one and run `node /permanent/absolute/path/mcp-server-questdb-<new-version>.mjs upgrade`;
it re-points your agent configs at the new file while keeping env
settings and, except in Codex, the other fields you added. If a configured file was already
moved, run `upgrade` from its new absolute path. `setup` and `upgrade` always write the install style of the
binary you run: a bundle writes file-path configs; npx writes npx configs.

### Environment variables

| Label                 | Value                                   | Default Value                                   | Description                                                                                                                                                                                                                                                |
| --------------------- | --------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSOLE_ORIGIN`      | origin URL                              | selected when connecting                        | QuestDB Web Console origin, from your browser's address bar. The MCP server accepts a console at `localhost` for `127.0.0.1` and the other way round, but each has its own tabs, notebooks and chats.                                                      |
| `MCP_BRIDGE_PORT`     | `1`–`65535`                             | auto-allocated                                  | Sets a fixed port for the MCP server. It binds the port on the first connection attempt. If the port is taken, connecting returns a `bridge_bind_failed` error.                                                                                            |
| `LOG_PATH`            | file path                               | `~/.questdb/mcp-server/logs/<ISO-ts>-<pid>.log` | Override the log file location. It must be a regular file you own, not a link, and the server makes it private (mode `0600`). Otherwise the server logs to the default folder and prints a warning. `/dev/null` (`NUL` on Windows) turns the log file off. |
| `LOG_LEVEL`           | `ERROR` / `WARN` / `INFO` / `DEBUG`     | `INFO`                                          | `DEBUG` adds heartbeats and tool payloads, omitting query rows and redacting the dedicated current-value maps (authored variable definitions can still contain values; review diagnostics before sharing).                                                |
| `QUESTDB_SKILL_CHECK` | `0` / `false` / `off` / `no` to disable | enabled                                         | When a connection starts, reads the latest [QuestDB agent skill](https://github.com/questdb/skills) version from GitHub so the agent can suggest installing or updating it.                                                                                |

## Commands

Your coding agent starts the MCP server for you from the config above, so
you rarely run it by hand. The commands you run:

| Command                                                 | Description                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npx @questdb/mcp-server-questdb [start]`               | Start the MCP server. This is the default when called without arguments.                                                                         |
| `npx @questdb/mcp-server-questdb connect [console-url]` | Let your coding agent work in the Web Console's AI Assistant. [See above.](#let-your-coding-agent-work-in-the-web-consoles-ai-assistant-connect) |
| `npx @questdb/mcp-server-questdb setup`                 | Set up your coding agents to work from your terminal (interactive).                                                                              |
| `npx @questdb/mcp-server-questdb upgrade`               | Update the version your coding agents use.                                                                                                       |
| `npx @questdb/mcp-server-questdb --version`             | Print the version and exit. Alias: `-v`.                                                                                                         |
| `npx @questdb/mcp-server-questdb --help`                | Print the commands and their options, and exit. Alias: `-h`.                                                                                     |

An unknown command exits non-zero with a short error. Pin a version with
`npx @questdb/mcp-server-questdb@<version>`. (Installed on your `PATH`, the
executable is named `mcp-server-questdb`.)

## Connecting to the Web Console

Before any notebook / chart / SQL tool works, your browser has to connect
to the MCP server. If you set `CONSOLE_ORIGIN`, it uses that URL.
Otherwise, include your Web Console URL in your request or the agent will ask for it.
The selected origin applies for the lifetime of the MCP server process.

When the agent needs to connect, it calls `get_pairing_credentials` and
shows you **both**:

- A one-click link — open it in the tab showing your Web Console.
- An address and key — if the link doesn't land in the right tab, click the
  agent status at the bottom of the screen (**Connect agent**), open **Enter
  details manually**, and paste them.

Either way, the Web Console asks you to accept the connection. Accept it and
the agent's next tool call goes through. The Web Console then shows the
agent's name (or "Agent") at the bottom of the screen.

Each MCP server run generates a fresh port and key, held only in
memory. On restart the old credentials stop working — the agent will
surface new ones the next time it needs to connect.

## Logs

The MCP server writes to stderr and to a log file. `connect` shows only
warnings and errors in its terminal; the log file has every line. Tail the
newest:

```bash
tail -F "$(ls -t ~/.questdb/mcp-server/logs/*.log | head -1)"
```

At default `INFO`:

```
2026-05-15T12:29:27.142Z [INFO] tool_call: run_query
2026-05-15T12:29:27.318Z [INFO] tool_result: run_query (176ms) ok
2026-05-15T12:29:43.011Z [WARN] tool_result: update_cell (15003ms) failed: timeout: the tool call exceeded 15000ms before the paired console returned a result. ...
```

At `DEBUG` (tool payloads as continuation lines; omits query rows and redacts the dedicated current-value maps — authored variable definitions can still contain values, so review diagnostics before sharing):

```
2026-05-15T12:29:27.142Z [INFO] tool_call: run_query
2026-05-15T12:29:27.142Z [DEBUG]   args: {"query":"SELECT count() FROM trades"}
2026-05-15T12:29:27.318Z [INFO] tool_result: run_query (176ms) ok
2026-05-15T12:29:27.318Z [DEBUG]   content: [{"type":"text","text":"..."}]
```

## ChatGPT Desktop plugin

Run `yarn install --immutable` and `yarn package:chatgpt` to create
`out/questdb-chatgpt-<version>.zip` (requires Node.js 22+, Yarn, and Python 3).
The ChatGPT plugin caps logging at `INFO`, including when `LOG_LEVEL=DEBUG`.
It also turns off the QuestDB skill check.
The ZIP includes the local stdio server and its dependencies. ChatGPT Desktop
launches it with `node` on the user's PATH. You can supply your Web Console URL in chat when connecting.
See the [plugin privacy policy](chatgpt/PRIVACY.md).

## License

Apache-2.0.
