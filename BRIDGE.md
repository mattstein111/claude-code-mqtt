# Signed MQTT observations for existing Codex threads

This optional foreground relay appends a signed observation to an existing thread on a **shared Codex App Server**. The next independently started turn can see it. It does not send a visible chat bubble, start a turn, grant permission, or generate a reply. The Claude channel and standalone agent workflows are unchanged.

## Desktop requirement

The target must already be loaded on a server that exposes a user-owned Unix WebSocket to you. Use only a socket you control and have explicitly chosen. Starting a separate server with the same Codex home does not establish that it owns a desktop conversation. If your desktop does not expose a supported shared socket, stop here. This project has no supported way to attach to that chat.

The desktop host provides tools such as `send_message_to_thread` to some sessions. A standalone process cannot assume it has those capabilities. The relay instead uses the documented [Codex App Server API](https://learn.chatgpt.com/docs/app-server). It checks the thread ID and idle status with `thread/read` and appends a single `agent_message` using `thread/inject_items`. It never resumes or creates threads. The idle check is a snapshot and a turn may start concurrently. Desktop rendering, automatic wake-up and live model compatibility depend on the host and provider.

## Configure a trusted route

Use Unix, Node 24.3+ with TypeScript stripping enabled, Bun for installation, OpenSSL 3 and a broker with restricted publisher ACLs. Run `bun install --frozen-lockfile` in the checkout. Keep all keys, configuration and SQLite state outside the repository in a private directory.

1. On the sending side, generate a separate key for each sender. Keep the private key there.

   ```sh
   umask 077
   openssl genpkey -algorithm Ed25519 -out sender.key
   openssl pkey -in sender.key -pubout -out sender.pub
   ```

2. On the relay host, create a private JSON file. Replace the sample thread ID, paths and PEM with your actual approved values. Copy only the public key, encoding its newlines as JSON escapes. Each route permits exactly one sender, thread and key combination. Remove a route and restart to revoke it.

   ```json
   {
     "socket": "/absolute/path/to/shared.sock",
     "database": "/absolute/private/path/replay.sqlite",
     "routes": [{
       "sender": "example",
       "thread": "00000000-0000-4000-8000-000000000001",
       "publicKey": "-----BEGIN PUBLIC KEY-----\nREPLACE_ME\n-----END PUBLIC KEY-----\n"
     }]
   }
   ```

3. Export `MQTT_BROKER_URL` and optionally `MQTT_USERNAME` and `MQTT_PASSWORD` in the relay environment. Use TLS outside loopback. Start explicitly with `node bridge.ts /absolute/private/path/relay.json`. Ctrl-C stops it. There is no service installer or automatic use of Claude credentials.

4. To test on an isolated broker, replace the example values and use a disposable loaded thread. The helper only signs. The final pipeline publishes one message to a local test broker on port 18884.

   ```sh
   thread=00000000-0000-4000-8000-000000000001
   printf '%s' 'Test observation' | node sign.mjs example "$thread" /private/path/sender.key |
     mosquitto_pub -h 127.0.0.1 -p 18884 -q 1 -s -t "codex-bridge/v1/example/$thread"
   ```

## Delivery and trust boundaries

- The relay subscribes only to exact configured routes. It never republishes, follows reply topics, or consumes ordinary session inboxes. Existing Claude publishers need a trusted signing step. Do not sign arbitrary incoming broker traffic.
- The wire object has exactly four fields. Sign the UTF-8 bytes of `JSON.stringify([topic,id,at,text])` with Ed25519. Use a fresh lowercase UUID, Unix milliseconds, up to 2 KiB of UTF-8 text and a Base64 `signature`. The exact topic binds both identities. Signatures authenticate the sender but do not encrypt content or authorize actions.
- Retained subscription replays, events older than 60 seconds or over 5 seconds ahead, and duplicate IDs are ignored. Use synchronized clocks and preserve the database across restarts. A signed event is reserved in SQLite before delivery. Busy, failed or unavailable targets lose that event. One delivery at a time, at most one start per two seconds across all routes. No automatic retry.
- Payloads are quoted as external data with a fixed warning, never supplied as human instructions, system prompts or approval responses. This does not eliminate model prompt injection risk. Keep normal tool approvals in place and only opt in threads suitable for untrusted data. A signed publisher can still send misleading information.
- The socket allows privileged App Server operations. Protect its parent directory, config and relay process. Only one relay should own a route. The relay prints generic outcomes and does not log payloads.

## Verification

Run `node --test tests/relay.mjs`, `bun test`, `bun run lint` and `bun run typecheck`. Automated relay tests use generated keys, temporary databases and a local mock Unix WebSocket. A separate manual smoke test used Codex CLI 0.177.4, an isolated Codex home, two clients sharing an ephemeral thread, loopback Mosquitto and a local Responses fixture. The fixture received the signed marker on the next independently started turn. No live desktop conversation was targeted.
