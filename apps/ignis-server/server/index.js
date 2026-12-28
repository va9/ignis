const express = require("express");
const path = require("path");
const compression = require("compression");
const config = require("./config");
const settings = require("./settings");
const { bodyLimits } = require("./body-limits");
const { createHostGuard } = require("./host-guard");
const { errorHandler } = require("./error-handler");
const { cacheControlFor } = require("./static/cache-headers");
const { buildIndexHtml } = require("./static/index-html");
const { getObsidianTerms } = require("./static/obsidian-terms");
const {
  createHostAllowlist,
  setupWebSocket,
  watcher,
  writeCoalescer,
} = require("@ignis/server-core");
const {
  BRIDGE_PLUGIN_ID,
  migratePluginsFromAllVaults,
} = require("./plugin-system/migrate-bridge");
const {
  initPlugins,
  shutdownPlugins,
  getBundledPluginDirs,
  getPluginDataDir,
} = require("./plugin-system/manager");
const obCli = require("./obsidian-account/ob-cli");
const { broker, allowedBinaries } = require("./exec/broker");
const pluginRoutes = require("./routes/plugins");
const { assertStartupPolicy } = require("./network-policy");
const { createHealthHandler } = require("./health");
const { recoverJournal, setRecoveryPromise } = require("./idempotency");
const { flushAll } = writeCoalescer;

let journalRecovered = false;

// Finalize or abort mutations a crash interrupted. Mutation routes wait for this pass.
setRecoveryPromise(
  recoverJournal({
    dataRoot: config.dataRoot,
    getVaultPath: config.getVaultPath,
  }).then(
    (stats) => {
      if (stats.prepared > 0 || stats.corrupt > 0) {
        console.warn(
          `[journal] Recovered ${stats.prepared} interrupted mutation(s): ${stats.finalized} finalized, ${stats.aborted} aborted; ${stats.corrupt} corrupt record(s) skipped; ${stats.vaultTemps} partial temp file(s) removed`,
        );
      }
    },
    (e) => console.error("[journal] Recovery pass failed:", e.message),
  ).finally(() => {
    journalRecovered = true;
  }),
);

writeCoalescer.configure({ writeCoalesceMs: settings.get("writeCoalesceMs") });
watcher.configure({ ignoredPaths: settings.resolveIgnoreLines() });
obCli.init({
  obHome: path.join(
    getPluginDataDir(config.dataRoot, "headless-sync"),
    "ob-home",
  ),
});

const REPO_ROOT = path.join(__dirname, "..", "..", "..");

try {
  assertStartupPolicy({
    bindAddress: config.bindAddress,
    wsOrigins: settings.get("wsOrigins"),
  });
} catch (e) {
  // network-policy errors are deliberate operator messages.
  console.error(`[ignis] ${e.message}`);
  process.exit(1);
}

const ANSI_RED = "\x1b[31m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_RESET = "\x1b[0m";

const app = express();

// Before the host guard and logger: the container HEALTHCHECK probes 127.0.0.1 every 30 s.
app.get(
  "/healthz",
  createHealthHandler({
    assetsPath: config.obsidianAssetsPath,
    isReady: () => journalRecovered,
  }),
);

app.use(bodyLimits());
app.use(compression());

// logger middleware
app.use((req, res, next) => {
  const start = Date.now();
  const origEnd = res.end;

  res.end = function (...args) {
    const duration = Date.now() - start;
    const status = res.statusCode;

    const color =
      status >= 500 ? ANSI_RED : status >= 400 ? ANSI_YELLOW : ANSI_GREEN;

    const path =
      req.originalUrl.length > 80
        ? req.originalUrl.slice(0, 80) + "..."
        : req.originalUrl;

    console.log(
      `${color}${req.method} ${status}${ANSI_RESET} ${path} (${duration}ms)`,
    );

    origEnd.apply(this, args);
  };

  next();
});

const hostAllowlist = createHostAllowlist(settings.get("allowedHosts"));

if (hostAllowlist) {
  app.use(createHostGuard(hostAllowlist));
}

const fsRoutes = require("./routes/fs");
const vaultRoutes = require("./routes/vault");
const proxyRoutes = require("./routes/proxy");
const versionRoutes = require("./routes/version");
const settingsRoutes = require("./routes/settings");
const bootstrapRoutes = require("./routes/bootstrap");
const vaultFilesRoutes = require("./routes/vault-files");
const execRoutes = require("./routes/exec");
const bootstrapCache = require("./cache");
const treeReconcile = require("./cache/reconcile");
const { createMetadataChannel } = require("./cache/metadata-channel");
const { registerCacheListeners } = require("./cache/listeners");
const vaultLifecycle = require("./vault/lifecycle");

app.use("/assets", express.static(path.join(__dirname, "assets")));

app.use("/api/fs", fsRoutes);
app.use("/api/vault", vaultRoutes);
app.use("/api/proxy", proxyRoutes);
app.use("/api/version", versionRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/plugins", pluginRoutes);
app.use("/api/bootstrap", bootstrapRoutes);
app.use("/api/exec", execRoutes);

app.use("/vault-files", vaultFilesRoutes);

app.get(["/", "/index.html"], (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Cache-Control", "no-cache");
  res.send(buildIndexHtml());
});

app.get("/favicon.png", (req, res) => {
  res.sendFile(path.join(REPO_ROOT, "images", "favicon.png"));
});

app.get("/manifest.webmanifest", (req, res) => {
  res.sendFile(path.join(__dirname, "assets", "manifest.webmanifest"));
});

// Cache headers for static assets, by version query.
// Set before express.static, which only fills Cache-Control when it is not already present.
app.use((req, res, next) => {
  const cacheControl = cacheControlFor(req.path, !!req.query.v);

  if (cacheControl) {
    res.setHeader("Cache-Control", cacheControl);
  }

  next();
});

app.use(express.static(path.join(REPO_ROOT, "packages", "ui", "dist")));
app.use(express.static(path.join(REPO_ROOT, "packages", "shim", "dist")));

app.use(express.static(config.obsidianAssetsPath));

function warnChildProcessEnabled() {
  const allowedPaths =
    allowedBinaries.size > 0
      ? [...allowedBinaries]
      : ["none (no entry resolved)"];
  const allowedEnvNames = config.childProcessEnv.allowed;
  const setEnvNames = Object.keys(config.childProcessEnv.set);

  console.warn("[exec] EXPERIMENTAL_UNSAFE_CHILD_PROCESS is on.");
  console.warn(
    "[exec] Anyone who can reach this instance, and every installed plugin, can run these programs with any arguments as the server user:",
  );

  for (const allowedPath of allowedPaths) {
    console.warn(`[exec]   ${allowedPath}`);
  }

  if (allowedEnvNames.length > 0) {
    console.warn(
      `[exec] Plugins may also set the following environment variables: ${allowedEnvNames.join(", ")}`,
    );
  }

  if (setEnvNames.length > 0) {
    console.warn(
      `[exec] Every program gets the following environment variables: ${setEnvNames.join(", ")}`,
    );
  }

  console.warn(
    "[exec] Allowing git or an interpreter enables arbitrary code execution. See https://ignis.thiefling.com/docs/server/command-execution/",
  );
}

const server = app.listen(config.port, config.bindAddress, async () => {
  const { address, port } = server.address();
  const shownHost = address.includes(":") ? `[${address}]` : address;

  console.log(`[ignis] Server running on http://${shownHost}:${port}`);
  console.log(
    `[ignis] WebSocket origins: ${settings.get("wsOrigins").join(", ") || "same origin only"}`,
  );
  console.log(`[ignis] Vault root: ${config.vaultRoot}`);
  console.log(`[ignis] Vaults: ${Object.keys(config.vaults).join(", ")}`);
  console.log(
    config.safetyMode
      ? "[ignis] Production safety mode: on (vault and sync administration disabled, deletes quarantined)"
      : `${ANSI_YELLOW}[ignis] Production safety mode: OFF (IGNIS_SAFETY_MODE=off). Use only for development.${ANSI_RESET}`,
  );

  if (hostAllowlist) {
    console.log(
      `[ignis] Allowed hosts: ${hostAllowlist.hostnames.join(", ") || "none (no entry of ALLOWED_HOSTS is usable)"}`,
    );
  }

  if (config.childProcessEnabled) {
    warnChildProcessEnabled();
  }

  getObsidianTerms();

  await initPlugins({ app, config, wss, watcher });

  const bundledPluginDirs = getBundledPluginDirs();

  for (const { distDir } of bundledPluginDirs) {
    app.use(express.static(distDir));
  }

  app.use(errorHandler);

  await migratePluginsFromAllVaults(
    config.vaultRoot,
    [BRIDGE_PLUGIN_ID, ...bundledPluginDirs.map((d) => d.bundledPluginId)],
    { dataRoot: config.dataRoot },
  ).catch((e) => console.error("[ignis] Plugin migration failed:", e.message));

  bootstrapCache
    .warmUp()
    .catch((e) => console.warn("[bootstrap] warm-up error:", e.message));
});

const wss = setupWebSocket(server, {
  getVaultPath: config.getVaultPath,
  originAllowlist: settings.get("wsOrigins"),
  hostAllowlist,
});
vaultLifecycle.setWss(wss);

const metadataChannel = createMetadataChannel(wss);

registerCacheListeners({
  bootstrapCache,
  metadataChannel,
  watcher,
  writeCoalescer,
});

watcher.onWatcherStart((vaultId) => {
  bootstrapCache.markForRevalidation(vaultId);
  treeReconcile.startSchedule(vaultId);
});

bootstrapCache.onStaleEntryServed((vaultId) =>
  treeReconcile.scheduleReconcile(vaultId),
);

// Per-client listeners die along with their watcher.
watcher.onWatcherRebuild((vaultId) => {
  // force revalidation to ensure any missed changes are picked up
  bootstrapCache.invalidateVault(vaultId);
  wss.closeVaultSockets(vaultId);
});

writeCoalescer.onFlushGiveUp((absPath) => {
  const match = config.vaultForPath(absPath);

  if (!match) {
    return;
  }

  wss.broadcastToVault(match.vaultId, {
    type: "write-giveup",
    path: match.relPath,
  });
});

async function gracefulShutdown(signal) {
  console.log(`\n[ignis] Received ${signal}, shutting down gracefully...`);

  await flushAll();
  await shutdownPlugins();
  await broker.shutdown();

  server.close(() => {
    console.log("[ignis] Server closed");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("[ignis] Forced shutdown after timeout");
    process.exit(1);
  }, 10000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
