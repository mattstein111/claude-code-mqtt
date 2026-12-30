# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed
- Opening a clone of this repo in Claude Code no longer shows a failed `mqtt` server. The plugin's server is now defined in `plugin.json`; the root `.mcp.json` was also loaded as project config, where `${CLAUDE_PLUGIN_ROOT}` is not set. To run from source, register the server once with `claude mcp add mqtt -- bun server.ts` (#71).

## [0.8.0] - 2026-12-30

### Added
- Optional Codex foreground inbox owner and private socket clients for a single named conversation. Set `MQTT_CODEX_RESUME=true` to request local daemon resume after queueing (#64). A `--codex` process with `MQTT_CODEX_THREAD` set now takes a per-inbox lock, so a second process for the same inbox, such as another Desktop conversation, exits at startup. Before, it duplicated subscriptions and inbox writes. Give other conversations their own named inbox, or connect them through the host.
- Opt-in live personal inbox notices for Codex via `MQTT_CODEX_THREAD`, `MQTT_CODEX_CLI` and `MQTT_CODEX_SENDERS` (#58). Check `status.queueWake` for dispatch counters. `MQTT_CODEX_ALLOW_UNVERIFIED` allows spoofable sender names to trigger model usage on legacy brokers. See [Codex setup](docs/codex.md).

### Security
- Upgraded `mqtt` from 5.18.0 to 5.18.1 (#62). It fixes [GHSA-2xf5-7hjp-m672](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-2xf5-7hjp-m672) (high, TLS through a SOCKS proxy) and [GHSA-vqph-33jr-fw49](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-vqph-33jr-fw49) (low, MQTT 5 topic aliases and reserved topic names). Neither affects the plugin, which connects with MQTT 3.1.1 and no proxy. It also closes the connection properly when `end()` runs before the CONNACK.

### Changed
- `@modelcontextprotocol/sdk` 1.32.3 (#63). Its changes are in the HTTP transports; the plugin uses stdio.

## [0.7.0] - 2026-12-30

### Added
- TLS client certificates: `MQTT_CA_FILE`, `MQTT_CERT_FILE` and `MQTT_KEY_FILE`, reread on every reconnect, and an optional `MQTT_CERT_COMMAND` that renews the files in the background once two thirds of the certificate's lifetime has passed, backing off after a failure. `tools/mqtt-cert` issues client certificates from an existing CA or by having Vault PKI sign a locally made key; broker PKI stays with the broker.

## [0.6.1] - 2026-12-18

### Security
- Upgraded `mqtt` from 5.17.0 to 5.18.0 (#54). Before it, publishing to a topic over 65,535 bytes left a partial packet on the wire, and the session could not reconnect until it restarted ([GHSA-pvrg-p9m2-7qv5](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-pvrg-p9m2-7qv5), high). A `reply_to` in an untrusted message could trigger this. The release's two MQTT 5-only advisories don't affect the plugin, which connects with MQTT 3.1.1.

### Fixed
- `publish`, `reply`, `request`, `subscribe`, `unsubscribe`, `admit`, `unadmit`, `watch` and `unwatch` now refuse a topic or pattern over MQTT's 65,535-byte limit with a tool error. Before, `publish` reported success for a message mqtt.js 5.18 had refused. Publish errors mqtt.js reports are now logged (#55).

## [0.6.0] - 2026-12-17

### Added
- Broker-verified senders (#48). Every session receives on `inbox/<sender>` and takes the sender from the topic. With `MQTT_SENDER_TOPICS=true` a session marks messages `verified`, sends on `inbox/<sender>`, matches sender names in admit/watch/mute against verified senders only, and accepts correlated replies only from the verified request target (a timeout says when an unverified reply was dropped). Needs a broker ACL that limits each login to its own name.

### Changed
- Every session now subscribes to `<prefix>/sessions/<name>/inbox/+` as well as its inbox, even with `MQTT_SENDER_TOPICS` off. Without the flag, messages on that topic take their sender from the topic and carry no `verified` mark. Upgrade note for `MQTT_PERSISTENT_SESSION=true`: if your broker rejects subscriptions it does not allow (rather than filtering on delivery, as Mosquitto does), add a read rule for `inbox/+` before upgrading, or the inbox reports a sync warning (#48).

## [0.5.0] - 2026-12-17

### Security
- Upgraded `mqtt` from 5.15.1 to 5.17.0 (#40). It fixes client bugs a malicious or misbehaving broker could trigger: a SUBACK with the wrong number of return codes crashed the process ([GHSA-rj8f-4655-cgg2](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-rj8f-4655-cgg2), high); a duplicate CONNACK reset session state mid-connection ([GHSA-8phv-jwjm-93rr](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-8phv-jwjm-93rr), medium); and after a malformed packet the connection stayed open, so payload bytes could be read as packets ([GHSA-c7vh-4qgc-w67h](https://github.com/mqttjs/MQTT.js/security/advisories/GHSA-c7vh-4qgc-w67h), low). The plugin connects with MQTT 3.1.1, so the MQTT 5-only advisories fixed in the same releases don't affect it (#43).

### Added
- Codex pull mode with buffered admissions and JSON-line inbox results including request metadata (#25). Codex reads messages by calling `inbox`; nothing wakes an idle Codex chat. See [docs/codex.md](docs/codex.md).
- Durable SQLite inbox for both clients and optional broker queueing for personal messages with count-only Claude catch-up (#30).

### Changed
- Request timeouts now include the correlation ID and reply topic so callers can check the outcome before retrying (#29).
- Upgrade note for all users: watched messages and other buffered content now persist in plaintext SQLite files even when broker queueing is disabled. Old broker and session databases require manual cleanup (#30).
- Upgraded `@modelcontextprotocol/sdk` to 1.32.2 and TypeScript to 6.x (#39, #41).

## [0.4.1] - 2026-12-12

### Fixed
- Server failed to start on a fresh install (`Module not found "./server.ts"`): `.mcp.json` used a relative path, and Claude Code spawns plugin servers in the project directory. Now launches with `bun run --cwd ${CLAUDE_PLUGIN_ROOT} ... start`, the pattern the official Discord plugin uses (#23)
- `start` script runs `bun install --no-summary` first, so a plugin cache without `node_modules` repairs itself
- marketplace.json version was stale (0.3.0)

## [0.4.0] - 2026-04-02

### Added
- `+` single-level wildcard support in gating patterns (MQTT standard)
- `status` tool for session introspection (admitted/watched/muted lists, subscriptions, buffer stats)
- Periodic buffer sweep to evict expired messages
- Unit tests for `matchesPattern` and `.env` parser
- `unwatch` now cleans up buffered messages by sender+topic

### Changed
- Robust `.env` parser: handles quotes, comments, and `=` in values
- `reply` and `publish` tools now have feature parity
- Version reported from `package.json` instead of hardcoded
- Cleaner shutdown sequence

### Fixed
- Plugin manifest version synced with package.json

## [0.3.0] - 2026-03-27

### Added
- Raw publish mode (`raw: true`) to send messages without JSON envelope
- Auto-subscribe: `admit` and `watch` now automatically subscribe on the broker
- Input validation on all tool parameters
- Shutdown timeout (5s) to prevent hanging on broker disconnect
- Security documentation with threat model
- CONTRIBUTING.md, LICENSE, CHANGELOG.md
- Plugin packaging (.claude-plugin manifest)

### Changed
- Default max payload size reduced from 20MB to 256KB
- Correlation IDs now use full UUID instead of truncated 8-char
- `uncaughtException` handler now exits instead of continuing
- Wildcard matching tightened: `#` requires preceding `/`
- Config values validated (positive integers with upper bounds)
- `unadmit` response correctly indicates whether messages will be buffered or discarded

### Fixed
- Non-JSON inbound messages were silently dropped (#10)
- Admitted/watched topics were not subscribed on the broker (#12)

## [0.2.0] - 2026-03-26

### Added
- Request/reply tool with correlation ID tracking
- Health monitoring via retained status messages
- Last Will and Testament for crash detection
- Configurable buffer limits (max age, max per topic)
- Session name sanitization (path traversal prevention)

### Changed
- Switched from push to pull model for buffered messages

## [0.1.0] - 2026-03-25

### Added
- Initial release
- Three-tier gating model (admit/watch/mute)
- MQTT bridge with MCP channel protocol
- Per-session persistent configuration
- Cross-session messaging
