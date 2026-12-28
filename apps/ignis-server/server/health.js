const fs = require("fs");
const path = require("path");

// Liveness/readiness probe for the container HEALTHCHECK. Mounted before the host guard and
// the request logger, so a probe on 127.0.0.1 works with ALLOWED_HOSTS set and does not flood logs.
// It reveals nothing beyond ok/unavailable.
function createHealthHandler({ assetsPath, isReady }) {
  const indexHtml = path.join(assetsPath, "index.html");

  return function health(req, res) {
    const ok = isReady() && fs.existsSync(indexHtml);

    res.set("Cache-Control", "no-store");
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "unavailable" });
  };
}

module.exports = { createHealthHandler };
