# Shared Codex dispatch experiment

This diagnostic for [#46](https://github.com/mattstein111/claude-code-mqtt/issues/46) measures whether a second client can start a turn that the first client observes. It runs outside the plugin. It does not connect to a broker, enable remote access, or change Desktop settings.

On macOS with Python 3.11+, Python package `websockets>=14` and Codex CLI on PATH, run from the repository root (tested with CLI 0.177.4):

```sh
printf 'wake\n' | python3 experiments/shared_dispatch.py
```

For a visible CLI check, run without the pipe. When Ready appears, use the temporary directory and thread UUID it prints in a second terminal:

```sh
cd "$TEMPORARY_DIRECTORY"
HOME="$PWD" CODEX_HOME="$PWD" codex resume --remote "unix://$PWD/fixture.sock" "$THREAD_UUID"
```

Enter the literal word `wake` in the first terminal. The second client submits a fixed notice. The original client timestamps the matching turn/started notification. Look for “Local timing fixture” in the CLI. The socket closes after the measurement. Exit the CLI when disconnected.

The loopback stub deliberately returns HTTP 400. The first failed turn establishes disposable history so the CLI can resume it. The second measures dispatch. Neither invokes real inference. The mock error in the CLI is expected. A temporary Codex home isolates history from Desktop Recents.

For the live field check an external, local, single-use file notification on the inbox WAL supplied the literal wake signal upon receipt of a peer status message. The durable inbox timestamp and the owner observation used the same machine clock. Never pipe MQTT payloads into a user prompt. A production integration would need authenticated routing, replay protection, a supported shared endpoint and explicit opt-in. This fixture does not provide those features.

The real Desktop app was not connected. To validate a Desktop integration, verify that a disposable conversation appears in Recents, can be opened and controlled on a paired mobile device, and retains Desktop inter-session tools while the CLI is attached. Do not start a second writer for a live Desktop thread.
