import { test } from "vitest";
import assert from "node:assert/strict";

import {
  chatPaneBindingSurfaceId,
  createDefaultLayout,
  createIdFactory,
  leaves,
  normalizeLayoutChatBindings,
  openSurface,
  registerChatPaneBindingResolver,
  registerPaneContribution,
  replaceRegionSurface,
  restoreRegion,
  splitSurface,
  surfaceIdsInTree,
  surfaceOpenInputFromInstance,
  type ChatPaneBinding,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  deserializeLayout,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "../persistence";
import { SURFACE_REHYDRATION_SCHEMA } from "../surfaceRehydrationSchema";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

function defaultState(): WorkbenchLayoutState {
  return createDefaultLayout(createIdFactory());
}

function defaultStateWithRight(): WorkbenchLayoutState {
  const ids = createIdFactory();
  const restored = restoreRegion(createDefaultLayout(ids), "right", ids);
  // Context left the default stack; these fixtures model layouts where the
  // user had files+context, so join it back explicitly.
  return openSurface(
    restored,
    { kind: "context", title: "Context", placement: "tab", regionAffinity: "right" },
    ids,
  ).state;
}

function regionKinds(state: WorkbenchLayoutState, region: "main" | "right" | "bottom"): string[] {
  return surfaceIdsInTree(state.regions[region].tree)
    .map((surfaceId) => state.surfaces[surfaceId]?.kind ?? "?")
    .sort();
}

// --- Persistence ------------------------------------------------------------

test("storage key is the dedicated v1 tiling key", () => {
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

test("deserialize preserves a takeover Settings surface in main", () => {
  const ids = createIdFactory();
  const settings = replaceRegionSurface(
    createDefaultLayout(ids),
    "main",
    {
      kind: "settings",
      navProvenance: markNavDriven("to"),
      surfaceId: "settings",
      title: "Settings",
      closePolicy: "close-leaf",
      regionAffinity: "main",
      regionClaim: "exclusive",
      exit: { kind: "deactivate-view", viewId: "settings" },
    },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(settings));

  assert.ok(restored);
  assert.equal(restored.surfaces.settings?.kind, "settings");
  assert.equal(restored.regions.main.activeSurfaceId, "settings");
});

test("persisted layout JSON carries no stream/content fields", () => {
  const json = serializeLayout(defaultState());
  for (const field of SURFACE_REHYDRATION_SCHEMA.structuralOnlyDenylist) {
    assert.ok(!json.includes(field), `${field} must not persist in layout JSON`);
  }
});

test("surface rehydration schema classifies every SurfaceInstance field", () => {
  assert.equal(SURFACE_REHYDRATION_SCHEMA.schemaVersion, 2);
  assert.deepEqual(
    Object.keys(SURFACE_REHYDRATION_SCHEMA.fields).sort(),
    [
      "associations",
      "chatBinding",
      "cardinality",
      "closePolicy",
      "companionOf",
      "detachable",
      "exit",
      "extensionId",
      "extensionSurfaceId",
      "headerInset",
      "id",
      "kind",
      "ownsHeader",
      "contextScopeBinding",
      "terminalBinding",
      "paneContextBinding",
      "params",
      "presentation",
      "regionAffinity",
      "regionClaim",
      "sessionId",
      "title",
    ].sort(),
  );
  assert.equal(SURFACE_REHYDRATION_SCHEMA.fields.id.source, "persisted");
  assert.equal(SURFACE_REHYDRATION_SCHEMA.fields.id.required, true);
  assert.equal(
    SURFACE_REHYDRATION_SCHEMA.fields.detachable.source,
    "derived-from-surface-kind",
  );
  assert.equal(
    SURFACE_REHYDRATION_SCHEMA.fields.detachable.fillWhen,
    "missing-only",
  );
  assert.equal(
    SURFACE_REHYDRATION_SCHEMA.fields.cardinality.source,
    "derived-from-registered-contribution",
  );
  assert.deepEqual(SURFACE_REHYDRATION_SCHEMA.legacyNormalizers, [
    "right-default-split-tabs",
    "bottom-shell-only-dock-close",
  ]);
});

test("deserialize backfills cardinality from registered contribution truth", () => {
  registerPaneContribution({
    id: "c31-persisted-page",
    kind: "native",
    title: "C31 persisted page",
    cardinality: 1,
    headerInset: "offset",
    Render: () => null,
  });
  const ids = createIdFactory();
  const opened = replaceRegionSurface(
    createDefaultLayout(ids),
    "main",
    {
      kind: "page",
      navProvenance: markNavDriven("to"),
      params: { contributionId: "c31-persisted-page" },
      regionAffinity: "main",
      title: "C31 persisted page",
    },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const page = Object.values(parsed.surfaces as Record<string, any>).find(
    (surface) => surface.kind === "page",
  );
  assert.ok(page);
  delete page.cardinality;

  const restored = deserializeLayout(JSON.stringify(parsed));

  assert.ok(restored);
  assert.equal(
    Object.values(restored.surfaces).find((surface) => surface.kind === "page")
      ?.cardinality,
    1,
  );
});

test("deserialize preserves chat pane binding on structural surfaces", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    {
      kind: "extension",
      extensionId: "lens.example",
      extensionSurfaceId: "conversation",
      surfaceId: "extension:lens.example:conversation:right:chat-abc",
      title: "Side chat",
      regionAffinity: "right",
      chatBinding: {
        resolverId: "lens.example.conversation",
        target: { mode: "thread", target: "ops" },
      },
    },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(opened));

  assert.ok(restored);
  assert.deepEqual(
    restored.surfaces["extension:lens.example:conversation:right:chat-abc"]
      ?.chatBinding,
    {
      resolverId: "lens.example.conversation",
      target: { mode: "thread", target: "ops" },
    },
  );
});

test("deserialize normalizes the old default right split into tabs", () => {
  const state = defaultStateWithRight();
  const [filesId, contextId] = surfaceIdsInTree(state.regions.right.tree);
  const oldDefaultSplit: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        activeSurfaceId: filesId,
        tree: {
          id: "old-default-right-split",
          type: "split",
          direction: "column",
          children: [
            { id: "old-files-leaf", type: "leaf", surfaceId: filesId },
            { id: "old-context-leaf", type: "leaf", surfaceId: contextId },
          ],
          sizes: [0.6, 0.4],
        },
      },
    },
  };

  const restored = deserializeLayout(JSON.stringify(oldDefaultSplit));
  assert.ok(restored);
  // The right rail boots CLOSED (Owner 2026-07-05); the normalized tab stack
  // survives as previousTree for a hand-reopen.
  assert.equal(restored.regions.right.mode, "closed");
  assert.equal(restored.regions.right.tree, null);
  const stashed = restored.regions.right.previousTree;
  assert.ok(stashed);
  assert.equal(leaves(stashed).length, 1);
  assert.deepEqual(
    surfaceIdsInTree(stashed)
      .map((surfaceId) => restored.surfaces[surfaceId]?.kind ?? "?")
      .sort(),
    ["context", "files"],
  );
});

test("deserialize closes legacy shell-only bottom dock", () => {
  const ids = createIdFactory();
  const state = restoreRegion(createDefaultLayout(ids), "bottom", ids);
  const bottomSurfaceId = surfaceIdsInTree(state.regions.bottom.tree)[0];
  const activeBottom: WorkbenchLayoutState = {
    ...state,
    activeRegionId: "bottom",
    activeSurfaceId: bottomSurfaceId,
  };

  const restored = deserializeLayout(serializeLayout(activeBottom));

  assert.ok(restored);
  assert.equal(restored.regions.bottom.mode, "closed");
  assert.equal(restored.regions.bottom.tree, null);
  assert.ok(restored.regions.bottom.previousTree);
  assert.equal(restored.activeRegionId, "main");
  assert.equal(restored.surfaces[bottomSurfaceId]?.kind, "shell");
});

test("deserialize preserves bottom dock when it contains logs", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    createDefaultLayout(ids),
    { kind: "logs", title: "Logs", regionAffinity: "bottom" },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(opened));

  assert.ok(restored);
  assert.equal(restored.regions.bottom.mode, "open");
  // A surface-driven region open carries ONLY the arriving surface — the
  // default stack (shell) is seeded solely when a user opens an empty rail
  // by hand (Owner 2026-07-05: no more Files/shell tagging along).
  assert.deepEqual(regionKinds(restored, "bottom"), ["logs"]);
});

test("deserialize backfills detachable on pre-contract snapshots, preserving explicit values", () => {
  // Snapshots serialized before the window-placement contract carry no
  // `detachable` field. Rehydration must backfill it from the surface kind
  // (mirroring materializeSurface), or restored surfaces never show Detach —
  // the exact gap a live cold-launch surfaced: a restored files had
  // detachable === undefined, so onDetach was never wired and the affordance
  // vanished. Explicit values must be preserved (backfill only fills undefined).
  const state = defaultStateWithRight();
  const rightIds = surfaceIdsInTree(state.regions.right.tree);
  const filesId = rightIds.find((id) => state.surfaces[id]?.kind === "files")!;
  const contextId = rightIds.find((id) => state.surfaces[id]?.kind === "context")!;
  const aged: WorkbenchLayoutState = {
    ...state,
    surfaces: Object.fromEntries(
      Object.entries(state.surfaces).map(([id, s]) => {
        const rest = { ...s };
        delete rest.detachable; // simulate a pre-contract snapshot
        // Pin context to an explicit FALSE so we prove backfill preserves
        // explicit values rather than overwriting them with the kind default
        // (which for an eligible kind like context is true).
        return [id, id === contextId ? { ...rest, detachable: false } : rest];
      }),
    ),
  };
  // The aged snapshot really lacks detachable except the pinned context:false.
  assert.equal((serializeLayout(aged).match(/"detachable"/g) ?? []).length, 1);

  const restored = deserializeLayout(serializeLayout(aged));
  assert.ok(restored);
  // chat (eligible kind, was undefined) -> backfilled true
  const mainChat = Object.values(restored.surfaces).find((s) => s.kind === "chat");
  assert.equal(mainChat?.detachable, true);
  // files (eligible kind, was undefined) -> backfilled true
  assert.equal(restored.surfaces[filesId]?.detachable, true);
  // context (explicit false) -> preserved, not overwritten by the kind default
  assert.equal(restored.surfaces[contextId]?.detachable, false);
});

test("deserialize preserves explicit right panes", () => {
  const state = defaultStateWithRight();
  const [filesId, contextId] = surfaceIdsInTree(state.regions.right.tree);
  const explicitSplit: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        activeSurfaceId: filesId,
        tree: {
          id: "explicit-right-split",
          type: "split",
          direction: "column",
          children: [
            { id: "explicit-files-leaf", type: "leaf", surfaceId: filesId },
            { id: "explicit-context-leaf", type: "leaf", surfaceId: contextId },
          ],
          sizes: [0.5, 0.5],
        },
      },
    },
  };

  const restored = deserializeLayout(JSON.stringify(explicitSplit));
  assert.ok(restored);
  // Boot-closed right rail: the explicit split is preserved — as previousTree.
  assert.equal(restored.regions.right.mode, "closed");
  const stashed = restored.regions.right.previousTree;
  assert.ok(stashed);
  assert.equal(leaves(stashed).length, 2);
  assert.deepEqual(
    surfaceIdsInTree(stashed)
      .map((surfaceId) => restored.surfaces[surfaceId]?.kind ?? "?")
      .sort(),
    ["context", "files"],
  );
});

// --- C16 pane context persistence carrier door (T6) ------------------------

test("preserves a valid paneContextBinding across serialize -> deserialize", () => {
  const ids = createIdFactory();
  const ctx = { subject: { kind: "lens.thread", id: "t1" } };
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "context", regionAffinity: "right", paneContextBinding: ctx },
    ids,
  ).state;
  const restored = deserializeLayout(serializeLayout(opened));
  const surface = Object.values(restored!.surfaces).find((s) => s.paneContextBinding);
  assert.deepEqual(surface?.paneContextBinding, ctx);
});

test("deserializeLayout returns null on a structurally-invalid persisted paneContextBinding", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "context", regionAffinity: "right" },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const sid = Object.keys(parsed.surfaces).find((k) => parsed.surfaces[k].kind === "context")!;
  parsed.surfaces[sid].paneContextBinding = { subject: { kind: "", id: "" } };
  assert.equal(deserializeLayout(JSON.stringify(parsed)), null);
});

test("deserializeLayout returns null when persisted paneContextBinding conflicts with chatBinding", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    {
      kind: "chat",
      title: "Thread A",
      regionAffinity: "right",
      chatBinding: {
        resolverId: "lens.test.thread",
        target: { threadId: "thread-A" },
        bindingRef: {
          subject: { kind: "lens.thread", id: "thread-A" },
        },
      },
      paneContextBinding: {
        subject: { kind: "lens.thread", id: "thread-A" },
      },
    },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const sid = Object.keys(parsed.surfaces).find(
    (id) => parsed.surfaces[id].chatBinding?.bindingRef,
  )!;
  parsed.surfaces[sid].paneContextBinding = {
    subject: { kind: "lens.thread", id: "thread-B" },
  };

  assert.equal(deserializeLayout(JSON.stringify(parsed)), null);
});

test("deserializeLayout returns null when persisted paneContextBinding conflicts with associations", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    {
      kind: "context",
      title: "Project A",
      regionAffinity: "right",
      associations: [{ type: "project", projectId: "project-A", role: "home" }],
      paneContextBinding: {
        subject: { kind: "lens.project", id: "project-A" },
      },
    },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const sid = Object.keys(parsed.surfaces).find(
    (id) =>
      parsed.surfaces[id].associations?.some(
        (association: { type?: unknown }) => association.type === "project",
      ),
  )!;
  parsed.surfaces[sid].paneContextBinding = {
    subject: { kind: "lens.project", id: "project-B" },
  };

  assert.equal(deserializeLayout(JSON.stringify(parsed)), null);
});

test("deserializeLayout restores persisted paneContextBinding when refs match chatBinding and associations", () => {
  const ids = createIdFactory();
  const ctx = {
    subject: { kind: "lens.thread", id: "thread-A" },
    refs: [{ kind: "lens.project", id: "project-A" }],
  };
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    {
      kind: "chat",
      title: "Thread A",
      regionAffinity: "right",
      associations: [{ type: "project", projectId: "project-A", role: "home" }],
      chatBinding: {
        resolverId: "lens.test.thread",
        target: { threadId: "thread-A" },
        bindingRef: {
          subject: { kind: "lens.thread", id: "thread-A" },
        },
      },
      paneContextBinding: ctx,
    },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(opened));
  const surface = Object.values(restored!.surfaces).find((s) => s.paneContextBinding);
  assert.deepEqual(surface?.paneContextBinding, ctx);
});

test("two persisted instances identical except paneContextBinding rehydrate as two (A2(b))", () => {
  const ids = createIdFactory();
  const ctxA = { subject: { kind: "lens.thread", id: "A" } };
  const ctxB = { subject: { kind: "lens.thread", id: "B" } };
  let state = restoreRegion(createDefaultLayout(ids), "right", ids);
  const first = openSurface(state, { kind: "context", regionAffinity: "right", paneContextBinding: ctxA }, ids);
  state = first.state;
  const aId = first.surfaceId;
  const bId = ids("surface");
  state = {
    ...state,
    surfaces: {
      ...state.surfaces,
      [aId]: { ...state.surfaces[aId], paneContextBinding: ctxA },
      [bId]: { ...state.surfaces[aId], id: bId, paneContextBinding: ctxB },
    },
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        mode: "open" as const,
        tree: {
          id: ids("split"),
          type: "split" as const,
          direction: "row" as const,
          sizes: [0.5, 0.5] as [number, number],
          children: [
            { id: ids("leaf"), type: "leaf" as const, surfaceId: aId },
            { id: ids("leaf"), type: "leaf" as const, surfaceId: bId },
          ],
        },
        activeSurfaceId: aId,
      },
    },
  };
  const restored = deserializeLayout(serializeLayout(state))!;
  const contexts = Object.values(restored.surfaces)
    .map((s) => s.paneContextBinding?.subject.id)
    .filter((id): id is string => id === "A" || id === "B");
  assert.deepEqual(contexts.sort(), ["A", "B"]);
});

// --- C17 context scope persistence carrier door ----------------------------

test("preserves a valid contextScopeBinding across serialize -> deserialize", () => {
  const ids = createIdFactory();
  const ctx = {
    mode: "fixed",
    target: { kind: "egregore.session", id: "session-a" },
  } as const;
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "context", regionAffinity: "right", contextScopeBinding: ctx },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(opened));

  const surface = Object.values(restored!.surfaces).find((s) => s.contextScopeBinding);
  assert.deepEqual(surface?.contextScopeBinding, ctx);
});

test("deserializeLayout returns null on a structurally invalid contextScopeBinding", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "context", regionAffinity: "right" },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const sid = Object.keys(parsed.surfaces).find(
    (id) => parsed.surfaces[id].kind === "context",
  )!;
  parsed.surfaces[sid].contextScopeBinding = {
    mode: "fixed",
    target: { kind: "", id: "" },
  };

  assert.equal(deserializeLayout(JSON.stringify(parsed)), null);
});

test("preserves a valid terminalBinding across serialize -> deserialize", () => {
  const ids = createIdFactory();
  const terminalBinding = {
    endpoint: {
      providerId: "lens.plugins.nexus.terminal",
      endpointId: "agent:harbor",
      title: "harbor",
      writable: true,
    },
  } as const;
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "terminal", regionAffinity: "right", terminalBinding },
    ids,
  ).state;

  const restored = deserializeLayout(serializeLayout(opened));

  const surface = Object.values(restored!.surfaces).find((s) => s.terminalBinding);
  assert.deepEqual(surface?.terminalBinding, terminalBinding);
});

test("deserializeLayout returns null on a structurally invalid terminalBinding", () => {
  const ids = createIdFactory();
  const opened = openSurface(
    restoreRegion(createDefaultLayout(ids), "right", ids),
    { kind: "terminal", regionAffinity: "right" },
    ids,
  ).state;
  const parsed = JSON.parse(serializeLayout(opened));
  const sid = Object.keys(parsed.surfaces).find(
    (id) => parsed.surfaces[id].kind === "terminal",
  )!;
  // providerId is not namespace-shaped -> invalid endpoint ref (survives JSON round-trip).
  parsed.surfaces[sid].terminalBinding = {
    endpoint: { providerId: "nexus", endpointId: "x" },
  };

  assert.equal(deserializeLayout(JSON.stringify(parsed)), null);
});

test("deserializeLayout and normalizeLayoutChatBindings preserve deliberate same-binding splits", () => {
  const ids = createIdFactory();
  const resolverId = "lens.testsplit.conversation";
  const dispose = registerChatPaneBindingResolver({
    id: resolverId,
    normalizeTarget(target) {
      if (
        target.mode === "session" &&
        typeof target.agentId === "string" &&
        typeof target.sessionId === "string" &&
        typeof target.gatewayUrl === "string"
      ) {
        return {
          mode: "session",
          gatewayUrl: target.gatewayUrl,
          agentId: target.agentId,
          sessionId: target.sessionId,
        };
      }
      return target;
    },
    resolve: () => null,
  });
  try {
    const canonicalBinding: ChatPaneBinding = {
      resolverId,
      target: {
        mode: "session",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_alpha",
        sessionId: "s_1",
      },
    };
    const opened = openSurface(
      createDefaultLayout(ids),
      {
        kind: "extension",
        title: "alpha",
        regionAffinity: "main",
        placement: "tab",
        extensionId: "lens.testsplit",
        extensionSurfaceId: "side-chat",
        chatBinding: canonicalBinding,
        navProvenance: markNavDriven("to"),
      },
      ids,
    );
    const split = splitSurface(
      opened.state,
      opened.surfaceId,
      "column",
      surfaceOpenInputFromInstance(opened.state.surfaces[opened.surfaceId]!),
      ids,
    );
    assert.notEqual(split.surfaceId, opened.surfaceId);
    const beforeIds = surfaceIdsInTree(split.state.regions.main.tree);
    assert.ok(beforeIds.includes(opened.surfaceId));
    assert.ok(beforeIds.includes(split.surfaceId));

    const restored = deserializeLayout(serializeLayout(split.state));
    assert.ok(restored);
    assert.deepEqual(
      surfaceIdsInTree(restored.regions.main.tree),
      beforeIds,
    );
    assert.deepEqual(
      surfaceIdsInTree(normalizeLayoutChatBindings(restored).regions.main.tree),
      beforeIds,
    );
    assert.equal(restored.regions.main.tree?.type, "split");

    // Even when a pre-upgrade legacy-alias pane was deliberately split via
    // Split down, normalization updates both bindings to canonical while
    // preserving both split panes.
    const legacyBinding: ChatPaneBinding = {
      resolverId,
      target: {
        mode: "session",
        target: "alpha",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_alpha",
        sessionId: "s_1",
      },
    };
    const baseSurfaceId = "extension:lens.testsplit:side-chat:right";
    const legacyId = chatPaneBindingSurfaceId(baseSurfaceId, legacyBinding);
    const withLegacy = {
      ...split.state,
      regions: {
        ...split.state.regions,
        main: {
          ...split.state.regions.main,
          tree: {
            id: "legacy-split",
            type: "split" as const,
            direction: "column" as const,
            sizes: [0.5, 0.5] as [number, number],
            children: [
              { id: "leaf-a", type: "leaf" as const, surfaceId: legacyId },
              { id: "leaf-b", type: "leaf" as const, surfaceId: split.surfaceId },
            ] as [
              { id: string; type: "leaf"; surfaceId: string },
              { id: string; type: "leaf"; surfaceId: string },
            ],
          },
          activeSurfaceId: split.surfaceId,
        },
      },
      surfaces: {
        ...split.state.surfaces,
        [legacyId]: {
          ...split.state.surfaces[opened.surfaceId]!,
          id: legacyId,
          chatBinding: legacyBinding,
        },
        [split.surfaceId]: {
          ...split.state.surfaces[split.surfaceId]!,
          chatBinding: legacyBinding,
        },
      },
    };
    const restoredLegacySplit = deserializeLayout(serializeLayout(withLegacy));
    assert.ok(restoredLegacySplit);
    assert.deepEqual(
      surfaceIdsInTree(restoredLegacySplit.regions.main.tree),
      [legacyId, split.surfaceId],
    );
    assert.deepEqual(
      restoredLegacySplit.surfaces[legacyId]?.chatBinding?.target,
      canonicalBinding.target,
    );
    assert.deepEqual(
      restoredLegacySplit.surfaces[split.surfaceId]?.chatBinding?.target,
      canonicalBinding.target,
    );
  } finally {
    dispose();
  }
});
