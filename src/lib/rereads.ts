/**
 * Many signals, one read at a time: a signal during a read asks for one more
 * after it. `end` stops it, a read that is out included.
 */
export function rereads(read: () => Promise<unknown>): { again(): void; end(): void } {
  let live = true;
  let busy = false;
  let changed = false;
  async function run() {
    busy = true;
    do {
      changed = false;
      try { await read(); } catch { /* The read itself says why. */ }
    } while (live && changed);
    busy = false;
  }
  return {
    again() {
      if (!live) return;
      changed = true;
      if (!busy) void run();
    },
    end() { live = false; },
  };
}
