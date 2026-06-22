import { test } from "vitest";
import assert from "node:assert/strict";
import {
  createEmptySlots,
  type WorkbenchPane,
  type WorkbenchSlotId,
  type WorkbenchSlots,
} from "@/ui/workbench/protocol";
import {
  dropStrandedRailCompanions,
  type RailCompanionHealDeps,
} from "./railCompanionHeal";

// A pane whose `surfaceId` carries an explicit `companionOf:<owner>` marker is a
// view-companion in these tests; everything else is a free-standing pane. This
// mirrors the live signal (ExtensionSurfaceContribution.companionOf) without
// dragging the extension registry into a pure-logic test.
function pane(
  id: string,
  slot: WorkbenchSlotId,
  surfaceId?: string,
): WorkbenchPane {
  return {
    active: false,
    chrome: slot === "left" ? "rail" : "main",
    id,
    kind: surfaceId ? "extension" : "chat",
    slot,
    title: id,
    ...(surfaceId ? { extensionId: "lens.projects", surfaceId } : {}),
  };
}

// Fake deps: a pane is a companion iff its surfaceId encodes `<surface>@<owner>`;
// the owner is "present in main" iff it is listed in `ownersInMain`.
function deps(ownersInMain: string[]): RailCompanionHealDeps {
  const present = new Set(ownersInMain);
  return {
    companionOwnerOf(p) {
      const marker = p.surfaceId?.includes("@") ? p.surfaceId.split("@")[1] : null;
      return marker ? { extensionId: "lens.projects", ownerSurfaceId: marker } : null;
    },
    ownerPresentInMain(owner) {
      return present.has(owner.ownerSurfaceId);
    },
  };
}

function slotsWith(panes: WorkbenchPane[]): WorkbenchSlots {
  const slots = createEmptySlots();
  for (const p of panes) slots[p.slot].push(p);
  return slots;
}

test("keeps free-standing (non-companion) panes untouched", () => {
  const slots = slotsWith([pane("nav", "left"), pane("chat", "main")]);
  const healed = dropStrandedRailCompanions(slots, deps([]));
  assert.deepEqual(
    healed.left.map((p) => p.id),
    ["nav"],
  );
  assert.deepEqual(
    healed.main.map((p) => p.id),
    ["chat"],
  );
});

test("keeps a companion whose owner IS present in main (legit takeover)", () => {
  const slots = slotsWith([pane("files", "left", "project-coding-files@project-coding")]);
  const healed = dropStrandedRailCompanions(slots, deps(["project-coding"]));
  assert.deepEqual(
    healed.left.map((p) => p.id),
    ["files"],
    "companion survives while its owner holds main",
  );
});

test("drops a STRANDED companion whose owner is gone from main (the nav trap)", () => {
  const slots = slotsWith([pane("files", "left", "project-coding-files@project-coding")]);
  const healed = dropStrandedRailCompanions(slots, deps([]));
  assert.equal(
    healed.left.length,
    0,
    "stranded left companion is evicted so the rail can fall back to nav",
  );
});

test("evicts only the stranded companion, preserving a real nav pane beside it", () => {
  const slots = slotsWith([
    pane("nav", "left"),
    pane("files", "left", "project-coding-files@project-coding"),
  ]);
  const healed = dropStrandedRailCompanions(slots, deps([]));
  assert.deepEqual(
    healed.left.map((p) => p.id),
    ["nav"],
    "nav stays, stranded companion goes",
  );
});

test("enforces the invariant across every slot, not just the rail", () => {
  const slots = slotsWith([
    pane("files", "left", "project-coding-files@project-coding"),
    pane("panels", "right", "project-coding-panels@project-coding"),
  ]);
  const healed = dropStrandedRailCompanions(slots, deps([]));
  assert.equal(healed.left.length, 0);
  assert.equal(healed.right.length, 0);
});
