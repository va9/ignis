// Container HEALTHCHECK: exits 0 when GET /healthz answers 200 within the timeout.
// Uses Node's http client, so the runtime image needs no curl or wget.

const http = require("http");

const port = Number(process.env.PORT) || 8080;
const host = process.env.IGNIS_HEALTHCHECK_HOST || "127.0.0.1";

const req = http.get(
  { host, port, path: "/healthz", timeout: 4000 },
  (res) => {
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
  },
);

req.on("timeout", () => req.destroy(new Error("timeout")));
req.on("error", () => process.exit(1));
