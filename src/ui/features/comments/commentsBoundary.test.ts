// Guard (C40): the core comments code depends on no host, and only the one
// adapter names wire fields, so a change to the C39 wire shape is a fix in
// src/ports/comments/runtimeCommentsPort.ts alone.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const CORE_ROOTS = ["src/ui/features/comments", "src/ports/comments"];
const ADAPTER = "src/ports/comments/runtimeCommentsPort.ts";

function* walk(path: string): Generator<string> {
  for (const entry of readdirSync(path)) {
    const full = join(path, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) yield full;
  }
}

function coreFiles(): string[] {
  return CORE_ROOTS.flatMap((root) =>
    [...walk(join(ROOT, root))].map((file) => relative(ROOT, file).split("\\").join("/")),
  );
}

const HOST_IMPORT =
  /from\s+["'][^"']*(?:action-board|nexus|projects-dashboard|project-wiki|@\/plugin|plugins\/|@\/ui\/extensions)[^"']*["']/;
const WIRE_FIELD =
  /\b(?:thread_id|subject_ref|subject_kind|subject_key|entry_count|entries_before|threads_before|created_at|closed_at|removed_at|added_at|target_id|project_id|thread_recipient_id|entry_recipient_id|entry_limit|thread_limit|include_removed|recipient_id)\b/;

describe("core comments boundary", () => {
  it("imports no Action Board, Nexus, plugin or extension code", () => {
    const offenders = coreFiles().filter((file) => HOST_IMPORT.test(readFileSync(join(ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("names wire fields only in the runtime adapter", () => {
    const offenders = coreFiles()
      .filter((file) => file !== ADAPTER)
      .filter((file) => WIRE_FIELD.test(readFileSync(join(ROOT, file), "utf8")));
    expect(offenders).toEqual([]);
    expect(WIRE_FIELD.test(readFileSync(join(ROOT, ADAPTER), "utf8"))).toBe(true);
  });
});
