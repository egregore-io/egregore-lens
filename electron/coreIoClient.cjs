"use strict";

const path = require("node:path");
const { Worker } = require("node:worker_threads");

const DEFAULT_LOG_TIMEOUT_MS = 10_000;
const DEFAULT_FILE_TIMEOUT_MS = 15_000;
const TOO_MUCH_MESSAGE = "Too much data to search — choose a shorter time window.";

/**
 * Runs blocking SQLite log queries and large filesystem reads/trees off the
 * Electron main process in dedicated worker_threads workers.
 *
 * - Log queries are cancellable and bounded by a hard timeout (default 10s).
 *   A new `logs.search` supersedes any in-flight search by terminating and
 *   respawning the worker cleanly so SQLite reads abort immediately.
 * - Large file reads and directory trees run in a separate worker so they
 *   never block the main event loop or wait behind a log query.
 */
function createCoreIoClient({
  bundlePath = path.join(__dirname, "sharedDiscussionsHost.bundle.cjs"),
  workerPath = path.join(__dirname, "coreIoWorker.cjs"),
  defaultCwd = process.cwd(),
  logsRoot,
  nexusHome,
  logTimeoutMs = DEFAULT_LOG_TIMEOUT_MS,
  fileTimeoutMs = DEFAULT_FILE_TIMEOUT_MS,
}) {
  let nextId = 1;

  function makeLane(laneTimeoutMs) {
    let worker = null;
    let active = null; // { id, command, resolve, reject, timer }
    const queue = [];

    function spawnWorker() {
      const w = new Worker(workerPath, {
        workerData: { bundlePath, defaultCwd, logsRoot, nexusHome },
      });
      w.on("message", (msg) => {
        if (worker !== w || !active || msg.id !== active.id) return;
        const job = active;
        active = null;
        clearTimeout(job.timer);
        if (msg.ok) job.resolve(msg.result);
        else job.reject(new Error(msg.error || "Worker error"));
        pump();
      });
      w.on("error", (err) => {
        if (worker !== w) return;
        const job = active;
        active = null;
        if (job) {
          clearTimeout(job.timer);
          job.reject(err);
        }
        worker = null;
        pump();
      });
      w.on("exit", (code) => {
        if (worker !== w) return;
        worker = null;
        if (active) {
          const job = active;
          active = null;
          clearTimeout(job.timer);
          job.reject(new Error(`Core IO worker exited (${code})`));
        }
        pump();
      });
      worker = w;
      return w;
    }

    function abortActive(reasonResult, isError = false) {
      if (!active) return;
      const job = active;
      active = null;
      clearTimeout(job.timer);
      const staleWorker = worker;
      worker = null;
      if (staleWorker) {
        staleWorker.terminate().catch(() => {});
      }
      if (isError) job.reject(reasonResult);
      else job.resolve(reasonResult);
    }

    function pump() {
      if (active || queue.length === 0) return;
      const next = queue.shift();
      const w = worker || spawnWorker();
      const id = nextId++;
      const timeoutMs = next.timeoutMs ?? laneTimeoutMs;
      const timer = setTimeout(() => {
        if (!active || active.id !== id) return;
        if (next.onTimeout) {
          abortActive(next.onTimeout(), false);
        } else {
          abortActive(new Error(TOO_MUCH_MESSAGE), true);
        }
        pump();
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      active = {
        id,
        command: next.command,
        resolve: next.resolve,
        reject: next.reject,
        timer,
      };
      w.postMessage({ id, domain: next.domain, command: next.command, args: next.args });
    }

    return {
      run({ domain, command, args, timeoutMs, supersedeCommand, onTimeout, onSuperseded }) {
        if (supersedeCommand) {
          // Drop queued duplicates of the same command
          for (let i = queue.length - 1; i >= 0; i--) {
            if (queue[i].command === supersedeCommand) {
              const dropped = queue.splice(i, 1)[0];
              dropped.resolve(onSuperseded ? onSuperseded() : { lines: [], truncated: false, error: "Superseded by newer search" });
            }
          }
          // Abort in-flight duplicate immediately so SQLite stops
          if (active && active.command === supersedeCommand) {
            abortActive(onSuperseded ? onSuperseded() : { lines: [], truncated: false, error: "Superseded by newer search" }, false);
          }
        }
        return new Promise((resolve, reject) => {
          queue.push({ domain, command, args, timeoutMs, onTimeout, resolve, reject });
          pump();
        });
      },
      async close() {
        while (queue.length > 0) {
          const item = queue.shift();
          item.reject(new Error("Core IO client closed"));
        }
        if (active) {
          abortActive(new Error("Core IO client closed"), true);
        }
        if (worker) {
          const w = worker;
          worker = null;
          await w.terminate().catch(() => {});
        }
      },
    };
  }

  const logLane = makeLane(logTimeoutMs);
  const fileLane = makeLane(fileTimeoutMs);

  return {
    runLogQuery(command, args, opts = {}) {
      const isSearch = command === "logs.search";
      const isFacets = command === "logs.facets";
      return logLane.run({
        domain: "logs",
        command,
        args,
        timeoutMs: opts.timeoutMs ?? logTimeoutMs,
        supersedeCommand: isSearch ? "logs.search" : undefined,
        onSuperseded: isSearch
          ? () => ({ lines: [], truncated: false, error: "Cancelled by newer search" })
          : undefined,
        onTimeout: isSearch
          ? () => ({ lines: [], truncated: true, error: TOO_MUCH_MESSAGE })
          : isFacets
            ? () => ({
                sources: ["nexus"],
                levels: [],
                components: [],
                agents: [],
                events: [],
                outcomes: [],
                min_time: null,
                max_time: null,
              })
            : undefined,
      });
    },

    runFileRead(command, args, opts = {}) {
      return fileLane.run({
        domain: "files",
        command,
        args,
        timeoutMs: opts.timeoutMs ?? fileTimeoutMs,
      });
    },

    runSearch(command, args, opts = {}) {
      const isTextSearch = command === "search.text";
      return fileLane.run({
        domain: "search",
        command,
        args,
        timeoutMs: opts.timeoutMs ?? fileTimeoutMs,
        supersedeCommand: isTextSearch ? "search.text" : undefined,
        onSuperseded: isTextSearch
          ? () => ({ hits: [], scannedFiles: 0, truncated: false, error: "Cancelled by newer search" })
          : undefined,
        onTimeout: isTextSearch
          ? () => ({ hits: [], scannedFiles: 0, truncated: true, error: TOO_MUCH_MESSAGE })
          : undefined,
      });
    },

    async close() {
      await Promise.all([logLane.close(), fileLane.close()]);
    },
  };
}

module.exports = {
  createCoreIoClient,
  DEFAULT_LOG_TIMEOUT_MS,
  TOO_MUCH_MESSAGE,
};
