// Fail-closed network defaults checked before the server listens.
//
// - The server binds to 127.0.0.1 unless BIND_ADDRESS says otherwise.
// - WebSocket upgrades accept only the exact same origin unless WS_ORIGINS lists origins.
// - A bind to any non-loopback address refuses to start without an explicit WS_ORIGINS, because
//   on a shared network the same-origin check alone depends on the Host header the client sends.

const net = require("net");

const DEFAULT_BIND_ADDRESS = "127.0.0.1";

function policyError(message) {
  const error = new Error(message);

  error.code = "ENETPOLICY";
  return error;
}

function isLoopback(address) {
  if (typeof address !== "string") {
    return false;
  }

  const value = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");

  if (value === "localhost" || value === "::1") {
    return true;
  }

  if (net.isIPv4(value)) {
    return value.split(".")[0] === "127";
  }

  // IPv4-mapped IPv6 loopback, e.g. ::ffff:127.0.0.1
  const mapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);

  return !!mapped && mapped[1].split(".")[0] === "127";
}

// An origin entry must be the exact serialized http(s) origin a browser sends.
function invalidOrigin(entry) {
  let parsed;

  try {
    parsed = new URL(entry);
  } catch {
    return true;
  }

  return (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin !== entry
  );
}

function readBindAddress(env = process.env) {
  const raw = env.BIND_ADDRESS;

  return raw && raw.trim() ? raw.trim() : DEFAULT_BIND_ADDRESS;
}

// Throws ENETPOLICY when the server must not start with this configuration.
function assertStartupPolicy({ bindAddress, wsOrigins }) {
  const origins = Array.isArray(wsOrigins) ? wsOrigins : [];
  const bad = origins.filter(invalidOrigin);

  if (bad.length > 0) {
    throw policyError(
      `WS_ORIGINS must list exact origins such as https://notes.example.com; refused: ${bad.join(", ")}`,
    );
  }

  if (!isLoopback(bindAddress) && origins.length === 0) {
    throw policyError(
      `Refusing to listen on ${bindAddress} without WS_ORIGINS. Set WS_ORIGINS to the exact origin users open (for example https://notes.example.com), or bind to 127.0.0.1.`,
    );
  }
}

module.exports = {
  DEFAULT_BIND_ADDRESS,
  isLoopback,
  invalidOrigin,
  readBindAddress,
  assertStartupPolicy,
};
