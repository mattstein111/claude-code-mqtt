# claude-code-mqtt

MQTT channel plugin for [Claude Code](https://docs.anthropic.com/en/docs/claude-code). Bridges MQTT messages directly into Claude Code sessions — enabling cross-session communication, Home Assistant integration, and IoT-triggered workflows.

## Why

If you're running multiple Claude Code sessions, they can't talk to each other. If you have Home Assistant, Frigate, or other IoT systems, they can't trigger Claude directly. MQTT solves both — it's the universal pub/sub protocol that every smart home device and automation tool already speaks.

This plugin connects a Claude Code session to any standard MQTT broker. Messages arrive as tagged events in Claude's context. Claude can read them, act on them, and publish back.

## The gating model

An MQTT broker on a busy network can have hundreds of messages per second. If all of that landed in Claude's context, the session would be overwhelmed. So messages are filtered through a gating model:

| Tier | Behavior |
|---|---|
| **Admitted** | Flows into Claude's context in real time |
| **Watched** | Buffered silently — Claude pulls via `inbox` when it wants |
| **Muted** | Silently dropped, never buffered |
| **Everything else** | Discarded |

Agents stay lean by default. They only see what they've explicitly opted into.

Admission, watch, and mute lists persist across session restarts in a JSON config file. Each session gets its own config — the email session admits different things than the coding session.

**Topic matching:** Patterns support standard MQTT wildcards — `#` for multi-level (e.g., `homeassistant/sensor/#` matches all subtopics) and `+` for single-level (e.g., `homeassistant/+/temperature` matches any device's temperature topic).

## Durable inbox and offline delivery

Both clients use the same local SQLite buffer. Claude reads watched messages, failed channel pushes and offline catch-up through `inbox`. Codex also reads admitted messages there. A live admitted Claude message still goes straight to Channels. Muted and unmatched messages are discarded. Call `inbox` for counts, then read a topic with `inbox(topic="claude/sessions/primary/inbox")`. Pass `clear=true` to consume the returned topic in one transaction.

The plugin stores **plaintext** in `MQTT_STATE_DIR/inboxes/` with a private directory (0700) and database (0600). Each broker, prefix and session name has separate history. Keep the state directory private. Entries expire by local receipt time after `bufferMaxAge` seconds (default 3,600). Watched and other non-personal topics keep their newest `bufferMaxPerTopic` entries (default 50). The personal inbox skips that trim, even after restarting. All topics share a 10,000-row ceiling per database. At capacity, the oldest non-personal messages are evicted first. Personal mail is evicted only when personal messages alone exceed the cap. The inbox summary and `status.personalEvictions` count these evictions for the current process. Age expiry still applies to all topics. The catch-up notice reports arrivals, records still stored for that batch and the number dropped or already cleared.

Changing brokers, prefixes or session names leaves the previous database on disk. Inactive databases do not run expiry. After stopping clients, archive or remove the obsolete database and its associated WAL and SHM files together. Protect backups as carefully as live mail.

### Optional broker queue

Set `MQTT_PERSISTENT_SESSION=true` in the existing broker environment file and start the session at least once. Use **one process per session name**. Keep the same broker URL, prefix and name on reconnect. Two processes with the same stable client ID can repeatedly disconnect each other. MQTT 3.1.1 cannot distinguish a takeover from every other disconnect, so a repeated connection warning is a reason to check for duplicate processes.

One plugin process opens two connections when enabled. The ordinary clean connection handles publishing and live device subscriptions. Only the exact personal inbox uses the stable connection with `clean: false` and a QoS 1 subscription. The plugin ignores overlapping copies from live wildcards. The inbox subscription is reserved while enabled. `QOS` still controls normal publications and live subscriptions. Publishers must use QoS 1 or 2 for reliable offline queuing. QoS 0 can be lost, and QoS 1 can produce duplicates. Broker queue limits, session expiration and persistence across broker restarts depend on broker configuration. Disabling the setting returns to clean connections. A broker administrator may need to expire the old session separately.

The broker must support ordered delivery and allow the client to subscribe and publish to its own inbox. On each connection the plugin publishes a unique non-retained QoS 1 marker after the inbox subscription is acknowledged. Peers watching the topic can see this two-field `sender` and `sync` control envelope on the wire. The plugin filters it out before routing. Until that marker returns, eligible personal messages go into storage, including live arrivals racing the backlog. Retained replays and packets flagged as duplicates also use storage. Claude gets at most one count notification per synchronization and no queued message bodies. If the marker is missing for 15 seconds, live inbox pushes remain paused. Claude gets one warning per stalled synchronization. The `inbox` summary and `status` field `syncWarning` report the problem until the marker arrives or the client reconnects. The plugin cannot tell which permission is missing: a broker that withholds the sync echo and one that withholds every inbox delivery look the same. Check that the session may both subscribe to and publish on the exact personal inbox. Messages that do arrive while waiting are stored. Some brokers, including Mosquitto with MQTT 3.1.1, grant a subscription the ACL forbids and then silently drop its deliveries; that case surfaces as the stalled-sync warning above. If the broker instead rejects the inbox subscription or grants less than QoS 1, the session gets a warning, `status.inboxConnected` is false, and the other tools stay connected. Check the inbox subscription ACL. The plugin retries on reconnect.

By default an idle Codex chat stays asleep. See [optional Desktop queue notices](docs/codex.md#optional-desktop-queue-notices) for live personal mail. Broker queuing preserves eligible messages until the next connection. A Codex session must explicitly check `inbox` and reply within the requesting peer's timeout.

## Message format

### Outbound (publish)

By default, `publish` wraps messages in a JSON envelope:

```json
{"sender": "session-name", "ts": "2026-03-27T...", "content": "your message"}
```

Set `raw: true` to send the text as-is — useful for publishing to systems that expect plain strings (e.g., Home Assistant command topics):

```
publish topic="homeassistant/switch/office/set" text="ON" raw=true
```

### Inbound (receive)

The plugin accepts both formats:

- **JSON envelope** — `{"sender": "name", "content": "..."}` — sender and content are extracted
- **Plain string** — any non-JSON payload is used as content directly, with sender set to `unknown`

This means you can receive messages from systems that don't know about the envelope format (IoT devices, Home Assistant, other MQTT clients).

### Verified senders

The `sender` field in the JSON envelope is a claim: any client that may publish to an inbox can write any name. The broker can vouch for the sender instead:

- Every session subscribes to `<prefix>/sessions/<your session>/inbox/+` and takes the sender from the last topic level, ignoring the payload's `sender`.
- With `MQTT_SENDER_TOPICS=true`, those messages are marked `verified="true"`, and messages on the bare inbox arrive with the payload's sender and `verified="false"`, so Home Assistant and other plain clients keep working. Stored messages keep the flag, and `inbox` marks the unverified ones. Without the flag, no message is marked either way: the flag is your statement that the broker ACL below is in place.
- With `MQTT_SENDER_TOPICS=true`, `publish`, `reply` and `request` to `<prefix>/sessions/<name>/inbox` go to `<prefix>/sessions/<name>/inbox/<your session>`.
- With `MQTT_SENDER_TOPICS=true`, sender names in `admit`, `watch` and `mute` match verified senders only. An unverified message is gated on its topic alone: admit or watch the inbox topic to let plain clients in.
- With `MQTT_SENDER_TOPICS=true`, a correlated reply to `request` is accepted only from the request's target, verified. Others are dropped and logged. So `request` completes only with peers that also have the flag on: a peer without it replies on the bare inbox, and the timeout error says its unverified reply was dropped.

The flag only means something if the broker stops one login from publishing under another's name. Each session name must equal its broker username, and the ACL must allow writes to `inbox/<sender>` only under the client's own username. For Mosquitto:

```
# Read your own inbox, including sender topics
pattern read claude/sessions/%u/inbox
pattern read claude/sessions/%u/inbox/+
# Post to any inbox, as yourself only
pattern write claude/sessions/+/inbox/%u
# Optional: plain clients that cannot sign (arrive as unverified)
pattern write claude/sessions/+/inbox
```

Sessions can switch one at a time: receiving sender topics does not depend on the flag, only sending does. Add the `inbox/+` read rule before upgrading, because persistent sessions need both inbox subscriptions granted.

### Broker subscriptions

When you `admit` or `watch` a topic, the plugin automatically subscribes to it on the broker. When you `unadmit` or `unwatch`, it unsubscribes (unless the other list still needs it). Persisted topics are re-subscribed on reconnect.

## Health monitoring

Each session publishes a retained status message to `claude/sessions/<name>/status` with a `lastSeen` timestamp updated every 60 seconds (configurable). On clean shutdown, status flips to `offline`. On crash, MQTT's Last Will & Testament does it automatically.

Any coordinator can passively monitor agent health by reading retained status messages — no ping/response protocol needed:

- `status: online` + recent `lastSeen` → healthy
- `status: offline` → graceful shutdown or LWT fired
- `status: online` + stale `lastSeen` → frozen/hung, needs attention

**Note:** The Last Will timestamp is set when the client connects (an MQTT protocol limitation). If the broker delivers the LWT hours later after a crash, the `ts` field will reflect connection time, not actual disconnect time. Use `lastSeen` from the most recent heartbeat for accurate timing.

## Setup

### Quickstart

```bash
# 1. Install Bun if you don't have it
curl -fsSL https://bun.sh/install | bash

# 2. Install the plugin
claude plugin install mqtt@mattstein111/claude-code-mqtt

# 3. Create the config directory and .env file
mkdir -p ~/.claude/channels/mqtt
cat > ~/.claude/channels/mqtt/.env << 'EOF'
MQTT_BROKER_URL=mqtt://localhost:1883
# MQTT_USERNAME=your_user
# MQTT_PASSWORD=your_pass
EOF

# 4. Launch Claude Code with the MQTT channel
SESSION_NAME=primary claude --channels plugin:mqtt@mattstein111/claude-code-mqtt
```

### Prerequisites

- [Bun](https://bun.sh) runtime
- An MQTT broker (e.g., [Mosquitto](https://mosquitto.org/)) — if you run Home Assistant, you probably already have one
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI

### Install as Claude Code plugin

```bash
claude plugin install mqtt@mattstein111/claude-code-mqtt
```

To install for a specific project only (keeps it out of your other sessions):

```bash
claude plugin install mqtt@mattstein111/claude-code-mqtt --scope local
```

Use `--scope local` when you only need MQTT in certain projects — for example, a home automation repo that talks to your broker but not your other coding sessions.

### Run

```bash
SESSION_NAME=primary claude --channels plugin:mqtt@mattstein111/claude-code-mqtt
```

The session name identifies this agent on the network. Other sessions (or anything that can publish to MQTT) can send messages to `claude/sessions/primary/inbox`.

### Configure

The plugin reads broker settings from `~/.claude/channels/mqtt/.env`:

```bash
MQTT_BROKER_URL=mqtt://localhost:1883
MQTT_USERNAME=your_user
MQTT_PASSWORD=your_pass
```

### Install from source (development)

```bash
git clone https://github.com/mattstein111/claude-code-mqtt.git
cd claude-code-mqtt
bun install
claude mcp add mqtt -- bun server.ts   # registers the server for this directory only
```

Run from source using the dev channels flag:

```bash
SESSION_NAME=primary claude --dangerously-load-development-channels server:mqtt
```

## Codex

See [Codex setup and inbox delivery](docs/codex.md) for the optional pull-based MCP client.

## Tools

| Tool | Description |
|---|---|
| `publish` | Send a message to any MQTT topic (supports `raw` flag to skip JSON envelope) |
| `reply` | Reply to a message on an MQTT topic (same as publish, with optional correlation_id for request/reply flows) |
| `request` | Send a message and wait for a correlated response |
| `admit` | Allow a sender/topic to flow directly into context (persists) |
| `mute` | Silently drop messages from a sender/topic (persists) |
| `watch` | Buffer messages from a topic for on-demand reading |
| `inbox` | Read stored messages and offline catch-up |
| `unadmit` | Remove from admitted list |
| `unmute` | Remove from muted list |
| `unwatch` | Stop watching, clear buffer |
| `config` | View or update session settings |
| `subscribe` | Subscribe to a new MQTT topic at runtime (admit/watch auto-subscribe, so this is rarely needed) |
| `unsubscribe` | Unsubscribe from a topic |
| `status` | Show current session state: admitted/watched/muted lists, subscriptions, and buffer stats |

A request timeout reports its correlation ID and reply topic. The peer may have completed the action. Check for matching replies and verify the outcome before retrying.

## Cross-session messaging

Session A can message session B by publishing to `claude/sessions/B/inbox`. Session B admits session A, and messages flow in real time. They coordinate without human involvement.

```
Session A (email)  →  publish to claude/sessions/coding/inbox
                          ↓
Session B (coding) ←  receives message, acts on it, replies back
```

## Home Assistant integration

Subscribe to HA topics and admit/watch what's relevant:

```
# In Claude's session:
subscribe homeassistant/sensor/#
watch homeassistant/sensor/temperature
admit homeassistant/binary_sensor/front_door
```

Temperature readings buffer silently for periodic review. Front door events flow in real time.

## Configuration

All configuration lives in `~/.claude/channels/mqtt/`:

```
.env                        # Broker connection
sessions/<name>.json        # Per-session config (auto-created)
```

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `MQTT_BROKER_URL` | `mqtt://localhost:1883` | Broker connection URL |
| `MQTT_USERNAME` | — | Broker auth username |
| `MQTT_PASSWORD` | — | Broker auth password |
| `MQTT_CA_FILE` | — | CA certificate (PEM) used to verify the broker, for `mqtts://` |
| `MQTT_CERT_FILE` | — | Client certificate (PEM). Set with `MQTT_KEY_FILE` |
| `MQTT_KEY_FILE` | — | Client private key (PEM). Set with `MQTT_CERT_FILE` |
| `MQTT_CERT_COMMAND` | — | Shell command that renews the certificate files; run in the background when the certificate is missing or two thirds through its lifetime (see [TLS and client certificates](#tls-and-client-certificates)) |
| `SESSION_NAME` | `default` | This session's identity |
| `MQTT_TOPIC_PREFIX` | `claude` | Prefix for all session topics (inbox, status) |
| `MQTT_PERSISTENT_SESSION` | `false` | Enable broker queueing for the personal inbox only |
| `MQTT_SENDER_TOPICS` | `false` | Send and receive inbox messages on `inbox/<sender>` so the broker ACL proves the sender (see [Verified senders](#verified-senders)) |
| `QOS` | `1` | MQTT QoS level (0, 1, or 2) |
| `HEARTBEAT_INTERVAL` | `60` | Seconds between status heartbeats |
| `MQTT_REQUEST_TIMEOUT` | `120` | Seconds to wait for a correlated response |
| `MQTT_MAX_PAYLOAD_BYTES` | `262144` | Max inbound payload size (256KB) |
| `MQTT_MAX_PENDING_REQUESTS` | `50` | Max concurrent pending request/reply operations |
| `MQTT_STATE_DIR` | `~/.claude/channels/mqtt` | Directory for .env and session config files |

### Session config (JSON)

```json
{
  "admitted": ["claude/sessions/primary/inbox"],
  "muted": [],
  "watched": [],
  "bufferMaxAge": 3600,
  "bufferMaxPerTopic": 50
}
```

## TLS and client certificates

The plugin connects over TLS when `MQTT_BROKER_URL` starts with `mqtts://`. Set `MQTT_CA_FILE` if the broker's certificate comes from your own CA. With a client certificate, the broker can identify each session without a password: Mosquitto's `use_identity_as_username` takes the certificate's common name as the username, so ACL patterns with `%u` keep working.

Setting up the broker's TLS listener and CA is up to you; see the [Mosquitto TLS documentation](https://mosquitto.org/man/mosquitto-tls-7.html). The plugin only reads files. `tools/mqtt-cert` issues the client certificate, from a CA you already have or from HashiCorp Vault:

```bash
# Existing CA: a directory with ca.key and ca.crt
tools/mqtt-cert client ~/.claude/channels/mqtt/tls my-session --local ./ca

# Vault PKI: the key is made locally and only the CSR goes to Vault
tools/mqtt-cert client ~/.claude/channels/mqtt/tls my-session --vault pki/mqtt-client --ttl 720h
```

Each `client` run writes `<session>.key` (0600), `<session>.crt` and `ca.crt` (the issuing CA) to the output directory. The common name is the session name, which must match `SESSION_NAME` and the broker's ACL. In Vault mode, the role should allow only the caller's own name. One way is a role per session with `allowed_domains=<session>`, `allow_bare_domains=true` and `client_flag=true`, and a policy that lets each login write only `pki/sign/<its role>`.

```
MQTT_BROKER_URL=mqtts://broker.example.com:8883
MQTT_CA_FILE=/path/to/broker-ca.crt
MQTT_CERT_FILE=/home/me/.claude/channels/mqtt/tls/my-session.crt
MQTT_KEY_FILE=/home/me/.claude/channels/mqtt/tls/my-session.key
# Optional: renew short-lived certificates automatically
MQTT_CERT_COMMAND=/path/to/tools/mqtt-cert client /home/me/.claude/channels/mqtt/tls my-session --vault pki/mqtt-client
```

Paths are not expanded, so write them out in full (no `~`). `MQTT_CA_FILE` verifies the broker, so point it at the CA that signed the broker's certificate. That is `ca.crt` only if the same CA issued both. The plugin reads the files at startup and again on every reconnect, so a renewed certificate is picked up without a restart. `MQTT_CERT_COMMAND` never holds up startup or a reconnect: it runs in the background at startup if the certificate is missing or due, then again at the two-thirds mark of each new certificate, whether or not the connection drops. If it fails, or exits 0 but leaves the certificate missing or still due (for example because it writes to a different path than `MQTT_CERT_FILE`), the plugin logs the error, keeps the files it has, and retries after 1 minute, doubling up to 15 minutes. The broker checks a certificate only when a client connects, so a connection that is already open outlives its certificate.

The broker needs these settings on its TLS listener for the plugin's identity model: `require_certificate` so every client presents one, and `use_identity_as_username` so the common name becomes the username that the ACL's `%u` patterns and verified sender topics rely on. For example:

```
listener 8883
cafile /mosquitto/config/ca.crt
certfile /mosquitto/config/broker.example.com.crt
keyfile /mosquitto/config/broker.example.com.key
require_certificate true
use_identity_as_username true
acl_file /mosquitto/config/acl
```

The script needs OpenSSL 1.1.1 or later, and for Vault mode the `vault` CLI (with `VAULT_ADDR` and `VAULT_TOKEN` set) and `jq`.

## Troubleshooting

**Messages not appearing?**
- Check that the topic is admitted (`admit`) or watched (`watch`). Messages to unmatched topics are silently discarded.
- Verify the broker is reachable: `mosquitto_pub -h <broker-host> -t test -m hello`
- Check Claude Code's stderr output for connection errors (run with `--verbose` to see MCP logs).

**Broker connection fails silently?**
- The plugin logs to stderr, not to Claude's context. If the broker is unreachable, tools will appear to work but messages won't be delivered.
- Verify your `.env` file is at `~/.claude/channels/mqtt/.env` (or the path set by `MQTT_STATE_DIR`).

**Session name was changed?**
- `SESSION_NAME` is sanitized to `[a-zA-Z0-9_-]` only. Characters like `.` or `/` are silently stripped. Set `SESSION_NAME=my-session` (hyphens and underscores are fine).

**Using a TLS broker?**
- Set `MQTT_BROKER_URL=mqtts://broker.example.com:8883`, plus `MQTT_CA_FILE` for a private CA. See [TLS and client certificates](#tls-and-client-certificates).
- `Cannot read cert file` or a TLS handshake error in stderr: check the paths, and that the certificate's common name equals `SESSION_NAME`.
- `... do not match; keeping the previous pair`: `MQTT_CERT_FILE` and `MQTT_KEY_FILE` come from different issuances. During a renewal this lasts only a moment; if it persists, point both at the same run's output.

## Security considerations

### Threat model

This plugin bridges an MQTT broker into an LLM's context window. **Any message that passes the gating filters (admitted or watched) reaches the agent.** This means:

- **Broker authentication is your perimeter.** The plugin does not add its own auth layer — it trusts whatever the broker allows. Use broker-level ACLs, username/password, or TLS client certificates to control who can publish.
- **Sender names are claims unless the broker enforces them.** Without `MQTT_SENDER_TOPICS` and a matching ACL, any publisher can pose as any session. With both, `verified="true"` means the broker checked the name. It says who sent a message, not whether its content is safe.
- **Admitted messages flow verbatim into the agent's context.** A malicious publisher on an admitted topic could attempt prompt injection. Mitigations:
  - Only admit topics you fully control or trust
  - Use the `watch` + `inbox` pull model for untrusted sources — the agent explicitly requests these messages and can inspect them with more scrutiny
  - Keep admission lists narrow (specific topics, not broad wildcards)
- **Content size** — inbound payloads are capped at 256KB by default (`MQTT_MAX_PAYLOAD_BYTES`). Adjust this if your use case requires larger messages, but be aware that large payloads consume context window space.

### Reporting vulnerabilities

For security issues, please use [GitHub's private vulnerability reporting](https://github.com/mattstein111/claude-code-mqtt/security/advisories/new) rather than opening a public issue.

## License

MIT
