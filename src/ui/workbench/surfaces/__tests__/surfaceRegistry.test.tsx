import { test, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import {
  getSurfaceContribution,
  hasSurfaceContribution,
  listSurfaceContributions,
  registerDefaultSurfaces,
  registerSurface,
  resolveSurface,
  unregisterSurface,
} from "../index";
import { renderSurfaceViaPane, surfaceToPane } from "../surfacePaneBridge";

function surface(partial: Partial<SurfaceInstance> & Pick<SurfaceInstance, "kind">): SurfaceInstance {
  return {
    id: partial.id ?? "s-1",
    kind: partial.kind,
    title: partial.title ?? "Test",
    closePolicy: partial.closePolicy ?? "close-leaf",
    regionAffinity: partial.regionAffinity ?? "main",
    ...(partial.extensionId ? { extensionId: partial.extensionId } : {}),
    ...(partial.extensionSurfaceId
      ? { extensionSurfaceId: partial.extensionSurfaceId }
      : {}),
    ...(partial.sessionId ? { sessionId: partial.sessionId } : {}),
    ...(partial.params ? { params: partial.params } : {}),
    ...(partial.regionClaim ? { regionClaim: partial.regionClaim } : {}),
    ...(partial.companionOf ? { companionOf: partial.companionOf } : {}),
    ...(partial.associations ? { associations: partial.associations } : {}),
  };
}

beforeEach(() => {
  registerDefaultSurfaces();
});

test("default native surfaces register and resolve", () => {
  assert.ok(hasSurfaceContribution("chat"));
  assert.ok(hasSurfaceContribution("explorer"));
  assert.ok(hasSurfaceContribution("context"));
  assert.ok(hasSurfaceContribution("shell"));
  assert.ok(hasSurfaceContribution("logs"));
  assert.ok(listSurfaceContributions().length >= 6);

  const chat = getSurfaceContribution("chat");
  assert.equal(chat?.defaultRegion, "main");
  const explorer = getSurfaceContribution("explorer");
  assert.equal(explorer?.defaultRegion, "right");
});

test("native surface contributions expose correct default regions", () => {
  assert.equal(getSurfaceContribution("chat")?.defaultRegion, "main");
  assert.equal(getSurfaceContribution("explorer")?.defaultRegion, "right");
  assert.equal(getSurfaceContribution("context")?.defaultRegion, "right");
  assert.equal(getSurfaceContribution("shell")?.defaultRegion, "bottom");
  assert.equal(getSurfaceContribution("logs")?.defaultRegion, "bottom");
});

test("surface bridge preserves surface identity while resolving real pane contributions", () => {
  const chat = surfaceToPane(
    surface({ id: "surface-chat-1", kind: "chat", title: "Chat" }),
    true,
  );
  assert.equal(chat.id, "surface-chat-1");
  assert.equal(chat.surfaceId, "surface-chat-1");
  assert.equal(chat.componentId, "chat");

  const explorer = surfaceToPane(
    surface({
      id: "surface-explorer-1",
      kind: "explorer",
      title: "Explorer",
      regionAffinity: "right",
    }),
    false,
  );
  assert.equal(explorer.id, "surface-explorer-1");
  assert.equal(explorer.surfaceId, "surface-explorer-1");
  assert.equal(explorer.componentId, "explorer");

  const context = surfaceToPane(
    surface({
      id: "surface-context-1",
      kind: "context",
      title: "Context",
      regionAffinity: "right",
    }),
    false,
  );
  assert.equal(context.id, "surface-context-1");
  assert.equal(context.surfaceId, "surface-context-1");
  assert.equal(context.componentId, "context_explorer");

  const extension = surfaceToPane(
    surface({
      id: "layout-extension-1",
      kind: "extension",
      title: "Project Wiki",
      regionAffinity: "right",
      extensionId: "lens.projects",
      extensionSurfaceId: "project-wiki",
    }),
    false,
  );
  assert.equal(extension.id, "layout-extension-1");
  assert.equal(extension.surfaceId, "layout-extension-1");
  assert.equal(extension.extensionId, "lens.projects");
  assert.equal(extension.extensionSurfaceId, "project-wiki");
});

test("resolveSurface falls back gracefully for an unregistered kind", () => {
  unregisterSurface("extension");
  const markup = renderToStaticMarkup(
    <>{resolveSurface(surface({ kind: "extension", title: "Ext" }))}</>,
  );
  assert.ok(markup.includes("No surface registered"));
});

test("a custom (extension) contribution can be registered and resolves", () => {
  let seenContract: SurfaceContract | null = null;
  registerSurface({
    kind: "extension",
    title: (s) => s.title,
    defaultRegion: "main",
    closePolicy: () => "close-leaf",
    render: ({ contract, surface: s }) => {
      seenContract = contract;
      return <div data-ext={s.id}>ext:{s.title}:{contract.chrome.frame}</div>;
    },
  });
  const markup = renderToStaticMarkup(
    <>
      {resolveSurface(surface({ kind: "extension", id: "x9", title: "MyExt" }), {
        ["active"]: true,
        contractContext: { frame: "floating" },
      })}
    </>,
  );
  assert.ok(markup.includes("ext:MyExt:floating"));
  const capturedContract = seenContract as SurfaceContract | null;
  assert.ok(capturedContract);
  assert.equal(capturedContract.identity.surfaceId, "x9");
  assert.equal(capturedContract.active, true);
});

test("surface pane bridge passes contract to pane contributions", () => {
  registerPaneContribution({
    id: "phase3-contract-pane",
    kind: "native",
    title: "Phase 3",
    Render: ({ contract }) => (
      <div data-contract={contract?.identity.surfaceId}>
        {contract?.chrome.frame}
      </div>
    ),
  });
  const mounted = surface({
    kind: "page",
    id: "surface-phase3",
    title: "Phase 3",
    params: { contributionId: "phase3-contract-pane" },
  });
  const contract = buildSurfaceContractFromInstance({
    surface: mounted,
    ["active"]: true,
    frame: "tile",
  });

  const markup = renderToStaticMarkup(
    <>{renderSurfaceViaPane(mounted, true, contract)}</>,
  );

  assert.ok(markup.includes('data-contract="surface-phase3"'));
  assert.ok(markup.includes("tile"));
});
