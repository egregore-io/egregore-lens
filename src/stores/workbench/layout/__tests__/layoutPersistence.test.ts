import { test } from "vitest";
import assert from "node:assert/strict";

import {
  createDefaultLayout,
  createIdFactory,
  leaves,
  restoreRegion,
  surfaceIdsInTree,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  deserializeLayout,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "../persistence";
import { migrateLegacyLayout, type LegacyLayoutInput } from "../migrateLegacyLayout";

function defaultState(): WorkbenchLayoutState {
  return createDefaultLayout(createIdFactory());
}

function defaultStateWithRight(): WorkbenchLayoutState {
  const ids = createIdFactory();
  return restoreRegion(createDefaultLayout(ids), "right", ids);
}

function regionKinds(state: WorkbenchLayoutState, region: "main" | "right" | "bottom"): string[] {
  return surfaceIdsInTree(state.regions[region].tree)
    .map((surfaceId) => state.surfaces[surfaceId]?.kind ?? "?")
    .sort();
}

// --- Persistence ------------------------------------------------------------

test("storage key is the dedicated v1 tiling key (not the legacy window key)", () => {
  assert.equal(TILING_LAYOUT_STORAGE_KEY, "egregore-lens.surface-tiling-layout.v1");
});

test("serialize -> deserialize round-trips the default layout", () => {
  const state = defaultState();
  const restored = deserializeLayout(serializeLayout(state));
  assert.deepEqual(restored, state);
});

test("deserialize rejects non-v2 / broken / invariant-violating payloads", () => {
  assert.equal(deserializeLayout(null), null);
  assert.equal(deserializeLayout("not json"), null);
  assert.equal(deserializeLayout(JSON.stringify({ schemaVersion: 1 })), null);

  const state = defaultState();
  // main with no chat -> rejected
  const noChat: WorkbenchLayoutState = {
    ...state,
    surfaces: Object.fromEntries(
      Object.entries(state.surfaces).map(([id, s]) => [
        id,
        s.id === state.activeSurfaceId ? { ...s, kind: "settings" as const } : s,
      ]),
    ),
  };
  assert.equal(deserializeLayout(serializeLayout(noChat)), null);

  // dangling surface reference -> rejected
  const dangling: WorkbenchLayoutState = { ...state, surfaces: {} };
  assert.equal(deserializeLayout(serializeLayout(dangling)), null);

  // null main tree -> rejected
  const nullMain: WorkbenchLayoutState = {
    ...state,
    regions: { ...state.regions, main: { ...state.regions.main, tree: null } },
  };
  assert.equal(deserializeLayout(serializeLayout(nullMain)), null);
});

test("persisted layout JSON carries no stream/content fields", () => {
  const json = serializeLayout(defaultState());
  assert.ok(!/contents|messages|streamText|toolOutput|scrollHeight/.test(json));
});

test("deserialize normalizes the old default right split into tabs", () => {
  const state = defaultStateWithRight();
  const [explorerId, contextId] = surfaceIdsInTree(state.regions.right.tree);
  const oldDefaultSplit: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        activeSurfaceId: explorerId,
        tree: {
          id: "old-default-right-split",
          type: "split",
          direction: "column",
          children: [
            { id: "old-explorer-leaf", type: "leaf", surfaceId: explorerId },
            { id: "old-context-leaf", type: "leaf", surfaceId: contextId },
          ],
          sizes: [0.6, 0.4],
        },
      },
    },
  };

  const restored = deserializeLayout(JSON.stringify(oldDefaultSplit));
  assert.ok(restored);
  assert.equal(leaves(restored.regions.right.tree).length, 1);
  assert.deepEqual(regionKinds(restored, "right"), ["context", "explorer"]);
  assert.equal(restored.regions.right.activeSurfaceId, explorerId);
});

test("deserialize preserves explicit right panes", () => {
  const state = defaultStateWithRight();
  const [explorerId, contextId] = surfaceIdsInTree(state.regions.right.tree);
  const explicitSplit: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        activeSurfaceId: explorerId,
        tree: {
          id: "explicit-right-split",
          type: "split",
          direction: "column",
          children: [
            { id: "explicit-explorer-leaf", type: "leaf", surfaceId: explorerId },
            { id: "explicit-context-leaf", type: "leaf", surfaceId: contextId },
          ],
          sizes: [0.5, 0.5],
        },
      },
    },
  };

  const restored = deserializeLayout(JSON.stringify(explicitSplit));
  assert.ok(restored);
  assert.equal(leaves(restored.regions.right.tree).length, 2);
  assert.deepEqual(regionKinds(restored, "right"), ["context", "explorer"]);
});

// --- Migration --------------------------------------------------------------

test("migrates legacy slots into tiled regions with main chat locked", () => {
  const legacy: LegacyLayoutInput = {
    activePaneId: "p-main",
    slots: {
      left: [{ id: "p-rail", slot: "left", kind: "projects" }],
      main: [{ id: "p-main", slot: "main", kind: "chat", sessionId: "sess-1", title: "Chat 1" }],
      right: [
        { id: "p-exp", slot: "right", kind: "explorer" },
        { id: "p-ctx", slot: "right", kind: "context" },
      ],
      bottom: [{ id: "p-shell", slot: "bottom", kind: "shell" }],
    },
  };
  const state = migrateLegacyLayout(legacy, createIdFactory());

  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(regionKinds(state, "main"), ["chat"]);
  assert.deepEqual(regionKinds(state, "right"), ["context", "explorer"]);
  assert.equal(leaves(state.regions.right.tree).length, 1, "right imports as tabs");
  assert.deepEqual(regionKinds(state, "bottom"), ["shell"]);

  // root main chat is locked and carries the session binding
  const mainLeaf = leaves(state.regions.main.tree)[0];
  const rootChat = state.surfaces[mainLeaf.surfaceId];
  assert.equal(rootChat.kind, "chat");
  assert.equal(rootChat.closePolicy, "locked");
  assert.equal(rootChat.sessionId, "sess-1");
  assert.ok(state.surfaces[state.activeSurfaceId], "active surface resolves");
  // left has no tile tree in the first pass
  assert.equal(state.regions.left.tree, null);
});

test("multiple main chats become secondary leaves; first stays locked root", () => {
  const legacy: LegacyLayoutInput = {
    slots: {
      main: [
        { id: "p1", slot: "main", kind: "chat", sessionId: "s1" },
        { id: "p2", slot: "main", kind: "chat", sessionId: "s2" },
      ],
    },
  };
  const state = migrateLegacyLayout(legacy, createIdFactory());
  const chatLeaves = leaves(state.regions.main.tree);
  assert.equal(chatLeaves.length, 2);
  const policies = chatLeaves.map((l) => state.surfaces[l.surfaceId].closePolicy).sort();
  assert.deepEqual(policies, ["close-leaf", "locked"]);
});

test("migration of empty legacy state still yields a valid main chat", () => {
  const state = migrateLegacyLayout({ slots: {} }, createIdFactory());
  assert.notEqual(state.regions.main.tree, null);
  assert.deepEqual(regionKinds(state, "main"), ["chat"]);
  assert.ok(state.surfaces[state.activeSurfaceId]);
});

test("legacy main with only a non-chat pane gets a chat injected", () => {
  const legacy: LegacyLayoutInput = {
    slots: { main: [{ id: "p1", slot: "main", kind: "settings" }] },
  };
  const state = migrateLegacyLayout(legacy, createIdFactory());
  assert.ok(regionKinds(state, "main").includes("chat"), "main invariant repaired");
});

test("migrated layout survives a serialize/deserialize round-trip", () => {
  const legacy: LegacyLayoutInput = {
    slots: {
      main: [{ id: "p1", slot: "main", kind: "chat", sessionId: "s1" }],
      right: [{ id: "p2", slot: "right", kind: "explorer" }],
    },
  };
  const state = migrateLegacyLayout(legacy, createIdFactory());
  const restored = deserializeLayout(serializeLayout(state));
  assert.deepEqual(restored, state);
});
