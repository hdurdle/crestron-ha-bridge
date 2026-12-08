const { Client } = require("ssh2");
const mqtt = require("mqtt");
const { logger, recentLogs, logBufferInfo } = require("./logger.js");
const { createMultiviewer } = require("./multiviewer.js");
const { createTv } = require("./tv.js");
const { createTransmitter } = require("./transmitter.js");
const express = require("express");
const { readFileSync } = require("fs");

const app = express();

// Config defaults

const PORT = process.env.PORT || 8022;
const POLL_COMMAND = process.env.POLL_COMMAND;
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS, 10);
const SSH_HOST = process.env.SSH_HOST;
const SSH_PORT = process.env.SSH_PORT;
const SSH_USERNAME = process.env.SSH_USERNAME;
const SSH_PRIVATE_KEY_PATH = process.env.SSH_PRIVATE_KEY_PATH;
const COMMAND_TIMEOUT_MS = parseInt(process.env.COMMAND_TIMEOUT_MS, 10) || 10000;
const CONFIRM_POLL_DELAY_MS = 1500;

// SSH reconnects never give up; the wait doubles from MIN to MAX.
const RECONNECT_MIN_MS = 2000;
const RECONNECT_MAX_MS = 30000;

// Watchdog. The Crestron can stop answering while the TCP connection stays
// open (seen 2026-12-08: 4.5 minutes of command timeouts before the socket
// reset), so a hung session is detected from the commands themselves.
const WATCHDOG_INTERVAL_MS = 5000;
// Consecutive failed commands before the SSH connection is torn down.
const WATCHDOG_MAX_FAILURES = parseInt(process.env.WATCHDOG_MAX_FAILURES, 10) || 2;
// Backstop for polls that stop running at all: no completed command for this
// long on a connected session also forces a reconnect.
const WATCHDOG_STALE_MS = 3 * POLL_INTERVAL_MS + 2 * COMMAND_TIMEOUT_MS;
// Last resort, off by default: exit after the Crestron has been unreachable
// this long, so Docker's restart policy starts a fresh process.
const WATCHDOG_EXIT_MS = parseInt(process.env.WATCHDOG_EXIT_MS, 10) || 0;

// Optional: MQTT push to Home Assistant. Disabled when MQTT_URL is unset.
const MQTT_URL = process.env.MQTT_URL;
const MQTT_USERNAME = process.env.MQTT_USERNAME;
const MQTT_PASSWORD = process.env.MQTT_PASSWORD;
const MQTT_BASE_TOPIC = process.env.MQTT_BASE_TOPIC || "crestron";
const HA_DISCOVERY_PREFIX = process.env.HA_DISCOVERY_PREFIX || "homeassistant";

// Optional: ANI-PiP-41UHD multiviewer via TCP-to-serial bridge. Needs MQTT.
const MV_HOST = process.env.MV_HOST;
const MV_PORT = parseInt(process.env.MV_PORT, 10) || 8234;
const MV_POLL_INTERVAL_MS = parseInt(process.env.MV_POLL_INTERVAL_MS, 10) || 5000;
// Crestron input carrying the multiviewer's own output (never a window source)
const MV_CRESTRON_INPUT = parseInt(process.env.MV_CRESTRON_INPUT, 10) || 2;

// Optional: ProofVision bathroom TV via TCP-to-serial bridge. Needs MQTT for HA.
const TV_HOST = process.env.TV_HOST;
const TV_PORT = parseInt(process.env.TV_PORT, 10) || 8899;
const TV_POLL_INTERVAL_MS = parseInt(process.env.TV_POLL_INTERVAL_MS, 10) || 30000;
const TV_NAME = process.env.TV_NAME || "TV";

// Optional: a multi-input DM transmitter on an input card, e.g. slot "8.1" for
// the endpoint on input 8. Needs MQTT for HA.
const TX_SLOT = process.env.TX_SLOT;
const TX_NAME = process.env.TX_NAME || "Transmitter";
const TX_POLL_INTERVAL_MS = parseInt(process.env.TX_POLL_INTERVAL_MS, 10) || 5000;
if (TX_SLOT && !/^[1-8]\.\d+$/.test(TX_SLOT)) {
  logger.error('FATAL: TX_SLOT must look like "8.1" (input card 1-8, endpoint). Exiting.');
  process.exit(1);
}

// Optional: an input with nothing connected, routed in place of a break.
// On this firmware SETAVROUTE 0 clears audio but leaves video routed, so "Off"
// never sticks. With OFF_INPUT set, "Off" routes this input instead, and the
// parser reports it as input 0.
const OFF_INPUT = parseInt(process.env.OFF_INPUT, 10) || null;
if (OFF_INPUT !== null && (OFF_INPUT < 1 || OFF_INPUT > 8)) {
  logger.error("FATAL: OFF_INPUT must be an input number 1-8. Exiting.");
  process.exit(1);
}

// After a reboot the Crestron comes back with every route cleared (seen
// 2026-12-08). Unless RESTORE_ROUTES=false, the proxy re-applies the routes it
// knew when the connection was lost.
const RESTORE_ROUTES = process.env.RESTORE_ROUTES !== "false";
const RESTORE_MAX_ATTEMPTS = 3;

const vars = {
  PORT,
  POLL_COMMAND,
  POLL_INTERVAL_MS,
  SSH_HOST,
  SSH_PORT,
  SSH_USERNAME,
  SSH_PRIVATE_KEY_PATH,
};

for (const [key, value] of Object.entries(vars)) {
  if (!value) {
    logger.error(`FATAL: ${key} environment variable is not defined. Exiting.`);
    process.exit(1);
  }
}

function parseNames(key) {
  if (!process.env[key]) return {};
  try {
    return JSON.parse(process.env[key]);
  } catch (err) {
    logger.error(`FATAL: ${key} is not valid JSON. Exiting.`);
    process.exit(1);
  }
}

const INPUT_NAMES = parseNames("INPUT_NAMES");
const OUTPUT_NAMES = parseNames("OUTPUT_NAMES");

const inputLabel = (inputId) =>
  INPUT_NAMES[inputId] || (inputId === 0 ? "Off" : `Input ${inputId}`);
const outputLabel = (outputId) =>
  OUTPUT_NAMES[outputId] || `Output ${outputId}`;

// HA select options, index = input number 0-8
const inputOptions = Array.from({ length: 9 }, (_, i) => inputLabel(i));
const inputIdByLabel = new Map(inputOptions.map((label, i) => [label, i]));
if (inputIdByLabel.size !== inputOptions.length) {
  logger.error("FATAL: INPUT_NAMES labels must be unique. Exiting.");
  process.exit(1);
}

//

const sshConfig = {
  host: SSH_HOST,
  port: SSH_PORT,
  username: SSH_USERNAME,
  privateKey: readFileSync(SSH_PRIVATE_KEY_PATH),
};

const pollConfig = {
  command: POLL_COMMAND,
  interval: POLL_INTERVAL_MS,
};

//

app.use(express.json());

let avRouteMap = Array(8).fill(0);
let routesKnown = false; // false until the first successful parse

let latestOutput = {
  stdout: "",
  stderr: "",
  timestamp: null,
};

// ssh stuff

let ssh = null;
let isConnected = false;
let reconnecting = false;
let connecting = null; // the connection attempt in flight, shared by all callers
let reconnectAttempts = 0; // since a command last succeeded; sets the backoff
let shuttingDown = false;

const watchdog = {
  connectedAt: null,
  lastCommandOkAt: null,
  commandFailures: 0, // consecutive
  downSince: Date.now(), // when the Crestron link stopped being healthy; null while healthy
  resets: 0,
  lastReset: null, // { time, reason }
};

function connectSSH() {
  if (connecting) return connecting;

  connecting = new Promise((resolve, reject) => {
    const client = new Client();
    ssh = client;
    // A replaced client can still emit events; they must not touch the state
    // of the one that replaced it.
    const current = () => ssh === client;
    // Until it's ready, a failure is reported once, by whoever asked to connect
    let wasReady = false;

    client
      .on("ready", async () => {
        if (!current()) return client.destroy();
        logger.info("SSH connected");
        wasReady = true;
        isConnected = true;
        watchdog.connectedAt = Date.now();
        watchdog.commandFailures = 0;
        if (transmitter) transmitter.attach(client);

        // Run polling once when connected (e.g., on reconnect)
        try {
          await pollRoutes();
          logger.info("Initial poll on SSH connect completed");
        } catch (err) {
          logger.error(err, "Initial poll after SSH connect failed:");
        }

        publishAvailability();
        resolve();
      })
      .on("error", (err) => {
        reject(err);
        if (!current()) return;
        if (wasReady) logger.error(`SSH connection error: ${err.message}`);
        isConnected = false;
      })
      .on("end", () => {
        if (!current()) return;
        if (wasReady) logger.warn("SSH connection ended");
        isConnected = false;
      })
      .on("close", () => {
        reject(new Error("SSH connection closed")); // no-op once connected
        if (!current()) return;
        if (wasReady) logger.warn("SSH connection closed");
        isConnected = false;
        markDown();
        armRouteRestore();
        publishAvailability();
        attemptReconnect();
      });

    client.connect(sshConfig);
  }).finally(() => {
    connecting = null;
  });

  return connecting;
}

// Keeps trying until the connection is back: the Crestron takes minutes to
// reboot, and nothing else would reconnect once this loop gave up. The backoff
// only resets once a command succeeds, so a console that accepts connections
// but doesn't answer isn't hammered either.
async function attemptReconnect() {
  if (reconnecting || shuttingDown) return;
  reconnecting = true;

  const delay = (ms) => new Promise((res) => setTimeout(res, ms));

  try {
    while (!isConnected && !shuttingDown) {
      const attempt = ++reconnectAttempts;
      const wait = Math.min(RECONNECT_MIN_MS * 2 ** Math.min(attempt - 1, 10), RECONNECT_MAX_MS);
      // Keep a long outage from flooding the log buffer
      const verbose = attempt <= 5 || attempt % 10 === 0;
      if (verbose) logger.info(`Reconnecting in ${wait / 1000}s... (${attempt})`);
      await delay(wait);
      if (isConnected || shuttingDown) break;
      try {
        await connectSSH();
        logger.info("Reconnected to SSH");
      } catch (err) {
        if (verbose) logger.error(`Reconnect attempt ${attempt} failed: ${err.message}`);
      }
    }
  } finally {
    reconnecting = false;
  }
}

function markDown() {
  if (watchdog.downSince === null) watchdog.downSince = Date.now();
}

// Tear the SSH connection down and start reconnecting. Destroying the socket
// fails every pending command and closes the transmitter's shell.
function resetSsh(reason) {
  logger.warn(`Resetting SSH connection: ${reason}`);
  watchdog.resets++;
  watchdog.lastReset = { time: new Date().toISOString(), reason };
  watchdog.commandFailures = 0;

  const client = ssh;
  isConnected = false;
  markDown();
  armRouteRestore();
  publishAvailability();
  if (client) client.destroy();
  attemptReconnect();
}

const crestronHealthy = () =>
  isConnected &&
  watchdog.lastCommandOkAt !== null &&
  Date.now() - watchdog.lastCommandOkAt <= WATCHDOG_STALE_MS;

function watchdogTick() {
  if (shuttingDown) return;
  const now = Date.now();

  if (isConnected) {
    const quietMs = now - Math.max(watchdog.lastCommandOkAt || 0, watchdog.connectedAt);
    if (quietMs > WATCHDOG_STALE_MS) {
      resetSsh(`no command has completed for ${Math.round(quietMs / 1000)}s`);
    }
  } else if (!reconnecting && !connecting) {
    attemptReconnect();
  }

  if (!crestronHealthy()) markDown();

  if (WATCHDOG_EXIT_MS && watchdog.downSince && now - watchdog.downSince > WATCHDOG_EXIT_MS) {
    logger.fatal(
      `Crestron unreachable for ${Math.round((now - watchdog.downSince) / 1000)}s; exiting for a restart`,
    );
    shutdown(1);
  }
}

// Commands are serialised so a poll and a route change never overlap on the
// Crestron console.
let sshQueue = Promise.resolve();

function execCommand(command) {
  const run = sshQueue.then(() => runSshCommand(command));
  sshQueue = run.catch(() => {});
  run.then(
    () => {
      watchdog.lastCommandOkAt = Date.now();
      watchdog.commandFailures = 0;
      watchdog.downSince = null;
      reconnectAttempts = 0;
    },
    (err) => {
      if (err.notConnected || !isConnected) return;
      watchdog.commandFailures++;
      if (watchdog.commandFailures >= WATCHDOG_MAX_FAILURES) {
        resetSsh(`${watchdog.commandFailures} commands failed in a row (${err.message})`);
      }
    },
  );
  return run;
}

function runSshCommand(command) {
  return new Promise((resolve, reject) => {
    if (!isConnected) {
      const err = new Error("SSH not connected");
      err.notConnected = true;
      return reject(err);
    }

    let stream = null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (stream) stream.close();
      reject(new Error(`Command timed out after ${COMMAND_TIMEOUT_MS}ms`));
    }, COMMAND_TIMEOUT_MS);

    const onExec = (err, execStream) => {
      if (timedOut) {
        if (execStream) execStream.close();
        return;
      }
      if (err) {
        clearTimeout(timer);
        return reject(err);
      }

      stream = execStream;
      let stdout = "";
      let stderr = "";

      stream
        .on("close", (code, signal) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, code, signal });
        })
        .on("data", (data) => {
          stdout += data.toString();
        })
        .stderr.on("data", (data) => {
          stderr += data.toString();
        });
    };

    try {
      ssh.exec(command, onExec);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function pollRoutes() {
  const started = Date.now();
  const result = await execCommand(POLL_COMMAND);
  latestOutput = {
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
    timestamp: new Date().toISOString(),
  };
  logger.debug(`Poll took ${Date.now() - started}ms`);
  updateAvRouteMapFromText(latestOutput.stdout);
}

let pollInFlight = false;

function startPollingCommand() {
  const runPollCommand = async () => {
    if (!isConnected) return; // the connection handlers and watchdog log this
    if (pollInFlight) return; // previous poll still queued or running

    pollInFlight = true;
    try {
      await pollRoutes();
    } catch (err) {
      logger.error(err, "Error running poll command");
    } finally {
      pollInFlight = false;
    }
  };

  // Each SSH connect runs its own first poll; this covers the rest
  setInterval(runPollCommand, POLL_INTERVAL_MS);
}

// end ssh

// route map update

// OFF_INPUT stands in for "no source" (input 0) on the Crestron.
const fromCrestronInput = (slot) => (slot === OFF_INPUT ? 0 : slot);
const avRouteCommand = (inputId, outputId) =>
  `SETAVROUTE ${inputId === 0 && OFF_INPUT ? OFF_INPUT : inputId} ${outputId}`;

function updateAvRouteMapFromText(text) {
  const lines = text.split("\n").map((line) => line.trim());
  let currentOutputSlot = null;
  let matchedOutputSlots = 0;
  const nextMap = Array(8).fill(0);
  const audioMap = Array(8).fill(0);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const outputMatch = line.match(
      /^Routing Information for Output Card at Slot (\d+)/
    );
    if (outputMatch) {
      const slot = parseInt(outputMatch[1], 10);
      if (slot >= 33 && slot <= 40) {
        currentOutputSlot = slot;
        matchedOutputSlots++;
      } else {
        currentOutputSlot = null;
      }
      continue;
    }

    const videoRouteMatch = line.match(
      /^Video Routed From Input Card at slot (\d+)/
    );
    if (currentOutputSlot && videoRouteMatch) {
      const inputSlot = parseInt(videoRouteMatch[1], 10);
      const outputIndex = currentOutputSlot - 33; // index 0–7
      const inputIndex = fromCrestronInput(inputSlot);
      if (
        outputIndex >= 0 &&
        outputIndex < 8 &&
        inputIndex >= 0 &&
        inputIndex <= 8
      ) {
        nextMap[outputIndex] = inputIndex;
      }
    }

    const audioRouteMatch = line.match(
      /^Audio Routed From Input Card at slot (\d+)/
    );
    if (currentOutputSlot && audioRouteMatch) {
      const inputSlot = parseInt(audioRouteMatch[1], 10);
      const outputIndex = currentOutputSlot - 33;
      if (inputSlot >= 0 && inputSlot <= 8) {
        audioMap[outputIndex] = fromCrestronInput(inputSlot);
      }
    }
  }

  if (matchedOutputSlots === 0) {
    // No output-card headers in slots 33-40 found at all. Most likely the
    // Crestron output format changed (firmware update?) or the poll command
    // returned something unexpected. Keep the previous map rather than
    // pushing a map of zeros to Home Assistant.
    logger.warn(
      { stdoutSnippet: text.slice(0, 200) },
      "Parser found no output-card slots in 33-40; route map left unchanged",
    );
    return;
  }

  applyRouteMap(nextMap);
  enforceFullAvRoutes(nextMap, audioMap);
  restoreRoutesIfCleared(nextMap);
}

// Route restore after a Crestron reboot. Armed with the known map when the SSH
// connection is lost, and settled by the polls after the reconnect: a map with
// any route in it means the routes survived (an ordinary dropout), a map with
// none means the matrix restarted. Only an all-clear map triggers it, so a
// change made on the front panel during a dropout is never overwritten.
let restore = null; // { map, attempts, running }

function armRouteRestore() {
  if (!RESTORE_ROUTES || restore || !routesKnown) return;
  if (avRouteMap.every((input) => input === 0)) return;
  restore = { map: [...avRouteMap], attempts: 0, running: false };
}

function restoreRoutesIfCleared(polledMap) {
  if (!restore || restore.running) return;
  if (polledMap.some((input) => input !== 0)) {
    if (restore.attempts > 0) logger.info(`Routes restored: ${polledMap}`);
    restore = null;
    return;
  }
  if (restore.attempts >= RESTORE_MAX_ATTEMPTS) {
    logger.error(`Routes still cleared after ${restore.attempts} attempts to re-apply them`);
    restore = null;
    return;
  }

  const pending = restore;
  pending.attempts++;
  pending.running = true;
  logger.warn(
    `Crestron came back with every route cleared; re-applying ${pending.map} (attempt ${pending.attempts})`,
  );
  (async () => {
    for (let index = 0; index < 8; index++) {
      if (pending.map[index] !== 0) await setRoute(pending.map[index], 101 + index);
    }
  })()
    .catch((err) => logger.error(err, "Re-applying routes failed"))
    .finally(() => {
      pending.running = false;
    });
}

// Every output must carry audio and video from the same input. If a poll
// finds them split (e.g. a break that cleared audio but left video), re-apply
// the full AV route from the video input. Only one attempt per split state,
// so a route the Crestron refuses can't cause a command loop.
const realignAttempts = Array(8).fill(null);

function enforceFullAvRoutes(videoMap, audioMap) {
  videoMap.forEach((video, index) => {
    const audio = audioMap[index];
    const outputId = 101 + index;

    if (audio === video) {
      realignAttempts[index] = null;
      return;
    }

    const split = `${video}/${audio}`;
    const attempt = realignAttempts[index];
    if (attempt && attempt.split === split) {
      if (!attempt.reported) {
        logger.error(
          `Output ${outputId} still split after re-applying AV route (video ${video}, audio ${audio})`,
        );
        attempt.reported = true;
      }
      return;
    }

    realignAttempts[index] = { split, reported: false };
    const command = avRouteCommand(video, outputId);
    logger.warn(
      `Output ${outputId} split (video ${video}, audio ${audio}); re-applying ${command}`,
    );
    execCommand(command)
      .then(scheduleConfirmPoll)
      .catch((err) => logger.error(err, `Re-applying AV route on ${outputId} failed`));
  });
}

// Swap in a new route map and push any changed outputs over MQTT.
function applyRouteMap(nextMap) {
  const prevMap = avRouteMap;
  const firstMap = !routesKnown;
  avRouteMap = nextMap;
  routesKnown = true;

  const changed = nextMap.some((input, i) => input !== prevMap[i]);
  if (changed || firstMap) {
    logger.info(`Updated avRouteMap: ${avRouteMap}`);
  } else {
    logger.debug(`avRouteMap unchanged: ${avRouteMap}`);
  }

  nextMap.forEach((input, i) => {
    if (firstMap || input !== prevMap[i]) publishOutputState(i);
  });
  if (firstMap) publishAvailability();
  if (multiviewer && (changed || firstMap)) multiviewer.onRoutesChanged();
}

//
// route changes (shared by HTTP and MQTT)

const isValidRoute = (inputId, outputId) =>
  Number.isInteger(inputId) &&
  inputId >= 0 &&
  inputId <= 8 &&
  Number.isInteger(outputId) &&
  outputId >= 101 &&
  outputId <= 108;

let confirmPollTimer = null;

// Re-read the real state shortly after a route change so a rejected route is
// corrected. Debounced so a burst of changes triggers one poll.
function scheduleConfirmPoll() {
  clearTimeout(confirmPollTimer);
  confirmPollTimer = setTimeout(() => {
    pollRoutes().catch((err) => logger.error(err, "Confirmation poll failed"));
  }, CONFIRM_POLL_DELAY_MS);
}

// Always SETAVROUTE: audio and video are never routed separately.
async function setRoute(inputId, outputId) {
  const command = avRouteCommand(inputId, outputId);
  logger.info(command);

  if (!isConnected) await connectSSH();
  await execCommand(command);

  const nextMap = [...avRouteMap];
  nextMap[outputId - 101] = inputId;
  applyRouteMap(nextMap);
  scheduleConfirmPoll();
}

//
// MQTT / Home Assistant

let mqttClient = null;

const topic = (...parts) => [MQTT_BASE_TOPIC, ...parts].join("/");
const availabilityTopic = topic("availability");

function mqttPublish(topicName, payload) {
  if (!mqttClient || !mqttClient.connected) return;
  mqttClient.publish(topicName, payload, { qos: 1, retain: true }, (err) => {
    if (err) logger.error(err, `MQTT publish to ${topicName} failed`);
  });
}

function publishAvailability() {
  mqttPublish(
    availabilityTopic,
    isConnected && routesKnown ? "online" : "offline",
  );
}

function publishOutputState(index) {
  if (!routesKnown) return;
  mqttPublish(
    topic("output", 101 + index, "state"),
    inputLabel(avRouteMap[index]),
  );
}

const haDevice = {
  identifiers: ["crestron_dm_md8x8"],
  name: "Crestron DM-MD8x8",
  manufacturer: "Crestron",
  model: "DM-MD8X8-CPU3",
};
const haOrigin = { name: "crestron-ha-bridge" };

// One HA `select` entity per output; the options are the input names. Plus a
// connectivity sensor on the availability topic. It has no availability topic
// of its own, so the LWT turns it off rather than unavailable.
function publishDiscovery() {
  for (let index = 0; index < 8; index++) {
    const outputId = 101 + index;
    const config = {
      name: outputLabel(outputId),
      unique_id: `crestron_dm_md8x8_o${outputId}`,
      default_entity_id: `select.crestron_o${outputId}`,
      icon: "mdi:video-input-hdmi",
      state_topic: topic("output", outputId, "state"),
      command_topic: topic("output", outputId, "set"),
      availability_topic: availabilityTopic,
      options: inputOptions,
      qos: 1,
      device: haDevice,
      origin: haOrigin,
    };
    mqttPublish(
      `${HA_DISCOVERY_PREFIX}/select/crestron_o${outputId}/config`,
      JSON.stringify(config),
    );
  }

  mqttPublish(
    `${HA_DISCOVERY_PREFIX}/binary_sensor/crestron_connectivity/config`,
    JSON.stringify({
      name: "Connectivity",
      unique_id: "crestron_dm_md8x8_connectivity",
      default_entity_id: "binary_sensor.crestron_connectivity",
      device_class: "connectivity",
      entity_category: "diagnostic",
      state_topic: availabilityTopic,
      payload_on: "online",
      payload_off: "offline",
      qos: 1,
      device: haDevice,
      origin: haOrigin,
    }),
  );
}

// Window sources: named Crestron inputs, minus "Off" (a break doesn't stick on
// this firmware) and the multiviewer's own output looping back in.
const mvSources = Object.keys(INPUT_NAMES)
  .map(Number)
  .filter((id) => id > 0 && id <= 8 && id !== MV_CRESTRON_INPUT)
  .sort((a, b) => a - b)
  .map((id) => ({ id, label: inputLabel(id) }));

const multiviewer = MV_HOST
  ? createMultiviewer({
      host: MV_HOST,
      port: MV_PORT,
      pollMs: MV_POLL_INTERVAL_MS,
      inputNames: parseNames("MV_INPUT_NAMES"),
      publish: mqttPublish,
      topic,
      discoveryPrefix: HA_DISCOVERY_PREFIX,
      proxyAvailabilityTopic: availabilityTopic,
      hdmiOutputs: process.env.MV_HDMI_OUTPUTS
        ? parseNames("MV_HDMI_OUTPUTS")
        : { 1: 101, 2: 102, 3: 104 },
      crestron: {
        sources: mvSources,
        getInput: (outputId) => (routesKnown ? avRouteMap[outputId - 101] : null),
        setRoute,
      },
    })
  : null;

const tv = TV_HOST
  ? createTv({
      host: TV_HOST,
      port: TV_PORT,
      pollMs: TV_POLL_INTERVAL_MS,
      name: TV_NAME,
      publish: mqttPublish,
      topic,
      discoveryPrefix: HA_DISCOVERY_PREFIX,
      proxyAvailabilityTopic: availabilityTopic,
    })
  : null;

function createTransmitterOrExit() {
  try {
    return createTransmitter({
      slot: TX_SLOT,
      name: TX_NAME,
      sourceNames: parseNames("TX_SOURCE_NAMES"),
      pollMs: TX_POLL_INTERVAL_MS,
      publish: mqttPublish,
      topic,
      discoveryPrefix: HA_DISCOVERY_PREFIX,
      proxyAvailabilityTopic: availabilityTopic,
      device: haDevice,
    });
  } catch (err) {
    logger.error(`FATAL: ${err.message}. Exiting.`);
    process.exit(1);
  }
}

const transmitter = TX_SLOT ? createTransmitterOrExit() : null;

async function handleMqttCommand(topicName, payload) {
  const txMatch = topicName.match(/\/transmitter\/(\w+)\/set$/);
  if (txMatch && transmitter) {
    return transmitter.handleCommand(txMatch[1], payload);
  }

  const mvMatch = topicName.match(/\/multiviewer\/(\w+)\/set$/);
  if (mvMatch && multiviewer) {
    return multiviewer.handleCommand(mvMatch[1], payload);
  }

  const tvMatch = topicName.match(/\/tv\/(\w+)\/(set|state)$/);
  if (tvMatch && tv) {
    if (tvMatch[2] === "state") return tv.seedState(tvMatch[1], payload);
    return tv.handleCommand(tvMatch[1], payload);
  }

  const match = topicName.match(/\/output\/(\d+)\/set$/);
  if (!match) return;

  const outputId = parseInt(match[1], 10);
  const label = payload.toString();
  const inputId = inputIdByLabel.get(label);

  logger.info(`MQTT ${topicName}: ${label}`);

  if (!isValidRoute(inputId, outputId)) {
    logger.warn(`Ignoring MQTT command: output ${outputId}, option "${label}"`);
    return;
  }

  try {
    await setRoute(inputId, outputId);
  } catch (err) {
    logger.error(err, "MQTT route change failed");
    publishOutputState(outputId - 101); // revert HA to the known state
  }
}

function startMqtt() {
  if (!MQTT_URL) {
    logger.info("MQTT_URL not set; MQTT push disabled");
    return;
  }

  mqttClient = mqtt.connect(MQTT_URL, {
    username: MQTT_USERNAME,
    password: MQTT_PASSWORD,
    reconnectPeriod: 5000,
    will: { topic: availabilityTopic, payload: "offline", qos: 1, retain: true },
  });

  mqttClient
    .on("connect", () => {
      logger.info(`MQTT connected to ${MQTT_URL.replace(/\/\/[^@/]*@/, "//")}`);
      publishDiscovery();
      avRouteMap.forEach((_, index) => publishOutputState(index));
      publishAvailability();
      const subscriptions = [topic("output", "+", "set")];
      if (multiviewer) {
        multiviewer.onMqttConnect();
        subscriptions.push(multiviewer.commandTopic);
      }
      if (tv) {
        tv.onMqttConnect();
        subscriptions.push(tv.commandTopic, tv.stateTopic);
      }
      if (transmitter) {
        transmitter.onMqttConnect();
        subscriptions.push(transmitter.commandTopic);
      }
      mqttClient.subscribe(subscriptions, { qos: 1 }, (err) => {
        if (err) logger.error(err, "MQTT subscribe failed");
      });
    })
    .on("message", handleMqttCommand)
    .on("offline", () => logger.warn("MQTT offline"))
    .on("error", (err) => logger.error(err, "MQTT error"));
}

//
//
// API routes

// find outputs mapped to a given input id
app.get("/input/:id", (req, res) => {
  const inputId = parseInt(req.params.id, 10);

  logger.info(`/input/${inputId}`);

  if (isNaN(inputId) || inputId < 0 || inputId > 8) {
    return res
      .status(400)
      .json({ error: "Input ID must be an integer from 0 to 8" });
  }

  const routedOutputs = avRouteMap
    .map((input, index) => ({ input, output: index + 101 }))
    .filter((route) => route.input === inputId)
    .map((route) => route.output);

  if (routedOutputs.length === 0) {
    return res
      .status(404)
      .json({ error: `No outputs mapped to input ${inputId}` });
  }

  res.json({ input: inputId, outputs: routedOutputs });
});

// find input mapped to a given output
app.get("/output/:id", (req, res) => {
  const outputId = parseInt(req.params.id, 10);

  logger.info(`/output/${outputId}`);

  if (isNaN(outputId) || outputId < 101 || outputId > 108) {
    return res
      .status(400)
      .json({ error: "Output ID must be an integer from 101 to 108" });
  }

  const index = outputId - 101;
  const mappedInput = avRouteMap[index];

  if (mappedInput === 0) {
    return res
      .status(404)
      .json({ error: `No input mapped to output ${outputId}` });
  }

  res.json({ output: outputId, input: mappedInput });
});

// report the route map
app.get("/routes", (req, res) => {
  logger.info("/routes");

  const outputs = {};

  avRouteMap.forEach((value, index) => {
    const outputKey = "o" + (101 + index).toString();
    outputs[outputKey] = { input: value.toString() };
  });

  const result = {
    outputs: outputs,
  };

  res.json(result);
});

// set an avroute from inputId to the outputId
// curl -X POST http://localhost:8022/setavroute \
//   -H "Content-Type: application/json" \
//   -d '{"inputId": 3, "outputId": 105}'
app.post("/setavroute", async (req, res) => {
  const { inputId, outputId } = req.body;

  logger.info("/setavroute");

  if (!isValidRoute(inputId, outputId)) {
    return res.status(400).json({
      error: "inputId must be an integer 0–8 and outputId an integer 101–108",
    });
  }

  try {
    await setRoute(inputId, outputId);
    res.json({ output: outputId, input: inputId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// get the output of the last command
app.get("/last-output", (req, res) => {
  logger.info("/last-output");
  res.json(latestOutput);
});

function componentStates() {
  const state = (device) => {
    if (!device) return "disabled";
    return device.isConnected() ? "connected" : "disconnected";
  };
  let mqttState = "disabled";
  if (mqttClient) mqttState = mqttClient.connected ? "connected" : "disconnected";
  return {
    mqtt: mqttState,
    multiviewer: state(multiviewer),
    tv: state(tv),
    transmitter: state(transmitter),
  };
}

// is the ssh server connected? Always 200: this is the container healthcheck,
// which only asks whether the process is serving.
app.get("/status", (req, res) => {
  logger.debug("/status");
  res.json({ connected: isConnected, ...componentStates() });
});

// Is the proxy doing its job? 503 when the Crestron isn't answering commands
// or the MQTT broker is unreachable. The other devices are reported but don't
// count: a TV switched off at the wall isn't a proxy fault.
app.get("/health", (req, res) => {
  logger.debug("/health");
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  const components = componentStates();
  const healthy = crestronHealthy() && components.mqtt !== "disconnected";

  res.status(healthy ? 200 : 503).json({
    healthy,
    uptimeSeconds: Math.round(process.uptime()),
    crestron: {
      connected: isConnected,
      reconnecting: reconnecting || Boolean(connecting),
      routesKnown,
      lastCommandOk: iso(watchdog.lastCommandOkAt),
      consecutiveFailures: watchdog.commandFailures,
      downSince: iso(watchdog.downSince),
    },
    ...components,
    watchdog: {
      resets: watchdog.resets,
      lastReset: watchdog.lastReset,
      maxFailures: WATCHDOG_MAX_FAILURES,
      staleAfterMs: WATCHDOG_STALE_MS,
      exitAfterMs: WATCHDOG_EXIT_MS || null,
    },
  });
});

// Recent log entries from the in-memory buffer, oldest first.
//   ?level=warn  ?since=<epoch ms or ISO date>  ?q=<text>  ?limit=200
//   ?format=text for one readable line per entry
app.get("/logs", (req, res) => {
  logger.debug("/logs");
  const { level, since, q, format } = req.query;
  const entries = recentLogs({ level, since, q, limit: req.query.limit || 200 });

  if (format === "text") {
    const lines = entries.map(({ level: lvl, time, pid, hostname, msg, ...rest }) => {
      const extra = Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : "";
      const name = (logger.levels.labels[lvl] || String(lvl)).toUpperCase();
      return `${new Date(time).toISOString()} ${name} ${msg || ""}${extra}`;
    });
    return res.type("text/plain").send(lines.join("\n") + "\n");
  }

  res.json({ ...logBufferInfo(), count: entries.length, entries });
});

// Force a reconnect without restarting the process. Body: { target } is
// "crestron" (default), "multiviewer", "tv" or "all".
app.post("/reconnect", (req, res) => {
  const target = (req.body && req.body.target) || "crestron";
  logger.info(`/reconnect ${target}`);

  const targets = {
    crestron: () => resetSsh("requested through /reconnect"),
    multiviewer: multiviewer && multiviewer.reconnect,
    tv: tv && tv.reconnect,
  };
  const names = target === "all" ? Object.keys(targets) : [target];
  if (!names.every((name) => name in targets)) {
    return res
      .status(400)
      .json({ error: 'target must be "crestron", "multiviewer", "tv" or "all"' });
  }

  const reconnected = names.filter((name) => targets[name]);
  if (reconnected.length === 0) {
    return res.status(404).json({ error: `${target} not configured` });
  }
  reconnected.forEach((name) => targets[name]());
  res.status(202).json({ reconnecting: reconnected });
});

// transmitter input selection and which input is live
app.get("/transmitter", (req, res) => {
  logger.info("/transmitter");
  if (!transmitter) return res.status(404).json({ error: "Transmitter not configured" });
  res.json(transmitter.getState());
});

// select the transmitter input by label (one of the options in GET /transmitter)
app.post("/transmitter/source", async (req, res) => {
  const value = req.body && req.body.value;
  logger.info(`/transmitter/source ${value || ""}`);
  if (!transmitter) return res.status(404).json({ error: "Transmitter not configured" });

  try {
    await transmitter.setSource(String(value));
    res.json(transmitter.getState());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// current multiviewer state (layout, windows, audio)
app.get("/multiviewer", (req, res) => {
  logger.info("/multiviewer");
  if (!multiviewer) return res.status(404).json({ error: "Multiviewer not configured" });
  res.json(multiviewer.getState());
});

// assumed TV state (power, input) and whether the TV is answering
app.get("/tv", (req, res) => {
  logger.info("/tv");
  if (!tv) return res.status(404).json({ error: "TV not configured" });
  res.json(tv.getState());
});

// send a TV command: power ON/OFF, input <label>, or vol_up / vol_down / mute
app.post("/tv/:key", async (req, res) => {
  const { key } = req.params;
  const value = req.body && req.body.value;
  logger.info(`/tv/${key} ${value || ""}`);
  if (!tv) return res.status(404).json({ error: "TV not configured" });

  try {
    await tv.perform(key, String(value));
    res.json(tv.getState());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// send an arbitrary command
app.post("/command", async (req, res) => {
  const { command } = req.body;
  logger.info(`/command/${command}`);
  if (!command) return res.status(400).json({ error: "Command is required" });

  try {
    if (!isConnected) await connectSSH();
    const result = await execCommand(command);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Go offline on MQTT, close SSH and exit. Under the compose restart policy
// (`unless-stopped`) any exit, whatever the code, restarts the container.
function shutdown(code) {
  shuttingDown = true;
  if (mqttClient) {
    mqttClient.publish(availabilityTopic, "offline", { qos: 1, retain: true });
    mqttClient.end();
  }
  if (ssh) ssh.end();
  isConnected = false;

  // Give time to send the HTTP response and the MQTT message
  setTimeout(() => {
    logger.info("Exiting process...");
    process.exit(code);
  }, 1000);
}

// disconnect and shutdown
app.post("/shutdown", (req, res) => {
  logger.info("/shutdown");
  res.json({ message: "Server is shutting down" });
  shutdown(0);
});

//
//
// Start server
app.listen(PORT, async () => {
  logger.info(`API server running at http://localhost:${PORT}`);
  logger.info({ ...sshConfig, privateKey: "<redacted>" });
  logger.info(pollConfig);
  logger.info("---");

  startMqtt();
  if (multiviewer) multiviewer.start();
  if (tv) tv.start();
  if (transmitter) transmitter.start();

  // Both run whether or not the first connection succeeds: a failed connect
  // goes to the reconnect loop, and polling starts once it gets through.
  startPollingCommand();
  setInterval(watchdogTick, WATCHDOG_INTERVAL_MS);

  try {
    await connectSSH();
  } catch (err) {
    logger.error(`Initial SSH connection failed: ${err.message}`);
  }
});
