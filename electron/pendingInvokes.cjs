"use strict";

class PendingInvokeRegistry {
  constructor({ timeoutMs = 35_000, maxPending = 256 } = {}) {
    this.timeoutMs = positiveInteger(timeoutMs, 35_000);
    this.maxPending = positiveInteger(maxPending, 256);
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  register(id, command, resolve, reject) {
    if (this.entries.size >= this.maxPending) {
      const counts = new Map();
      for (const entry of this.entries.values()) {
        const key = entry.command || "unknown";
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const top = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      process.stderr.write(
        `[lens:bridge] pending invoke capacity ${this.maxPending} exceeded rejecting ${command || "unknown"}; active: ${top}\n`,
      );
      reject(
        new Error(
          `Python bridge is busy (pending invoke capacity ${this.maxPending} exceeded)`,
        ),
      );
      return false;
    }
    // The Python scheduler allows 105s for a cold agent launch.
    const timeoutMs = command === "nexus.agent_launch" ? Math.max(this.timeoutMs, 110_000) : this.timeoutMs;
    const timer = setTimeout(() => {
      const pending = this.entries.get(id);
      if (!pending) return;
      this.entries.delete(id);
      const label = command || "Python bridge invoke";
      process.stderr.write(
        `[lens:bridge] ${label} timed out after ${timeoutMs}ms (remaining pending=${this.entries.size})\n`,
      );
      const timeoutError = new Error(
        `${label} timed out after ${timeoutMs}ms`,
      );
      timeoutError.code = "BACKEND_TIMEOUT";
      timeoutError.label = label;
      timeoutError.timeoutMs = timeoutMs;
      pending.reject(timeoutError);
    }, timeoutMs);
    timer.unref?.();
    this.entries.set(id, { resolve, reject, timer, command: command || "unknown" });
    return true;
  }

  resolve(id, value) {
    const pending = this.#take(id);
    if (!pending) return false;
    pending.resolve(value);
    return true;
  }

  reject(id, error) {
    const pending = this.#take(id);
    if (!pending) return false;
    pending.reject(error);
    return true;
  }

  rejectAll(error) {
    const entries = Array.from(this.entries.values());
    this.entries.clear();
    for (const pending of entries) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  #take(id) {
    const pending = this.entries.get(id);
    if (!pending) return null;
    this.entries.delete(id);
    clearTimeout(pending.timer);
    return pending;
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

module.exports = { PendingInvokeRegistry };
