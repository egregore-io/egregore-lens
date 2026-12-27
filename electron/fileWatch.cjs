"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * Tells when a file that somebody looks at changes on the disk, whoever changes it. Its folder is
 * watched, not the file: an editor that writes a new file under the old name would leave a watch on
 * the old one behind. One watch for each file, whatever the number of places that show it.
 */
function createFileWatch({ tell, gatherMs = 200, watchFolder = fs.watch }) {
  const watched = new Map(); // path -> { watcher, owners: Map(owner -> places), timer }
  const same = process.platform === "win32" ? (a, b) => a.toLowerCase() === b.toLowerCase() : (a, b) => a === b;

  function close(file) {
    const entry = watched.get(file);
    if (!entry) return;
    watched.delete(file);
    clearTimeout(entry.timer);
    entry.watcher.close();
  }

  function add(owner, file) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return;
    let entry = watched.get(file);
    if (!entry) {
      let real = file;
      try { real = fs.realpathSync(file); } catch { /* It may be on its way to its new name. */ }
      const name = path.basename(real);
      const made = { owners: new Map(), timer: null, watcher: null };
      // Writes that come together are told once, so that nobody reads a file that is half written.
      const changed = () => {
        made.timer ??= setTimeout(() => {
          made.timer = null;
          for (const each of made.owners.keys()) tell(each, file);
        }, gatherMs);
      };
      try {
        made.watcher = watchFolder(path.dirname(real), { persistent: false }, (_kind, which) => {
          if (which === null || which === undefined || same(String(which), name)) changed();
        });
      } catch {
        return; // The folder is not there or cannot be watched: the file is looked at when the person comes back.
      }
      made.watcher.on("error", () => { changed(); made.watcher.close(); });
      watched.set(file, entry = made);
    }
    entry.owners.set(owner, (entry.owners.get(owner) ?? 0) + 1);
  }

  function remove(owner, file) {
    const entry = watched.get(file);
    if (!entry?.owners.has(owner)) return;
    const places = entry.owners.get(owner) - 1;
    if (places > 0) entry.owners.set(owner, places);
    else entry.owners.delete(owner);
    if (!entry.owners.size) close(file);
  }

  return {
    add,
    remove,
    removeOwner(owner) {
      for (const [file, entry] of [...watched]) if (entry.owners.delete(owner) && !entry.owners.size) close(file);
    },
    closeAll() { for (const file of [...watched.keys()]) close(file); },
    count: () => watched.size,
  };
}

module.exports = { createFileWatch };
