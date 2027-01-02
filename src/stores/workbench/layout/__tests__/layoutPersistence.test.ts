import { test } from "vitest";
import assert from "node:assert/strict";

import {
  activateSurfaceInTree,
  chatPaneBindingSurfaceId,
  closeRegion,
  createDefaultLayout,
  createIdFactory,
  floatSurface,
  leaves,
  maximizeSurface,
  normalizeLayoutChatBindings,
  openFloatingSurface,
  openLeftRailPanes,
  openSurface,
  registerChatPaneBindingResolver,
  registerPaneContribution,
  replaceRegionSurface,
  restoreMaximizedSurface,
  restoreRegion,
  setLeftRailChrome,
  splitSurface,
  surfaceIdsInTree,
  surfaceOpenInputFromInstance,
  type ChatPaneBinding,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  deserializeLayout,
  LEGACY_RAIL_SHELL_STORAGE_KEY,
  migrateLegacyLeftRailOnBoot,
  serializeLayout,
  TILING_LAYOUT_STORAGE_KEY,
} from "../persistence";
import { SURFACE_REHYDRATION_SCHEMA } from "../surfaceRehydrationSchema";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { localShellOpenInput } from "@/ui/terminal/localShell";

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

/**
 * a restored main pane keeps only its shown tab and deliberate
 * (`tabbedIn`) tabs (migration tested in layoutRollback.test.ts). These
 * fixtures are about binding normalization across several main tabs, so they
 * mark main's tabs deliberate to keep them through the restore.
 */
function withDeliberateMainTabs(state: WorkbenchLayoutState): WorkbenchLayoutState {
  const surfaces = { ...state.surfaces };
  for (const id of surfaceIdsInTree(state.regions.main.tree)) {
    if (surfaces[id]) surfaces[id] = { ...surfaces[id]!, tabbedIn: true };
  }
  return { ...state, surfaces };
}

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
      "homeRegion",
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
      "remappedFromSurfaceId",
      "sessionId",
      // a deliberate tab-in persists (kept by the main-pane restore).
      "tabbedIn",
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
  // The right rail restores as it was left, open, with the
  // old default split normalized into one tab stack.
  assert.equal(restored.regions.right.mode, "open");
  const stashed = restored.regions.right.tree;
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
  // by hand (no more Files/shell tagging along).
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
  // The right rail restores open with the explicit split preserved.
  assert.equal(restored.regions.right.mode, "open");
  const stashed = restored.regions.right.tree;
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
      endpointId: "agent:helper",
      title: "helper",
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

test.each(["open", "parked", "maximized", "floating"] as const)(
  "cold restore removes the %s session Shell projection without dropping the neighboring Logs pane",
  (placement) => {
    const ids = createIdFactory();
    const logs = openSurface(createDefaultLayout(ids), {
      kind: "logs", title: "Logs", regionAffinity: "bottom",
    }, ids);
    const sessionKey = encodeURIComponent(JSON.stringify(["native", "persisted-session"]));
    const shell = openSurface(logs.state, localShellOpenInput({ operatorDrawer: true, sessionKey }), ids);
    let stale = shell.state;
    if (placement === "parked") stale = closeRegion(stale, "bottom");
    if (placement === "maximized") stale = maximizeSurface(stale, shell.surfaceId);
    if (placement === "floating") stale = floatSurface(stale, shell.surfaceId, ids);
    assert.ok(stale.surfaces[shell.surfaceId]);
    assert.ok(!serializeLayout(stale).includes("local-session-shell:"));

    // Bypass the new serializer to exercise legacy snapshots that retained the binding.
    const restored = deserializeLayout(JSON.stringify(stale))!;
    assert.ok(restored);
    assert.equal(restored.surfaces[shell.surfaceId], undefined);
    assert.equal(restored.surfaces[logs.surfaceId]?.kind, "logs");
    assert.ok(!restored.floating.some((overlay) => overlay.ref.surfaceId === shell.surfaceId));
    assert.notEqual(restored.activeSurfaceId, shell.surfaceId);
    assert.notEqual(restored.maximized?.surfaceId, shell.surfaceId);
    const bottom = restored.regions.bottom;
    assert.ok([...surfaceIdsInTree(bottom.tree), ...surfaceIdsInTree(bottom.previousTree ?? null)].includes(logs.surfaceId));
    assert.ok(!surfaceIdsInTree(bottom.previousTree ?? null).includes(shell.surfaceId));
  },
);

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
        agentId: "a_ace",
        sessionId: "s_1",
      },
    };
    const opened = openSurface(
      createDefaultLayout(ids),
      {
        kind: "extension",
        title: "ace",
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

    const restored = deserializeLayout(serializeLayout(withDeliberateMainTabs(split.state)));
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
        target: "ace",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_ace",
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

test("migrates legacy nexus-side-chat (with and without chatBinding) to nexus-conversation and deduplicates legacy native session chats", () => {
  const dispose = registerChatPaneBindingResolver({
    id: "lens.nexus.conversation",
    normalizeTarget(raw) {
      const target = raw as Record<string, unknown>;
      if (target.mode === "session" && target.gatewayUrl && target.agentId && target.sessionId) {
        return {
          mode: "session",
          gatewayUrl: String(target.gatewayUrl),
          agentId: String(target.agentId),
          sessionId: String(target.sessionId),
        };
      }
      return target as never;
    },
    resolve() {
      return null;
    },
  });
  try {
    const ids = createIdFactory();
    const base = defaultState();
    const legacySideIdNoBinding = "extension:lens.nexus:nexus-side-chat:right";
    const legacySideIdThread = chatPaneBindingSurfaceId(
      "extension:lens.nexus:nexus-side-chat:right",
      {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", gatewayUrl: "http://127.0.0.1:4100", target: "ops" },
      },
    );
    const legacyRailBinding: ChatPaneBinding = {
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        target: "ace",
        agentId: "a_ace",
        sessionId: "s_ace",
        gatewayUrl: "http://127.0.0.1:4100",
      },
    };
    const dupConversationId = chatPaneBindingSurfaceId(
      "extension:lens.nexus:nexus-conversation:main",
      legacyRailBinding,
    );

    const legacyNativeMainId = "chat";
    const legacyNativeRightId = chatPaneBindingSurfaceId("chat", {
      resolverId: "egregore.session",
      target: { sessionId: "s-42" },
    });
    const emptyDraftId = "legacy-native-draft";

    const poisoned: WorkbenchLayoutState = {
      ...base,
      regions: {
        ...base.regions,
        main: {
          ...base.regions.main,
          tree: {
            id: "main-leaf-t639",
            type: "leaf",
            surfaceId: dupConversationId,
            tabSurfaceIds: [dupConversationId, legacyNativeMainId, emptyDraftId],
          },
          activeSurfaceId: dupConversationId,
        },
        right: {
          ...base.regions.right,
          mode: "open",
          tree: {
            id: "right-leaf-t639",
            type: "leaf",
            surfaceId: legacySideIdNoBinding,
            tabSurfaceIds: [legacySideIdNoBinding, legacySideIdThread, legacyNativeRightId],
          },
          previousTree: null,
          activeSurfaceId: legacySideIdNoBinding,
        },
      },
      surfaces: {
        [legacySideIdNoBinding]: {
          id: legacySideIdNoBinding,
          kind: "extension",
          title: "ace",
          closePolicy: "close-region-if-last",
          regionAffinity: "right",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-side-chat",
          params: {
            mode: "session",
            target: "ace",
            agentId: "a_ace",
            sessionId: "s_ace",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
        [dupConversationId]: {
          id: dupConversationId,
          kind: "extension",
          title: "ace",
          closePolicy: "close-leaf",
          regionAffinity: "main",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-conversation",
          params: {
            mode: "session",
            target: "ace",
            agentId: "a_ace",
            sessionId: "s_ace",
            gatewayUrl: "http://127.0.0.1:4100",
          },
          chatBinding: legacyRailBinding,
        },
        [legacySideIdThread]: {
          id: legacySideIdThread,
          kind: "extension",
          title: "# ops",
          closePolicy: "close-region-if-last",
          regionAffinity: "right",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-side-chat",
          params: {
            mode: "thread",
            target: "ops",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
        [legacyNativeMainId]: {
          id: legacyNativeMainId,
          kind: "chat",
          title: "Session 42",
          sessionId: "s-42",
          closePolicy: "close-leaf",
          regionAffinity: "main",
        },
        [legacyNativeRightId]: {
          id: legacyNativeRightId,
          kind: "chat",
          title: "Session 42 (dup)",
          sessionId: "s-42",
          closePolicy: "close-region-if-last",
          regionAffinity: "right",
        },
        [emptyDraftId]: {
          id: emptyDraftId,
          kind: "chat",
          title: "New chat",
          closePolicy: "close-leaf",
          regionAffinity: "main",
        },
      },
    };

    const restored = deserializeLayout(serializeLayout(withDeliberateMainTabs(poisoned)));
    assert.ok(restored);

    // 1. nexus-side-chat migrated to nexus-conversation with synthesized canonical chatBinding,
    // and deduplicated with dupConversationId down to ONE Developer surface.
    const specialistSurfaces = Object.values(restored.surfaces).filter(
      (s) => s.extensionSurfaceId === "nexus-conversation" && s.params?.agentId === "a_ace",
    );
    assert.equal(specialistSurfaces.length, 1);
    assert.equal(specialistSurfaces[0]?.extensionSurfaceId, "nexus-conversation");
    assert.deepEqual(specialistSurfaces[0]?.chatBinding?.target, {
      mode: "session",
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_ace",
      sessionId: "s_ace",
    });

    // Newly opening the same Developer session reuses the migrated single surface.
    const reopenedSpecialist = openSurface(
      restored,
      {
        kind: "extension",
        title: "ace",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        regionAffinity: "main",
        navProvenance: markNavDriven("to"),
        params: {
          mode: "session",
          target: "ace",
          agentId: "a_ace",
          sessionId: "s_ace",
          gatewayUrl: "http://127.0.0.1:4100",
        },
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            gatewayUrl: "http://127.0.0.1:4100",
            agentId: "a_ace",
            sessionId: "s_ace",
          },
        },
      },
      ids,
    );
    assert.equal(reopenedSpecialist.surfaceId, specialistSurfaces[0]!.id);

    // 2. Thread side-chat without chatBinding also migrated cleanly to nexus-conversation + binding.
    assert.equal(restored.surfaces[legacySideIdThread]?.extensionSurfaceId, "nexus-conversation");
    assert.deepEqual(restored.surfaces[legacySideIdThread]?.chatBinding?.target, {
      mode: "thread",
      gatewayUrl: "http://127.0.0.1:4100",
      target: "ops",
    });

    // 3. Legacy native session chats normalized onto egregore.session and deduplicated to ONE surface,
    // while the unanchored empty draft stayed untouched without a chatBinding.
    const session42Surfaces = Object.values(restored.surfaces).filter(
      (s) => s.kind === "chat" && s.sessionId === "s-42",
    );
    assert.equal(session42Surfaces.length, 1);
    assert.deepEqual(session42Surfaces[0]?.chatBinding, {
      resolverId: "egregore.session",
      target: { sessionId: "s-42" },
    });
    assert.equal(restored.surfaces[emptyDraftId]?.kind, "chat");
    assert.equal(restored.surfaces[emptyDraftId]?.chatBinding, undefined);
  } finally {
    dispose();
  }
});

test("preserves intentional pre-upgrade splitSurface clones while migrating their bindings and surfaceIds", () => {
  const dispose = registerChatPaneBindingResolver({
    id: "lens.nexus.conversation",
    normalizeTarget(raw) {
      const target = raw as Record<string, unknown>;
      if (target.mode === "session" && target.gatewayUrl && target.agentId && target.sessionId) {
        return {
          mode: "session",
          gatewayUrl: String(target.gatewayUrl),
          agentId: String(target.agentId),
          sessionId: String(target.sessionId),
        };
      }
      return target as never;
    },
    resolve() {
      return null;
    },
  });
  try {
    const base = defaultState();
    const nativeSplitA = "surface-split-native-1";
    const nativeSplitB = "surface-split-native-2";
    const nexusSplitA = "surface-split-nexus-1";
    const nexusSplitB = "surface-split-nexus-2";

    const withPreUpgradeSplits: WorkbenchLayoutState = {
      ...base,
      regions: {
        ...base.regions,
        main: {
          ...base.regions.main,
          tree: {
            id: "main-split-t639",
            type: "split",
            direction: "row",
            sizes: [50, 50],
            children: [
              { id: "leaf-n1", type: "leaf", surfaceId: nativeSplitA },
              {
                id: "leaf-n2",
                type: "leaf",
                surfaceId: nativeSplitB,
                tabSurfaceIds: [nativeSplitB, nexusSplitA, nexusSplitB],
              },
            ],
          },
          activeSurfaceId: nativeSplitA,
        },
      },
      surfaces: {
        [nativeSplitA]: {
          id: nativeSplitA,
          kind: "chat",
          title: "Session 42",
          sessionId: "s-42",
          closePolicy: "close-leaf",
          regionAffinity: "main",
        },
        [nativeSplitB]: {
          id: nativeSplitB,
          kind: "chat",
          title: "Session 42 (split)",
          sessionId: "s-42",
          closePolicy: "close-leaf",
          regionAffinity: "main",
        },
        [nexusSplitA]: {
          id: nexusSplitA,
          kind: "extension",
          title: "ace",
          closePolicy: "close-leaf",
          regionAffinity: "main",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-side-chat",
          params: {
            mode: "session",
            target: "ace",
            agentId: "a_ace",
            sessionId: "s_ace",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
        [nexusSplitB]: {
          id: nexusSplitB,
          kind: "extension",
          title: "ace (split)",
          closePolicy: "close-leaf",
          regionAffinity: "main",
          extensionId: "lens.nexus",
          extensionSurfaceId: "nexus-side-chat",
          params: {
            mode: "session",
            target: "ace",
            agentId: "a_ace",
            sessionId: "s_ace",
            gatewayUrl: "http://127.0.0.1:4100",
          },
        },
      },
    };

    const restored = deserializeLayout(serializeLayout(withPreUpgradeSplits));
    assert.ok(restored);
    const mainIds = surfaceIdsInTree(restored.regions.main.tree);
    assert.ok(mainIds.includes(nativeSplitA));
    assert.ok(mainIds.includes(nativeSplitB));
    assert.ok(mainIds.includes(nexusSplitA));
    assert.ok(mainIds.includes(nexusSplitB));

    for (const id of [nativeSplitA, nativeSplitB]) {
      assert.deepEqual(restored.surfaces[id]?.chatBinding, {
        resolverId: "egregore.session",
        target: { sessionId: "s-42" },
      });
    }
    for (const id of [nexusSplitA, nexusSplitB]) {
      assert.equal(restored.surfaces[id]?.extensionSurfaceId, "nexus-conversation");
      assert.deepEqual(restored.surfaces[id]?.chatBinding?.target, {
        mode: "session",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_ace",
        sessionId: "s_ace",
      });
    }
  } finally {
    dispose();
  }
});

test("serializes and deserializes floating overlay returnTo (anchor, null, and legacy undefined)", () => {
  const ids = createIdFactory();
  const base = restoreRegion(createDefaultLayout(ids), "right", ids);
  const filesId = surfaceIdsInTree(base.regions.right.tree)[0]!;
  const popped = floatSurface(base, filesId, ids);
  const direct = openFloatingSurface(
    popped,
    { kind: "logs", title: "Logs", regionAffinity: "bottom", closePolicy: "close-leaf" },
    ids,
  ).state;

  // Legacy overlay without returnTo property
  const withLegacy: WorkbenchLayoutState = {
    ...direct,
    floating: [
      ...direct.floating,
      {
        id: "legacy-overlay",
        ref: { type: "surface", surfaceId: direct.floating[1]!.ref.surfaceId },
        bounds: { x: 40, y: 40, width: 400, height: 300 },
        state: "normal",
        zIndex: 105,
      },
    ],
  };

  const restored = deserializeLayout(serializeLayout(withLegacy));
  assert.ok(restored);
  assert.equal(restored.floating[0]!.returnTo?.region, "right");
  assert.equal(restored.floating[1]!.returnTo, null);
  assert.equal("returnTo" in restored.floating[2]!, false);
});

test("deserializeLayout self-heals a legacy singleton nexus-conversation corrupted with a cross-mode synthesized chatBinding, without touching tampered exact-bound tabs", () => {
  const base = defaultState();
  const legacyId = "extension:lens.nexus:nexus-conversation:main";
  const exactBoundId = chatPaneBindingSurfaceId(
    "extension:lens.nexus:nexus-conversation:right",
    {
      resolverId: "lens.nexus.conversation",
      target: {
        mode: "session",
        gatewayUrl: "http://127.0.0.1:4100",
        agentId: "a_exact",
        sessionId: "s_exact",
      },
    },
  );

  const corrupted: WorkbenchLayoutState = {
    ...base,
    regions: {
      ...base.regions,
      main: {
        ...base.regions.main,
        tree: {
          id: "main-leaf-heal",
          type: "leaf",
          surfaceId: legacyId,
          tabSurfaceIds: [legacyId, exactBoundId],
        },
        activeSurfaceId: legacyId,
      },
    },
    activeRegionId: "main",
    activeSurfaceId: legacyId,
    surfaces: {
      [legacyId]: {
        id: legacyId,
        kind: "extension",
        title: "# Nexus",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        headerInset: "under",
        presentation: "chat",
        params: { mode: "thread", target: "Nexus" },
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            gatewayUrl: "http://127.0.0.1:4100",
            agentId: "a_stale",
            sessionId: "s_stale",
          },
        },
        paneContextBinding: {
          purpose: "lens.auxiliary",
          subject: {
            kind: "lens.plugins.nexus.agent",
            id: "a_stale",
            label: "a_stale",
          },
        },
      },
      [exactBoundId]: {
        id: exactBoundId,
        kind: "extension",
        title: "tampered",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus-conversation",
        headerInset: "under",
        presentation: "chat",
        params: { mode: "thread", target: "Nexus" },
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            gatewayUrl: "http://127.0.0.1:4100",
            agentId: "a_exact",
            sessionId: "s_exact",
          },
          bindingRef: {
            subject: { kind: "lens.plugins.nexus.agent", id: "a_exact", label: "exact" },
            title: "exact",
          },
        },
      },
    },
  };

  const restored = deserializeLayout(serializeLayout(withDeliberateMainTabs(corrupted)));
  assert.ok(restored);

  // Legacy singleton healed to match its thread params, stale agent context stripped.
  const healed = restored.surfaces[legacyId];
  assert.ok(healed);
  assert.deepEqual(healed.params, { mode: "thread", target: "Nexus" });
  assert.deepEqual(healed.chatBinding, {
    resolverId: "lens.nexus.conversation",
    target: { mode: "thread", target: "Nexus" },
  });
  assert.equal(healed.paneContextBinding, undefined);

  // Tampered exact-bound tab is NOT rewritten so Conversation refuses to render it.
  const tampered = restored.surfaces[exactBoundId];
  assert.ok(tampered);
  assert.equal(tampered.chatBinding?.target.mode, "session");
  assert.equal(tampered.params?.mode, "thread");
});

test("reuses a restored name-only unbound channel-chip tab on re-click while keeping exact-bound and cross-channel fences intact", () => {
  const ids = createIdFactory();
  const opsChip = {
    kind: "extension" as const,
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-conversation",
    surfaceId: "extension:lens.nexus:nexus-conversation:main",
    regionAffinity: "main" as const,
    placement: "tab" as const,
    navProvenance: markNavDriven("to"),
    params: { mode: "thread", target: "Ops" },
    title: "#Ops",
  };
  const opened = openSurface(createDefaultLayout(ids), opsChip, ids);
  assert.equal(opened.state.surfaces[opened.surfaceId]?.chatBinding, undefined);

  const restored = deserializeLayout(serializeLayout(opened.state));
  assert.ok(restored);
  assert.deepEqual(restored.surfaces[opened.surfaceId]?.params, opsChip.params);

  // Clicking the exact same unbound #Ops chip after restart reuses the restored tab (no duplicate).
  const reopened = openSurface(restored, opsChip, ids);
  assert.deepEqual(
    surfaceIdsInTree(reopened.state.regions.main.tree),
    surfaceIdsInTree(restored.regions.main.tree),
  );
  assert.equal(reopened.surfaceId, opened.surfaceId);

  // Clicking a DIFFERENT unbound channel chip (#Nexus) still avoids overwriting #Ops.
  const otherChip = openSurface(
    reopened.state,
    { ...opsChip, params: { mode: "thread", target: "Nexus" }, title: "#Nexus" },
    ids,
  );
  assert.notEqual(otherChip.surfaceId, opened.surfaceId);
  assert.deepEqual(otherChip.state.surfaces[opened.surfaceId]?.params, opsChip.params);
  assert.deepEqual(otherChip.state.surfaces[otherChip.surfaceId]?.params, {
    mode: "thread",
    target: "Nexus",
  });

  // An exact gateway-bound #Ops tab is still NEVER matched or overwritten by an unbound #Ops chip.
  const boundOpened = openSurface(
    createDefaultLayout(ids),
    {
      ...opsChip,
      params: { mode: "thread", target: "Ops", gatewayUrl: "http://127.0.0.1:4100" },
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", target: "Ops", gatewayUrl: "http://127.0.0.1:4100" },
        bindingRef: {
          subject: { kind: "lens.plugins.nexus.thread", id: "ops", label: "#Ops" },
          title: "#Ops",
        },
      },
    },
    ids,
  );
  const boundRestored = deserializeLayout(serializeLayout(boundOpened.state));
  assert.ok(boundRestored);
  const unboundOnBound = openSurface(boundRestored, opsChip, ids);
  assert.notEqual(unboundOnBound.surfaceId, boundOpened.surfaceId);
  assert.equal(
    unboundOnBound.state.surfaces[boundOpened.surfaceId]?.chatBinding?.target.gatewayUrl,
    "http://127.0.0.1:4100",
  );
});

test("round-trips left-rail panes and chromeMode/railDomain inside surface-tiling-layout and migrates legacy railShell one-way", () => {
  const ids = createIdFactory();
  const opened = openLeftRailPanes(
    setLeftRailChrome(createDefaultLayout(ids), {
      chromeMode: "spine",
      railDomain: "ext:lens.nexus",
    }),
    [
      {
        id: "left-custom",
        kind: "extension",
        title: "Custom Rail",
        slot: "left",
        chrome: "rail",
        extensionId: "lens.test",
        extensionSurfaceId: "custom-rail",
        params: { tab: "all" },
      },
    ],
    [],
    ids,
  );
  const restored = deserializeLayout(serializeLayout(opened.state));
  assert.ok(restored);
  assert.equal(restored.regions.left.chromeMode, "spine");
  assert.equal(restored.regions.left.railDomain, "ext:lens.nexus");
  assert.equal(restored.regions.left.activeLeftPaneId, "left-custom");
  assert.equal(
    restored.regions.left.leftPanes?.some((pane) => pane.id === "left-custom"),
    true,
  );

  // Pre-Step-5 persisted layout (no chromeMode/railDomain/leftPanes) migrates
  // legacy rail-shell preference read-only and drops stranded left companions.
  const preMigrationLayout: WorkbenchLayoutState = {
    ...createDefaultLayout(ids),
    regions: {
      ...createDefaultLayout(ids).regions,
      left: {
        ...createDefaultLayout(ids).regions.left,
        leftPanes: [
          {
            id: "stranded-companion",
            kind: "extension",
            title: "Coding Files",
            slot: "left",
            chrome: "rail",
            active: true,
            closable: true,
            pinned: false,
            extensionId: "lens.coding",
            extensionSurfaceId: "coding-files-rail",
            params: {},
          },
        ],
        activeLeftPaneId: "stranded-companion",
        chromeMode: undefined,
        railDomain: undefined,
      },
    },
  };
  const legacyStorage = {
    getItem(key: string) {
      if (key === LEGACY_RAIL_SHELL_STORAGE_KEY) {
        return JSON.stringify({ mode: "spine", domain: "agents" });
      }
      return null;
    },
  };
  const migrated = migrateLegacyLeftRailOnBoot(
    preMigrationLayout,
    legacyStorage,
    (pane) =>
      pane.extensionId === "lens.coding" && pane.extensionSurfaceId === "coding-files-rail"
        ? { extensionId: "lens.coding", extensionSurfaceId: "coding-main" }
        : null,
  );
  assert.equal(migrated.regions.left.chromeMode, "spine");
  assert.equal(migrated.regions.left.railDomain, "agents");
  assert.equal(
    migrated.regions.left.leftPanes?.some((pane) => pane.id === "stranded-companion"),
    false,
  );
});

test("opening a right-rail chat tab updates leaf.surfaceId and survives reload + reopen without switching back to an earlier tab", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);

  const pa = openSurface(
    state,
    {
      kind: "extension",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-pa",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "PA",
      regionAffinity: "right",
      placement: "tab",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          target: "PA",
          agentId: "a_pa",
          sessionId: "s_pa",
          gatewayUrl: "http://127.0.0.1:4100",
        },
      },
      params: { agent: "PA" },
    },
    ids,
  );
  state = pa.state;

  const coordinator = openSurface(
    state,
    {
      kind: "extension",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-triage",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "triage",
      regionAffinity: "right",
      placement: "tab",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          target: "triage",
          agentId: "a_triage",
          sessionId: "s_triage",
          gatewayUrl: "http://127.0.0.1:4100",
        },
      },
      params: { agent: "triage" },
    },
    ids,
  );
  state = coordinator.state;
  assert.notEqual(pa.surfaceId, coordinator.surfaceId);

  // Opening a second tab into the right leaf must update leaf.surfaceId, not
  // leave the first tab's id stale inside the leaf.
  const rightLeaves = leaves(state.regions.right.tree);
  assert.equal(rightLeaves.length, 1);
  assert.equal(rightLeaves[0]?.surfaceId, coordinator.surfaceId);
  assert.deepEqual(rightLeaves[0]?.tabSurfaceIds, [pa.surfaceId, coordinator.surfaceId]);
  assert.equal(state.regions.right.activeSurfaceId, coordinator.surfaceId);

  // A full reload restores the rail open on manager (never PA); closing and
  // reopening it keeps manager too.
  const reloaded = deserializeLayout(serializeLayout(state));
  assert.ok(reloaded);
  assert.equal(reloaded.regions.right.mode, "open");
  assert.equal(reloaded.regions.right.activeSurfaceId, coordinator.surfaceId);
  assert.equal(leaves(reloaded.regions.right.tree)[0]?.surfaceId, coordinator.surfaceId);

  const reopened = restoreRegion(closeRegion(reloaded, "right"), "right", ids);
  assert.equal(reopened.regions.right.mode, "open");
  assert.equal(reopened.regions.right.activeSurfaceId, coordinator.surfaceId);
  assert.equal(leaves(reopened.regions.right.tree)[0]?.surfaceId, coordinator.surfaceId);
});

test("legacy persisted right rail with stale leaf.surfaceId restores region.activeSurfaceId on reload", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const pa = openSurface(
    state,
    {
      kind: "extension",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-pa-legacy",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "PA",
      regionAffinity: "right",
      placement: "tab",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          target: "PA",
          agentId: "a_pa",
          sessionId: "s_pa",
          gatewayUrl: "http://127.0.0.1:4100",
        },
      },
      params: { agent: "PA" },
    },
    ids,
  );
  state = pa.state;
  const coordinator = openSurface(
    state,
    {
      kind: "extension",
      surfaceId: "extension:lens.nexus:nexus-conversation:main:chat-triage-legacy",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "triage",
      regionAffinity: "right",
      placement: "tab",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: {
          mode: "session",
          target: "triage",
          agentId: "a_triage",
          sessionId: "s_triage",
          gatewayUrl: "http://127.0.0.1:4100",
        },
      },
      params: { agent: "triage" },
    },
    ids,
  );
  state = coordinator.state;
  assert.notEqual(pa.surfaceId, coordinator.surfaceId);

  // Simulate a pre-fix persisted snapshot where region.activeSurfaceId was
  // manager while leaf.surfaceId remained stuck on PA.
  const leaf = leaves(state.regions.right.tree)[0]!;
  const legacyState: WorkbenchLayoutState = {
    ...state,
    regions: {
      ...state.regions,
      right: {
        ...state.regions.right,
        tree: { ...leaf, surfaceId: pa.surfaceId },
        activeSurfaceId: coordinator.surfaceId,
      },
    },
  };

  const reloaded = deserializeLayout(serializeLayout(legacyState));
  assert.ok(reloaded);
  const reopened = restoreRegion(reloaded, "right", ids);
  assert.equal(reopened.regions.right.activeSurfaceId, coordinator.surfaceId);
  assert.equal(leaves(reopened.regions.right.tree)[0]?.surfaceId, coordinator.surfaceId);
});

test("closeRegion + restoreRegion preserves active surface in a split right rail", () => {
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  const first = openSurface(
    state,
    { kind: "files", title: "Files", regionAffinity: "right", placement: "tab" },
    ids,
  );
  state = first.state;
  const second = splitSurface(
    state,
    first.surfaceId,
    "row",
    {
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      title: "triage",
      regionAffinity: "right",
      params: { agent: "triage" },
    },
    ids,
  );
  state = second.state;
  assert.equal(state.regions.right.activeSurfaceId, second.surfaceId);

  const closed = closeRegion(state, "right");
  assert.equal(closed.regions.right.mode, "closed");
  assert.equal(closed.regions.right.previousActiveSurfaceId, second.surfaceId);

  const reopened = restoreRegion(closed, "right", ids);
  assert.equal(reopened.regions.right.mode, "open");
  assert.equal(reopened.regions.right.activeSurfaceId, second.surfaceId);
});

test("deserialize repairs a stored rail or dock size outside the drag range", () => {
  const state = defaultState();
  const sane = deserializeLayout(serializeLayout(state))!;
  for (const bad of [0, null, 0.001, 7, "wide", -1]) {
    const raw = JSON.parse(serializeLayout(state));
    raw.regions.right.size = bad;
    raw.regions.left.size = bad;
    raw.regions.bottom.size = bad;
    const restored = deserializeLayout(JSON.stringify(raw));
    assert.ok(restored, `layout with size ${String(bad)} still restores`);
    assert.equal(restored.regions.right.size, sane.regions.right.size, `right size ${String(bad)}`);
    assert.equal(restored.regions.left.size, sane.regions.left.size, `left size ${String(bad)}`);
    assert.equal(restored.regions.bottom.size, sane.regions.bottom.size, `bottom size ${String(bad)}`);
  }
  const raw = JSON.parse(serializeLayout(state));
  raw.regions.right.size = 0.42;
  assert.equal(deserializeLayout(JSON.stringify(raw))!.regions.right.size, 0.42, "a size in range is kept");
});

test("deserialize restores the right rail exactly as it was left: open, closed, tab and width", () => {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const files = openSurface(base, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab", cardinality: 1 }, ids);
  const logs = openSurface(files.state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  const open = resizeRegionForTest(focusRightTab(logs.state, files.surfaceId), 0.37);
  const restoredOpen = deserializeLayout(serializeLayout(open))!;
  assert.equal(restoredOpen.regions.right.mode, "open");
  assert.equal(restoredOpen.regions.right.activeSurfaceId, files.surfaceId);
  assert.equal(restoredOpen.regions.right.size, 0.37);
  assert.deepEqual(surfaceIdsInTree(restoredOpen.regions.right.tree).sort(), [files.surfaceId, logs.surfaceId].sort());

  const closed = closeRegion(open, "right");
  const restoredClosed = deserializeLayout(serializeLayout(closed))!;
  assert.equal(restoredClosed.regions.right.mode, "closed");
  assert.equal(restoredClosed.regions.right.tree, null);
  assert.equal(restoredClosed.regions.right.size, 0.37);
  const reopened = restoreRegion(restoredClosed, "right", ids);
  assert.equal(reopened.regions.right.activeSurfaceId, files.surfaceId);
});

test("deserialize prunes dangling optional-region surface IDs without discarding valid right tabs", () => {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const files = openSurface(base, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab", cardinality: 1 }, ids);
  const logs = openSurface(files.state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  const browser = openSurface(logs.state, { kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" }, ids);
  const logsShown = focusRightTab(browser.state, logs.surfaceId);
  const mainId = logsShown.regions.main.activeSurfaceId!;
  const expanded = maximizeSurface(logsShown, mainId);

  const raw = JSON.parse(serializeLayout(expanded));
  // Drop only the shown `logs` tab from the surfaces map and inject stale docked and stashed ids.
  delete raw.surfaces[logs.surfaceId];
  raw.maximized.wholeScreenRestore.dockedRightSurfaceIds = [logs.surfaceId, browser.surfaceId];
  raw.maximized.wholeScreenRestore.stashedRightSurfaceIds = ["surf_dangling_stashed", browser.surfaceId];

  const restored = deserializeLayout(JSON.stringify(raw));
  assert.ok(restored, "a dangling right-rail surface must not discard the entire layout");
  assert.equal(restored.regions.right.mode, "open");
  assert.deepEqual(surfaceIdsInTree(restored.regions.right.tree), [files.surfaceId, browser.surfaceId]);
  assert.equal(restored.regions.right.activeSurfaceId, files.surfaceId);
  assert.deepEqual(restored.maximized?.wholeScreenRestore?.dockedRightSurfaceIds, [browser.surfaceId]);
  assert.deepEqual(restored.maximized?.wholeScreenRestore?.stashedRightSurfaceIds, [browser.surfaceId]);
});

test("deserialize keeps an unavailable extension tab when its surface record exists", () => {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const ext = openSurface(
    base,
    {
      kind: "extension",
      title: "Missing Ext",
      extensionId: "lens.uninstalled",
      extensionSurfaceId: "panel",
      regionAffinity: "right",
      placement: "tab",
    },
    ids,
  );
  const restored = deserializeLayout(serializeLayout(ext.state))!;
  assert.deepEqual(surfaceIdsInTree(restored.regions.right.tree), [ext.surfaceId]);
  assert.equal(restored.surfaces[ext.surfaceId]?.extensionId, "lens.uninstalled");
});

test("exiting whole-screen restores right previousTree when rightMode was open and tree is null", () => {
  const ids = createIdFactory();
  const base = createDefaultLayout(ids);
  const files = openSurface(base, { kind: "files", title: "Files", regionAffinity: "right", placement: "tab", cardinality: 1 }, ids);
  const logs = openSurface(files.state, { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  const browser = openSurface(logs.state, { kind: "browser", title: "Browser", regionAffinity: "right", placement: "tab" }, ids);
  const focused = focusRightTab(browser.state, logs.surfaceId);
  const mainId = focused.regions.main.activeSurfaceId!;
  const expanded = maximizeSurface(focused, mainId);
  const collapsedDuringWholeScreen = closeRegion(expanded, "right");
  assert.equal(collapsedDuringWholeScreen.regions.right.tree, null);
  assert.deepEqual(
    surfaceIdsInTree(collapsedDuringWholeScreen.regions.right.previousTree ?? null),
    [files.surfaceId, logs.surfaceId, browser.surfaceId],
  );

  const restored = deserializeLayout(serializeLayout(collapsedDuringWholeScreen))!;
  const exited = restoreMaximizedSurface(restored);
  assert.equal(exited.regions.right.mode, "open");
  assert.deepEqual(
    surfaceIdsInTree(exited.regions.right.tree),
    [files.surfaceId, logs.surfaceId, browser.surfaceId],
  );
  assert.equal(exited.regions.right.activeSurfaceId, logs.surfaceId);
});

function focusRightTab(state: WorkbenchLayoutState, surfaceId: string): WorkbenchLayoutState {
  const right = state.regions.right;
  return {
    ...state,
    regions: { ...state.regions, right: { ...right, tree: activateSurfaceInTree(right.tree!, surfaceId), activeSurfaceId: surfaceId } },
  };
}

function resizeRegionForTest(state: WorkbenchLayoutState, size: number): WorkbenchLayoutState {
  return { ...state, regions: { ...state.regions, right: { ...state.regions.right, size } } };
}
