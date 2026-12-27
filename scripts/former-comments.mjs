#!/usr/bin/env node
// The way back from the discussions in Nexus to the comments that Lens kept itself. For an earlier Lens, while no Lens runs
// on the data folder. Neither side loses anything: what is in Nexus stays there, and counts again when this Lens is started.
//   node scripts/former-comments.mjs <the Lens data folder>
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

/** True when the discussions in Nexus counted until now. */
export function useFormerComments(folder) {
  const file = path.join(folder, "cache", "ui-cache.sqlite3");
  if (!existsSync(file)) throw new Error("There is no Lens data in " + folder);
  const data = new DatabaseSync(file);
  try {
    data.exec("PRAGMA busy_timeout = 5000");
    return data.prepare("DELETE FROM board_meta WHERE key = 'shared_discussions'").run().changes > 0;
  } finally {
    data.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) {
    console.error("Name the Lens data folder.");
    process.exit(2);
  }
  console.log(useFormerComments(path.resolve(process.argv[2])) ? "The former comments count again." : "The former comments were in use already.");
}
