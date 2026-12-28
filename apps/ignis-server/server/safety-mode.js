// Production safety mode. On by default; IGNIS_SAFETY_MODE=off turns it off for development.
//
// While it is on, every browser page (and every plugin running in it) keeps normal editing
// rights but loses administration rights: vault create, rename and remove, headless-sync account
// and lifecycle administration, server plugin enable/disable, proxy-widening settings, and
// command execution.

const config = require("./config");

const SAFETY_MODE_CODE = "ESAFETYMODE";
const PROXY_MODE_RANK = { disabled: 0, allowlist: 1, any: 2 };

function refusal(feature) {
  return {
    error: `${feature} is disabled while production safety mode is on. Set IGNIS_SAFETY_MODE=off only on a development server.`,
    code: SAFETY_MODE_CODE,
  };
}

function isOn() {
  return config.safetyMode !== false;
}

// Express middleware: refuse the route while safety mode is on.
function refuseInSafetyMode(feature) {
  return (req, res, next) => {
    if (isOn()) {
      return res.status(403).json(refusal(feature));
    }

    next();
  };
}

// Returns a reason when the change would let the proxy reach more hosts than it does now.
function proxyWideningReason(change, current) {
  const currentMode = current.proxyMode;
  const nextMode = change.proxyMode ?? currentMode;

  if (PROXY_MODE_RANK[nextMode] > PROXY_MODE_RANK[currentMode]) {
    return `Changing proxyMode from ${currentMode} to ${nextMode}`;
  }

  // In "any" mode the allowlist is unused, so only additions to an active allowlist widen.
  if (
    change.proxyAllowlist !== undefined &&
    currentMode === "allowlist" &&
    nextMode === "allowlist"
  ) {
    const before = new Set(current.proxyAllowlist || []);
    const added = change.proxyAllowlist.filter((host) => !before.has(host));

    if (added.length > 0) {
      return "Adding hosts to proxyAllowlist";
    }
  }

  return null;
}

module.exports = {
  SAFETY_MODE_CODE,
  isOn,
  refusal,
  refuseInSafetyMode,
  proxyWideningReason,
};
