"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * Shared loader for Electron TypeScript core hosts (plugin registry, projects,
 * settings) backed by lens.db over the Nexus plugin bridge.
 *
 * - Loads the compiled host bundle lazily, once per host instance.
 * - Fails softly when the bridge is unavailable so Lens continues working on
 *   installations without the bridge.
 * - Provides a one-time read-only takeover helper that writes an atomic 0600
 *   marker only after legacy data has been copied into the bridge store,
 *   leaving the legacy files untouched as a rollback path.
 */
function createCoreBridgeHost({ name, load, start, warn = () => {} }) {
  let servicePromise = null;
  let available = false;
  let unavailableReason = null;

  async function getService() {
    if (servicePromise) return servicePromise;
    servicePromise = (async () => {
      try {
        const bundle = load();
        const service = await start(bundle);
        available = true;
        unavailableReason = null;
        return service;
      } catch (error) {
        available = false;
        unavailableReason = error instanceof Error ? error.message : String(error);
        servicePromise = null;
        warn(`core.${name}.bridge_unavailable`);
        throw error;
      }
    })();
    return servicePromise;
  }

  function reset() {
    servicePromise = null;
    available = false;
  }

  return {
    name,
    getService,
    reset,
    isAvailable: () => available,
    unavailableReason: () => unavailableReason,
  };
}

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function renameAtomic(tmp, target) {
  const maxAttempts = 5;
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.promises.rename(tmp, target);
      return;
    } catch (error) {
      const code = error && error.code;
      if (attempt >= maxAttempts || !code || !RETRYABLE_RENAME_CODES.has(code)) {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

/**
 * Run a one-time read-only takeover from legacy storage into the bridge store.
 * Never modifies or deletes legacy files. Writes the marker only after `apply`
 * succeeds so an interrupted takeover retries cleanly on next start.
 */
async function runOneTimeTakeover({ markerPath, readLegacy, apply }) {
  if (fs.existsSync(markerPath)) {
    return { ran: false, reason: "already_taken_over" };
  }
  const legacy = await readLegacy();
  if (!legacy) {
    return { ran: false, reason: "no_legacy_data" };
  }
  const summary = await apply(legacy);
  await fs.promises.mkdir(path.dirname(markerPath), { recursive: true });
  const tmp = `${markerPath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({ takenOverAt: new Date().toISOString(), summary }, null, 2) + "\n";
  try {
    await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
    await renameAtomic(tmp, markerPath);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  return { ran: true, summary };
}

module.exports = { createCoreBridgeHost, runOneTimeTakeover };
