// logger.js
const pino = require("pino");

// Every log line goes to stdout and into a ring buffer, so GET /logs can serve
// recent logs without access to the docker host. The buffer is lost on restart;
// `docker compose logs` remains the durable copy.
const LOG_BUFFER_LINES = parseInt(process.env.LOG_BUFFER_LINES, 10) || 2000;
const recent = [];
const stdout = pino.destination({ sync: true });

const stream = {
  write(line) {
    stdout.write(line);
    recent.push(line);
    if (recent.length > LOG_BUFFER_LINES) recent.shift();
  },
};

const logger = pino(
  { level: process.env.NODE_ENV === "production" ? "info" : "debug" },
  stream,
);

// Buffered entries, oldest first, as parsed pino objects.
//   level: minimum level, by name ("warn") or number (40)
//   since: only entries after this time, as epoch ms or an ISO date
//   q:     only entries whose raw JSON contains this text (case-insensitive)
//   limit: keep the newest N of the matches
function recentLogs({ level, since, q, limit } = {}) {
  const minLevel = pino.levels.values[level] || parseInt(level, 10) || 0;
  const sinceMs = /^\d+$/.test(since) ? Number(since) : Date.parse(since) || 0;
  const needle = q ? String(q).toLowerCase() : null;

  const entries = [];
  for (const line of recent) {
    if (needle && !line.toLowerCase().includes(needle)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (err) {
      continue;
    }
    if (entry.level < minLevel || entry.time <= sinceMs) continue;
    entries.push(entry);
  }

  const max = parseInt(limit, 10);
  return max > 0 ? entries.slice(-max) : entries;
}

const logBufferInfo = () => ({ buffered: recent.length, capacity: LOG_BUFFER_LINES });

module.exports = { logger, recentLogs, logBufferInfo };
