"use strict";

const { parentPort, workerData } = require("node:worker_threads");

if (!parentPort) {
  throw new Error("coreIoWorker must run inside a worker_threads Worker");
}

const bundlePath = workerData && workerData.bundlePath
  ? workerData.bundlePath
  : require("node:path").join(__dirname, "sharedDiscussionsHost.bundle.cjs");

const hostBundle = require(bundlePath);
const files = hostBundle.createCoreFilesService({
  defaultCwd: (workerData && workerData.defaultCwd) || process.cwd(),
});
const logs = hostBundle.createCoreLogsService({
  logsRoot: workerData.logsRoot,
  nexusHome: workerData.nexusHome,
});

parentPort.on("message", async (msg) => {
  const { id, domain, command, args } = msg || {};
  try {
    let result;
    if (domain === "logs") {
      result = await logs.invoke(command, args || {});
    } else if (domain === "files") {
      result = await files.invoke(command, args || {});
    } else if (domain === "search" && command === "search.text") {
      result = await hostBundle.searchWorkspaceText(args || {});
    } else {
      throw new Error(`Unknown core IO worker domain: ${domain}`);
    }
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
