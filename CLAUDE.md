# CLAUDE.md

Guidance for Claude Code sessions in this repo. Read this first.

## What this is

A Node.js / Express proxy that wraps SSH access to a Crestron **DM-MD8X8-CPU3** DigitalMedia matrix switcher (firmware 1.8001, confirmed via `VERSION` on 2026-10-02). It pushes route state to Home Assistant over MQTT and also serves a REST API. See [README.md](README.md) for the user-facing description and API.

It also controls an A-NeuVideo **ANI-PiP-41UHD** 4x1 multiviewer (MCU FW 1.10.03) fed by Crestron outputs 101/102/104 on its HDMI 1/2/3. Its output goes back into Crestron input 2 ("Multi").

It also controls a **ProofVision** bathroom TV (non-WebOS range) over RS-232 through a USR-W610 TCP-to-serial bridge.

- [app.js](app.js) — Express app, SSH client, polling loop, route-map parser, MQTT/HA discovery, all endpoints. ~700 lines.
- [multiviewer.js](multiviewer.js) — multiviewer client: TCP-to-serial transport, state refresh, HA `select` entities. Its own file because it's a second device with its own protocol.
- The multiviewer's RS-232 command set is in the vendor's ANI-PiP-41UHD user guide (a-neuvideo.com/pdf/UG-ANI-PIP-41UHD.pdf).
- [tv.js](tv.js) — TV client: framed NEC key codes over TCP-to-serial, ACK-based availability, assumed-state HA `switch`/`select`/`button` entities.
- The TV's key codes are in ProofVision's "RS232 and IR codes" sheet (proofvision.co.uk, RS232/IR control code downloads). Its "38400 baud" is wrong: the TV runs at 115200 8N1. It also has typos (AUDIO `82 70`, SLEEP `CD 3F`); `tv.js` computes the check byte itself.
- [transmitter.js](transmitter.js) — input selection on a multi-input DM transmitter (DM-TX-4KZ-202-C at slot 8.1), by reading and writing the endpoint's joins on the matrix console through an interactive shell.
- [logger.js](logger.js) — Pino instance. Writes to stdout and to an in-memory ring buffer that `GET /logs` serves.
- [Dockerfile](Dockerfile) — Multi-stage Node 20 alpine build. Runs as the `node` user.
- [crestron-ha-bridge-compose.yaml](crestron-ha-bridge-compose.yaml) — Compose file. All settings come from `.env` on the docker host (see [.env.example](.env.example)); the compose file has no `environment:` block. Bind-mounts `./id_rsa` into the container at `/app/id_rsa`, publishes port `8022` on the host, and has a `/status`-based healthcheck. Uses Docker's default bridge network; isolation is provided by the docker host's own network position, not by a Docker-level network.

There are no tests. `npm test` exits non-zero on purpose.

## Runtime context (non-obvious, important)

- **Deployment**: Docker Compose on a Linux docker host. The compose `build.context` is `.` (relative to the compose file). Port `8022` is published on the docker host; isolation from other networks is provided by the host's own network placement, not by a custom Docker network.
- **Auth model**: there is none. All endpoints are unauthenticated. That is acceptable *only* because of the network isolation above — do not propose exposing the service more broadly without adding auth.
- **`id_rsa`** is a runtime secret, **never** tracked in git and **never** baked into the image. The operator places it on the docker host next to `crestron-ha-bridge-compose.yaml`; compose bind-mounts it read-only at `/app/id_rsa`. The key is scoped to the Crestron device only. Do not reuse it elsewhere. (Earlier versions of this file claimed the key was intentionally committed — that's obsolete; if you see that framing anywhere else, fix it.)
- **Watchdog**: on 2026-12-08 the Crestron stopped answering for 4.5 minutes while the SSH socket stayed open, and came back with every route cleared (it probably rebooted). So liveness is judged by commands, not by the socket: `WATCHDOG_MAX_FAILURES` failed commands in a row, or no completed command for `WATCHDOG_STALE_MS`, makes `resetSsh()` destroy the client and reconnect. `attemptReconnect()` never gives up, because nothing else reconnects. `connectSSH()` shares one in-flight attempt between callers and ignores events from a replaced client. ssh2 keepalives were left off: untested whether this firmware answers them. `WATCHDOG_EXIT_MS` (off by default) exits for a Docker restart. Route restore: losing the connection arms `restore` with the known map; if the polls after the reconnect show every output at 0, `restoreRoutesIfCleared()` re-applies it through `setRoute()` (3 attempts, `RESTORE_ROUTES=false` disables). Only an all-zero map triggers it, so front-panel changes made during a dropout aren't overwritten. The map is in memory only, so a proxy restart loses it. `/status` stays always-200 for the container healthcheck; `/health` returns 503 when the Crestron or MQTT is down.
- **Polling**: every `POLL_INTERVAL_MS` (5s in production) the proxy runs `DUMPDMROUTEINFO` over the persistent SSH session and re-parses it. Each run takes about 0.5s. Polling only matters for changes made outside HA; route changes through the proxy (MQTT or `/setavroute`) update the map and MQTT straight away, then a confirmation poll runs 1.5s later. SSH commands are serialised through a promise queue.
- **MQTT**: the docker host must be able to reach HA's MQTT broker (credentials in `.env` on the docker host, never committed). HA sees `select.crestron_o101`…`o108` and `binary_sensor.crestron_connectivity` (state topic = the availability topic, no availability topic of its own) through MQTT discovery. MQTT is optional: without `MQTT_URL` the proxy is REST-only. If the parser matches no output slots, it keeps the previous map instead of zeroing it, so a bad poll can't push `Off` to every output. Never label input 0 `None`: HA's MQTT select reads that payload as "unknown".
- **Multiviewer**: reached through a USR-TCP232-306 bridge at `MV_HOST:MV_PORT` (default port `8234`; 115200 8N1 on the serial side). ASCII commands end with `!`; every command, set or read, replies with CRLF lines in about 60ms. Read commands are layout-specific: in the wrong layout the device answers `please check your Multiview Mode and command is right?`. The bridge copies replies to every connected TCP client, so the proxy must be its only client; close the vendor's PC app first. The device's Quad layout isn't offered because only 3 sources are wired. The "Window n source" entities chain window → HDMI (`windowHdmi`, read from the device) → Crestron output (`MV_HDMI_OUTPUTS`) → input (`avRouteMap`), and route changes go through the same `setRoute()` as everything else. `applyRouteMap()` calls `multiviewer.onRoutesChanged()` so they stay current. HA templates and automations may compare against the `INPUT_NAMES` labels, so changing a label can break them. Its entities report available only when both the proxy and the multiviewer are online (`availability_mode: all`), because MQTT allows one last-will message per client.
- **TV**: each frame is `A0 F0 55 FF <key> <key ^ 0xFF>` (NEC remote code, custom code `08F7`). There are no queries. The TV ACKs every frame within ~30ms with 3-4 bytes that depend only on the key group (`00 00 00 c0` power on, `00 00 00` power off and key `00`, `00 00 00 e0` input, `00 00 00 fc` volume, `00 00 1c 00` mute). The ACK is identical when on and in standby (probed 2026-10-09), so power and input are assumed state, re-seeded from the retained MQTT state topics on restart. Key `00` has no function but is ACKed, which makes it the heartbeat that drives availability. Mute is a toggle, so it's a button. The Crestron can't stand in as a presence signal: `DUMPDMROUTEINFO` reports `Hot plug is Low` on every output. Don't use the old `nc` shell commands alongside the proxy, because the bridge copies ACKs to every client.
- **Transmitter**: `JOINSETANALOG <slot> 2=<n>` selects the input (0 auto, 1 HDMI 1, 2 HDMI 2); `JOINGETOUTANALOG <xact> <slot> 2 42` reads the selection (join 2) and the active input (join 42). Both were found by probing on 2026-11-23; `JOINSETANALOG` isn't in `HELP ALL`. The console reads `<xact>` as hex (one byte) and the join numbers as decimal. Replies are `FA C1 <ASCII hex> FB` frames that arrive after an exec channel has closed, so `transmitter.js` holds an interactive shell on the same SSH connection (`attach()` on every SSH `ready`). Exec channels run alongside it without trouble. The console drops about 1 read in 70 under hard polling, so availability needs three misses in a row. The transmitter's own console (the matrix forwards it on TCP 50073, no login) has no input command. Not yet known: whether a forced selection survives a matrix or transmitter reboot.
- **Transport choice**: the SSH console is the only Crestron-supported third-party path without a control processor. CTP telnet (41795) is the same console, just unencrypted. CIP (41794) would mean emulating a processor. Neither one makes the UI more responsive; that comes from the MQTT push.

## Key invariants

These are encoded across the parser, the API, and the array layout. Touch one, touch all three.

- **Inputs**: `0`–`8`. `0` means "no source routed". (DM-MD8x8 has 8 physical inputs.)
- **Outputs (API)**: `101`–`108`. MQTT topics and HA unique IDs use the same numbers (`crestron/output/101/...`, `crestron_dm_md8x8_o101`). Don't renumber them, or HA entities will be orphaned.
- **Full AV routes only**: routes are always set with `SETAVROUTE`, so audio and video move together. Never use `SETVIDEOROUTE` / `SETAUDIOROUTE`. The parser reads both video and audio. If a poll finds an output split, the proxy re-applies `SETAVROUTE <video input> <output>` once per split state. On this firmware, `SETAVROUTE 0 <output>` (break) clears audio but leaves video routed (confirmed 2026-10-08 with hot plug low; `SETVIDEOROUTE 0` and `SETAVUROUTE 0` don't clear it either). The enforcement then restores the full route, so a plain break never sticks. The fix is `OFF_INPUT`: "Off" routes an input with nothing connected (`avRouteCommand()`), and `fromCrestronInput()` reports that input as `0` in both the video and audio maps.
- **Inputs (MQTT)**: labels from `INPUT_NAMES`; the select option index is the input number.
- **Outputs (Crestron internal)**: output cards in slots `33`–`40`. The parser only records slots `33`–`40` and ignores everything else.
- **Slot ↔ API translation**: `apiOutputId = slot − 33 + 101`, `arrayIndex = apiOutputId − 101`. The internal `avRouteMap` is `Array(8)`, index `0`–`7`.
- **Parser format**: matches `Routing Information for Output Card at Slot N` then the next `Video Routed From Input Card at slot M`. If the Crestron firmware ever changes that wording, parsing silently produces a map of zeros.

## Commands

```bash
# Dev
npm install
npm run dev          # nodemon
npm start

# Build & deploy on the docker host
docker compose -f crestron-ha-bridge-compose.yaml up -d --build
docker compose -f crestron-ha-bridge-compose.yaml ps          # expect "healthy"
docker compose -f crestron-ha-bridge-compose.yaml logs -f
docker compose -f crestron-ha-bridge-compose.yaml down
```

## Known issues / improvement opportunities

### Security & ops — accepted (out of scope)

Accepted under the network-isolation assumption (port `8022` is only reachable from the docker host's controlled network). Revisit only if exposure widens.

- No auth, no rate limiting on any endpoint.
- `POST /command` is arbitrary command execution over the SSH session.
- `POST /shutdown` and `POST /reconnect` are unauthenticated.
- `GET /logs` is unauthenticated and shows hosts, usernames and every command sent. Credentials in `MQTT_URL` are stripped before logging; keep other secrets out of log lines.
- MQTT `.../set` topics accept route changes from any client the broker lets publish there. Broker ACLs are the control.

## Conventions for changes in this repo

- `app.js` holds the Crestron service; `multiviewer.js` and `tv.js` hold one other device each. Resist the urge to split into `routes/`, `services/`, `parsers/` etc. unless adding real complexity — there isn't enough surface area to justify it.
- Pino is the logger. Don't reach for `console.log`.
- The route map is intentionally global state in `app.js`. Don't introduce a class wrapper for it without a reason.
- When changing the parser, the API, or the slot-mapping arithmetic, change all three together and re-check the invariants in this file.
