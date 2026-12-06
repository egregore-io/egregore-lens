// Guard: the action-item runtime functions (and their wire commands) are
// called only by the runtime layer, the host boundary that re-exports them,
// and the Action Board store. Every other view reads and writes action items
// through the store or, outside the Action Board, through the official
// `actionItems` integration source.
//
// Writers in other extensions that have NO legal seam to the store yet are
// enumerated below with the exact functions they call (closed list, shrink
// only, the same ratchet as scripts/check-ui-architecture.mjs): a new caller
// fails, a new function at a listed caller fails, and an entry that no longer
// occurs fails until it is deleted. The `actionItems` integration source
// (src/ports/extensions/ProjectIntegrationPort.ts) is read-only, and Projects
// may not import the Action Board store, so these writes stay on the host
// runtime functions; the backend's action_items_changed event refreshes the
// store after each of them.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SCAN_ROOTS = ["src", "plugins"];
const CALLER_PATTERN =
  /\b(createActionItem|updateActionItem|deleteActionItem|listActionItems)\b|\bactionItems\s*\.\s*(list|create|update|delete)\b|projects\.action_item(?:s_list|_create|_update|_delete)\b/g;

/** Plumbing that defines or re-exports the runtime functions. */
const ALLOWED_PREFIXES = ["src/runtime/"];
const ALLOWED_FILES = new Set([
  "src/stores/extensions/extensionRuntime.ts",
  "src/ui/extensions/host.ts",
  "src/ui/extensions/action-board/actionBoardStore.ts",
]);

/** Writers with no legal seam to the store (see header). Shrink only. */
const STOPPED_CALLERS: Record<string, readonly string[]> = {
  // Shared Close/Reopen hook falls back to host actionItems.update outside Action Board (e.g. ticket peeks).
  "src/stores/extensions/ticketClose.ts": [
    "actionItems.update",
  ],
  // The plan-comment sync (by column kind) lives with the plan-comment store, used by the document view.
  "src/ui/extensions/project-wiki/planCommentStore.ts": [
    "createActionItem",
    "listActionItems",
    "updateActionItem",
  ],
  "src/ui/extensions/projects-dashboard/ProjectCodingPanelsSurface.tsx": [
    "updateActionItem",
  ],
};

function* walk(path: string): Generator<string> {
  for (const entry of readdirSync(path)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const full = join(path, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(entry)) yield full;
  }
}

function isTest(file: string) {
  return /[._](test|spec)\.tsx?$/.test(file) || /\/(tests|__tests__)\//.test(file);
}

function directCallers(): Map<string, string[]> {
  const callers = new Map<string, string[]>();
  for (const root of SCAN_ROOTS) {
    for (const full of walk(join(ROOT, root))) {
      const file = relative(ROOT, full).split("\\").join("/");
      if (isTest(file)) continue;
      if (ALLOWED_FILES.has(file)) continue;
      if (ALLOWED_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
      const names = new Set<string>();
      for (const match of readFileSync(full, "utf8").matchAll(CALLER_PATTERN)) {
        names.add(match[0].replace(/\s+/g, ""));
      }
      if (names.size) callers.set(file, [...names].sort());
    }
  }
  return callers;
}

describe("action-item runtime callers", () => {
  it("are only the runtime layer, the host boundary, the Action Board store and the enumerated stopped writers", () => {
    expect(Object.fromEntries(directCallers())).toEqual(STOPPED_CALLERS);
  });
});
