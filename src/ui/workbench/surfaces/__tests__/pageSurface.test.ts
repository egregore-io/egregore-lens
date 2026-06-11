import { test } from "vitest";
import assert from "node:assert/strict";
import { surfaceToPane } from "../surfacePaneBridge";
import { surfaceKindForContribution } from "../surfacePaneIds";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

function pageSurface(params?: Record<string, unknown>): SurfaceInstance {
  return {
    id: "s1",
    kind: "page",
    title: "Profiles",
    closePolicy: "close-leaf",
    regionAffinity: "main",
    ...(params !== undefined ? { params } : {}),
  };
}

test("page surface renders the contribution carried in params", () => {
  const pane = surfaceToPane(pageSurface({ contributionId: "profiles" }), true);
  assert.equal(pane.componentId, "profiles");
  assert.equal(pane.slot, "main");
});

test("page surface without params falls back to chat", () => {
  const pane = surfaceToPane(pageSurface(), true);
  assert.equal(pane.componentId, "chat");
});

test("native contributions keep their own surface kind; app pages do not", () => {
  assert.equal(surfaceKindForContribution("settings"), "settings");
  assert.equal(surfaceKindForContribution("chat"), "chat");
  // App pages have no native kind — they ride the generic page surface.
  assert.equal(surfaceKindForContribution("profiles"), null);
  assert.equal(surfaceKindForContribution("extensions"), null);
  assert.equal(surfaceKindForContribution("agents"), null);
});
