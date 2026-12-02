# QuestDB plugin for ChatGPT Desktop

The plugin connects ChatGPT Desktop to a QuestDB Web Console you choose. A bridge on your computer forwards tool calls to the paired browser tab. The Web Console executes database operations using your existing QuestDB session.

## What the integration shares

ChatGPT sends the bridge the arguments for each tool call. Depending on the task, these can include SQL and its literal values, notebook text, table and column names, or chart settings. The bridge sends the tool response back to ChatGPT. A schema lookup can return table definitions. A query can return database values, including personal data present in the rows you request. Notebook and workspace tools can return cell text, configuration, and recent edits when requested.

Pairing sends the local bridge address, a live pairing token, and a link containing the token to ChatGPT so it can show you how to connect. The token remains valid until the bridge process exits. A shared conversation may include the link and token.

## Recipients and storage

Your configured QuestDB instance receives database requests from the Web Console. OpenAI receives tool responses as part of your ChatGPT conversation. Your ChatGPT account or workspace settings govern conversation retention and deletion. Database and notebook changes persist according to your QuestDB and Web Console settings. The bridge keeps pairing and in-flight request state in process memory.

When Web Console telemetry is enabled, the console can record pairing decisions, permission levels, tool names and outcomes, and notebook or cell identifiers. QuestDB describes its telemetry and configuration controls in its [telemetry documentation](https://questdb.com/docs/configuration/telemetry/).

The bridge writes diagnostic logs to the local machine and to the desktop host's standard error stream. Operational logs include tool names, success or failure, the console origin, browser user agent, bridge versions, local listener and log-file locations, and the session ID on reconnect. A browser launch error may include the pairing URL. The ChatGPT plugin caps logging at INFO. The plugin does not write tool arguments or response payloads to its debug log. The bridge keeps up to ten log files in its default log directory when pruning at startup. If you configure a custom log path, you control its retention.

## Your controls

Use the Web Console's MCP connection controls to review or change schema, read, and write permissions, or disconnect the bridge. Restarting the bridge invalidates its pairing token. You can delete local log files and manage shared links and conversations through ChatGPT. Your database administrator controls access and retention on your QuestDB instance.

For privacy questions or requests concerning data held by QuestDB, contact privacy@questdb.io. The broader QuestDB and OpenAI notices describe their respective services. [QuestDB Privacy Notice](https://questdb.com/privacy-notice/) · [OpenAI Privacy Policy](https://openai.com/policies/privacy-policy/)
