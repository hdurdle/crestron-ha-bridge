// A multi-input DM transmitter (e.g. DM-TX-4KZ-202-C) on one of the matrix's
// DM input cards. Its HDMI input is chosen by an analog join on the endpoint,
// which the matrix console can write and read directly:
//
//   JOINSETANALOG <slot> 2=<n>            n: 0 auto, 1 HDMI 1, 2 HDMI 2
//   JOINGETOUTANALOG <xact> <slot> 2 42   join 2: selection, join 42: active input
//
// JOINSETANALOG isn't listed by HELP ALL. Join numbers were found by probing a
// DM-TX-4KZ-202-C (firmware 1.3991.00094); other models may differ.
//
// Join reads answer asynchronously, after an exec channel would have closed,
// so this module keeps an interactive shell open on the proxy's SSH connection
// and parses the replies out of the console stream. A reply is one or more
// frames of FA C1 <ASCII hex> FB, and the hex decodes to:
//   <len> 2E <type> <flags> <xact> then <join> <value hi> <value lo> 00 per join
// Type 03 is an analog output (feedback) join.

const { logger } = require("./logger.js");

const SELECT_JOIN = 2;
const ACTIVE_JOIN = 42;
const READ_TIMEOUT_MS = 2000;
const CONFIRM_DELAY_MS = 1000;
const MAX_BUFFER = 8192;
const MAX_MISSES = 3; // consecutive unanswered reads before reporting offline

function createTransmitter({
  slot,
  name,
  sourceNames,
  pollMs,
  publish,
  topic,
  discoveryPrefix,
  proxyAvailabilityTopic,
  device,
}) {
  const slug = slot.replace(/\D+/g, "_");
  const availabilityTopic = topic("transmitter", "availability");

  const labels = { 0: "Auto", 1: "HDMI 1", 2: "HDMI 2", ...sourceNames };
  const options = [0, 1, 2].map((id) => labels[id]);
  const idByLabel = new Map(options.map((label, id) => [label, id]));
  if (idByLabel.size !== options.length) {
    throw new Error("TX_SOURCE_NAMES labels must be unique");
  }
  // The active input is never "Auto": it's 1 or 2, or 0 with nothing selected.
  const activeLabel = (id) => (id === 1 || id === 2 ? labels[id] : "Unknown");

  const state = {}; // source (label for join 2), active (label for join 42)
  const published = {};

  let stream = null;
  let buffer = "";
  let answering = false;
  let misses = 0;
  let xact = 0;
  let pending = null; // the one read in flight: { xact, values, resolve, timer }
  let confirmTimer = null;

  //
  // console transport

  // Called by the proxy each time its SSH connection becomes ready.
  function attach(conn) {
    conn.shell({ term: "dumb" }, (err, shellStream) => {
      if (err) {
        logger.error(err, "Transmitter console shell failed to open");
        return;
      }
      logger.info(`Transmitter console shell open for slot ${slot}`);
      stream = shellStream;
      buffer = "";
      stream
        .on("data", onData)
        .on("close", () => {
          logger.warn("Transmitter console shell closed");
          stream = null;
          misses = 0;
          setAnswering(false);
        });
      stream.stderr.on("data", () => {});
      refresh();
    });
  }

  function onData(data) {
    buffer += data.toString("latin1");
    let match;
    while ((match = buffer.match(/\xfa\xc1([0-9A-Fa-f]*)\xfb/))) {
      buffer = buffer.slice(match.index + match[0].length);
      onFrame(Buffer.from(match[1], "hex"));
    }
    // Keep only a possible partial frame; the rest is prompts and echo.
    const start = buffer.lastIndexOf("\xfa");
    buffer = start === -1 ? "" : buffer.slice(start);
    if (buffer.length > MAX_BUFFER) buffer = "";
  }

  function onFrame(bytes) {
    if (bytes.length < 5 || bytes[1] !== 0x2e || bytes[2] !== 0x03) return;
    if (!pending || bytes[4] !== pending.xact) return;

    for (let i = 5; i + 3 < bytes.length; i += 4) {
      pending.values[bytes[i]] = bytes.readUInt16BE(i + 1);
    }
    if (SELECT_JOIN in pending.values && ACTIVE_JOIN in pending.values) {
      const { values, resolve, timer } = pending;
      clearTimeout(timer);
      pending = null;
      resolve(values);
    }
  }

  // Ask for both joins. Resolves with { join: value }, or null on no answer.
  function readJoins() {
    if (!stream || pending) return Promise.resolve(null);
    return new Promise((resolve) => {
      xact = (xact % 255) + 1;
      const timer = setTimeout(() => {
        pending = null;
        resolve(null);
      }, READ_TIMEOUT_MS);
      pending = { xact, values: {}, resolve, timer };
      // The console reads the transaction number as hex and the joins as decimal.
      const id = xact.toString(16).padStart(2, "0");
      stream.write(`JOINGETOUTANALOG ${id} ${slot} ${SELECT_JOIN} ${ACTIVE_JOIN}\r`);
    });
  }

  async function refresh() {
    if (!stream || pending) return;
    const values = await readJoins();
    if (!values) {
      // The console drops the odd read (about 1 in 70 when polled hard), so
      // one miss isn't an outage.
      misses++;
      logger.debug(`Transmitter read went unanswered (${misses} in a row)`);
      if (misses < MAX_MISSES) return;
      if (answering) logger.warn(`Transmitter at slot ${slot} stopped answering`);
      setAnswering(false);
      return;
    }
    misses = 0;
    if (!answering) logger.info(`Transmitter at slot ${slot} is answering`);

    const source = labels[values[SELECT_JOIN]] || "Unknown";
    const active = activeLabel(values[ACTIVE_JOIN]);
    if (source !== state.source || active !== state.active) {
      logger.info(`Transmitter source: ${source}, active input: ${active}`);
    }
    state.source = source;
    state.active = active;
    publishState();
    setAnswering(true);
  }

  //
  // MQTT

  const entities = [
    {
      component: "select",
      key: "source",
      name: `${name} source`,
      icon: "mdi:hdmi-port",
      options,
    },
    {
      component: "sensor",
      key: "active",
      name: `${name} active input`,
      icon: "mdi:video-input-hdmi",
    },
  ];

  let publishedAvailability = null;

  function setAnswering(value) {
    answering = value;
    publishAvailability();
  }

  function publishAvailability(force = false) {
    const value = answering ? "online" : "offline";
    if (!force && value === publishedAvailability) return;
    publishedAvailability = value;
    publish(availabilityTopic, value);
  }

  // Publish only values that changed (`force` on MQTT reconnect or to revert HA)
  function publishState(force = false) {
    for (const { key } of entities) {
      const value = state[key];
      if (value === undefined) continue;
      if (!force && published[key] === value) continue;
      published[key] = value;
      publish(topic("transmitter", key, "state"), value);
    }
  }

  function publishDiscovery() {
    for (const { component, key, name: entityName, icon, options: opts } of entities) {
      const config = {
        name: entityName,
        unique_id: `crestron_dm_md8x8_tx${slug}_${key}`,
        default_entity_id: `${component}.crestron_tx${slug}_${key}`,
        icon,
        state_topic: topic("transmitter", key, "state"),
        availability: [{ topic: proxyAvailabilityTopic }, { topic: availabilityTopic }],
        availability_mode: "all",
        qos: 1,
        device,
        origin: { name: "crestron-ha-bridge" },
      };
      if (component === "select") {
        config.command_topic = topic("transmitter", key, "set");
        config.options = opts;
      }
      publish(
        `${discoveryPrefix}/${component}/crestron_tx${slug}_${key}/config`,
        JSON.stringify(config),
      );
    }
  }

  function onMqttConnect() {
    publishDiscovery();
    publishState(true);
    publishAvailability(true);
  }

  //
  // commands

  // Select an input by label. Throws on an unknown label or no console.
  async function setSource(label) {
    const id = idByLabel.get(label);
    if (id === undefined) throw new Error(`Unknown transmitter source "${label}"`);
    if (!stream) throw new Error("Transmitter console not connected");

    const command = `JOINSETANALOG ${slot} ${SELECT_JOIN}=${id}`;
    logger.info(command);
    stream.write(`${command}\r`);

    state.source = label;
    publishState();
    // The write has no reply; the feedback joins follow within a second or two.
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(refresh, CONFIRM_DELAY_MS);
  }

  async function handleCommand(key, payload) {
    const label = payload.toString();
    logger.info(`MQTT transmitter/${key}: ${label}`);
    if (key !== "source") return;
    try {
      await setSource(label);
    } catch (err) {
      logger.error(err, "Transmitter command failed");
      publishState(true); // put HA back to the known state
    }
  }

  function start() {
    setInterval(refresh, pollMs);
  }

  return {
    start,
    attach,
    onMqttConnect,
    handleCommand,
    setSource,
    commandTopic: topic("transmitter", "+", "set"),
    isConnected: () => answering,
    getState: () => ({ slot, answering, options, ...state }),
  };
}

module.exports = { createTransmitter };
