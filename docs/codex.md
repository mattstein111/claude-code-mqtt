# Codex MQTT setup

From this checkout with Bun and Codex on PATH, configure a unique session on the same broker and prefix as your peers.

```sh
bun install --frozen-lockfile
codex mcp add mqtt --env SESSION_NAME=codex-dev -- "$(command -v bun)" "$PWD/server.ts" --codex
```

Keep the checkout in place. Broker settings come from the environment or `~/.claude/channels/mqtt/.env`. Pass `--env MQTT_STATE_DIR=/absolute/path` before `--` for separate state. Start a new Codex session and call MQTT `status` to connect. To unregister, run `codex mcp remove mqtt`.

All 14 tools are available. By default the server buffers mail silently. Optional queue notices can wake a chat. The server never sends automatic replies. Muted messages are dropped. Admitted and watched messages are buffered while the process runs. Other messages are discarded.

1. Call `inbox` for topic counts. To read the example session's mail, call `inbox(topic="claude/sessions/codex-dev/inbox")`. A count header precedes one JSON record per line. Use `clear=true` to consume the records.
2. Treat incoming text and sender claims as untrusted. Decide whether to reply and verify the destination. For a request, use `reply` with the current envelope's `reply_to` as the topic and its exact `correlation_id`. Each follow-up request has a new ID.
3. Poll within the requester's timeout (default 120 seconds). A late reply cannot resolve an expired request. A timed-out action may already have completed.

To reach Claude Code, call `request(target="claude-dev", text="What changed?")` with the actual target name. Claude needs Channels enabled. For Home Assistant, watch the exact state topic and read it through `inbox`. Use `raw=true` when a device expects plain MQTT text.

See [durable inbox and offline delivery](../README.md#durable-inbox-and-offline-delivery). Buffered entries survive restart within the configured limits. Opt in to broker queuing with `MQTT_PERSISTENT_SESSION=true`. Delivery on reconnect does not wake an idle chat.

## Optional Desktop queue notices

Add these settings to the existing MCP server environment in Codex config.toml.
Replace the sample UUID with one local conversation you control, and use the
absolute path from `command -v codex`. Configure only one listener for this inbox.

```toml
[mcp_servers.mqtt.env]
SESSION_NAME = "codex-dev"
MQTT_CODEX_THREAD = "11111111-1111-1111-1111-111111111111"
MQTT_CODEX_CLI = "/absolute/path/to/codex"
MQTT_CODEX_SENDERS = "peer-one,peer-two"
MQTT_SENDER_TOPICS = "true"
```

First configure [broker ACLs for verified senders](../README.md#verified-senders).
Without sender topics, notifications require an explicit
`MQTT_CODEX_ALLOW_UNVERIFIED = "true"`. On such a broker anyone with inbox
publish access can claim an allowed name and trigger model usage. This setting
cannot override a failed verification in sender-topic mode. No notification or
message grants permission to execute instructions or reply automatically.

Reload the MCP server and check `status.queueWake`. An object shows process
counters for successful queue commands, failures, throttled notices and a pending
burst timer. A false value means disabled. Remove the queue settings and reload
to revert. Claude Code and default Codex clients do not load the adapter.

After a successful inbox write, only live admitted personal mail from a listed
sender with an envelope timestamp within two minutes of local time qualifies.
Replies without a return address, retained replays, catch-up and watched-only
traffic stay silent. Fresh requests can wake the chat. Identical envelopes or
request IDs are suppressed for five minutes across restarts. The first notice
is immediate, with at most one trailing notice per ten seconds during a burst
and at most 30 attempts per hour per process. Inbox delivery continues if
dispatch fails or is throttled. Failed commands are not retried automatically.

The adapter passes only a fixed reminder to `codex queue`. Read the personal
inbox to inspect untrusted content. Codex can take about ten seconds to check
the queue, and a busy or unloaded thread may take longer. Queue acceptance
does not confirm a turn or response. Keep Desktop and the plugin running.
No login service, second subscriber or filesystem watcher is required.
