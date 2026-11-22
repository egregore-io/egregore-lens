import { describe, expect, it } from "vitest";
import { restorableParamsFor, type RestorableParamsDeps } from "./restorableParams";
import type { ViewRef } from "./viewRef";
import type { ExtensionSurfaceContribution } from "@/ports/extensions/ExtensionPort";
import type { WorkbenchViewDefinition } from "@/ui/workbench/protocol/views";
import { bundledExtensions } from "@/ui/extensions/bundled";
import { getWorkbenchView } from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register"; // side-effect: registers the bundled views (incl. "coding")

// Minimal stub factories
function stubSurface(
  id: string,
  restorableParams?: readonly string[],
): ExtensionSurfaceContribution {
  return {
    id,
    label: id,
    description: "",
    preferredChrome: "main",
    preferredSlot: "main",
    Render: (() => null) as unknown as ExtensionSurfaceContribution["Render"],
    ...(restorableParams !== undefined ? { restorableParams } : {}),
  };
}

function stubView(
  id: string,
  restorableParams?: readonly string[],
): WorkbenchViewDefinition {
  return {
    id,
    title: id,
    composition: { exit: { kind: "deactivate-view", viewId: id } },
    ...(restorableParams !== undefined ? { restorableParams } : {}),
  };
}

function deps(
  surfaces: Record<string, ExtensionSurfaceContribution | undefined>,
  views: Record<string, WorkbenchViewDefinition | undefined>,
): RestorableParamsDeps {
  return {
    getSurfaceContribution: (extensionId, surfaceId) =>
      surfaces[`${extensionId}/${surfaceId}`] ?? null,
    getViewDefinition: (viewId) => views[viewId] ?? null,
  };
}

describe("restorableParamsFor", () => {
  it("extension-surface: returns the contribution's restorableParams", () => {
    const ref: ViewRef = {
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    };
    const d = deps(
      { "lens.projects/projects-dashboard": stubSurface("projects-dashboard", ["projectId"]) },
      {},
    );
    expect(restorableParamsFor(ref, d)).toEqual(["projectId"]);
  });

  it("extension-surface: returns [] when contribution has no restorableParams declared", () => {
    const ref: ViewRef = {
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: {},
    };
    const d = deps(
      { "lens.projects/projects-dashboard": stubSurface("projects-dashboard") },
      {},
    );
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });

  it("extension-surface: returns [] when contribution is not found", () => {
    const ref: ViewRef = {
      kind: "extension-surface",
      extensionId: "unknown-ext",
      extensionSurfaceId: "surface-x",
      params: {},
    };
    const d = deps({}, {});
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });

  it("takeover: returns the view definition's restorableParams", () => {
    const ref: ViewRef = {
      kind: "takeover",
      viewDefId: "coding",
      params: { projectId: "p1", sessionId: "s1" },
    };
    const d = deps(
      {},
      { coding: stubView("coding", ["projectId", "sessionId"]) },
    );
    expect(restorableParamsFor(ref, d)).toEqual(["projectId", "sessionId"]);
  });

  it("takeover: returns [] when view definition has no restorableParams declared", () => {
    const ref: ViewRef = {
      kind: "takeover",
      viewDefId: "settings",
      params: {},
    };
    const d = deps({}, { settings: stubView("settings") });
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });

  it("takeover: returns [] when view definition is not found", () => {
    const ref: ViewRef = {
      kind: "takeover",
      viewDefId: "ghost-view",
      params: {},
    };
    const d = deps({}, {});
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });

  it("session: returns [] regardless", () => {
    const ref: ViewRef = { kind: "session", sessionId: "s1" };
    const d = deps({}, {});
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });

  it("app-page: returns [] regardless", () => {
    const ref: ViewRef = { kind: "app-page", page: "extensions" };
    const d = deps({}, {});
    expect(restorableParamsFor(ref, d)).toEqual([]);
  });
});

describe("restorableParamsFor — real registrations (seam)", () => {
  // Resolve against the REAL surface contributions + the REAL view registry
  // (registered via the side-effect import above), NOT stubs — so a removed or
  // wrong `restorableParams` declaration, or registry-key drift, is caught
  // end-to-end (not just the isolated resolver).
  const realDeps: RestorableParamsDeps = {
    getSurfaceContribution: (extensionId, surfaceId) =>
      bundledExtensions
        .find((e) => e.id === extensionId)
        ?.surfaces.find((s) => s.id === surfaceId) ?? null,
    getViewDefinition: (viewId) => getWorkbenchView(viewId),
  };

  it("projects-dashboard surface → ['projectId']", () => {
    expect(
      restorableParamsFor(
        {
          kind: "extension-surface",
          extensionId: "lens.projects",
          extensionSurfaceId: "projects-dashboard",
          params: {},
        },
        realDeps,
      ),
    ).toEqual(["projectId"]);
  });

  it("action-board surface → its declared route params", () => {
    expect(
      restorableParamsFor(
        {
          kind: "extension-surface",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          params: {},
        },
        realDeps,
      ),
    ).toEqual(["filter", "project", "projectId", "q", "track", "view", "taskRef"]);
  });

  it("coding takeover → ['projectId','sessionId'] via the live view registry", () => {
    expect(
      restorableParamsFor(
        { kind: "takeover", viewDefId: "coding", params: {} },
        realDeps,
      ),
    ).toEqual(["projectId", "sessionId"]);
  });

  it("fail-closed: an undeclared companion surface (project-wiki) → []", () => {
    expect(
      restorableParamsFor(
        {
          kind: "extension-surface",
          extensionId: "lens.projects",
          extensionSurfaceId: "project-wiki",
          params: {},
        },
        realDeps,
      ),
    ).toEqual([]);
  });
});
