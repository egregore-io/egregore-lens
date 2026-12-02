import { describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { surfaceFrameActions } from "../surfaceFrameActions";
import { surfaceFramePolicyFor } from "../surfaceFrameLayout";

// v23 B-094 (floating surface roster): agent chat, channel, shell, Files,
// Browser, Nerve Center, Action Board and Projects can pop out as a floating
// pane; the Brief stays docked (tickets open their own dialog). B-095: the
// main chat lane never floats or closes.

function port(state: WorkbenchLayoutState): LayoutPort {
  const noop = () => {};
  return new Proxy({ state } as LayoutPort, {
    get: (target, key) => (key === "state" ? target.state : vi.fn(noop)),
  });
}

function railActions(input: SurfaceOpenInput) {
  const ids = createIdFactory();
  const opened = openSurface(createDefaultLayout(ids), { ...input, regionAffinity: "right", placement: "tab" }, ids);
  const surface = opened.state.surfaces[opened.surfaceId]!;
  return surfaceFrameActions(surfaceFramePolicyFor({ port: port(opened.state), surface, placement: "rail", decl: null }));
}

const popOut = (actions: ReturnType<typeof surfaceFrameActions>) => actions.find((action) => action.id === "pop-out")!;

describe("floating roster", () => {
  it.each<[string, SurfaceOpenInput]>([
    ["agent chat / channel (extension lane)", { kind: "extension", title: "Timber", extensionId: "lens.nexus", extensionSurfaceId: "nexus" }],
    ["shell", { kind: "terminal", title: "Shell" }],
    ["Files", { kind: "files", title: "Files" }],
    ["Browser", { kind: "browser", title: "Browser" }],
    ["Action Board / Projects / Nerve Center (extension pages)", { kind: "extension", title: "Action Board", extensionId: "lens.projects", extensionSurfaceId: "action-board" }],
  ])("%s can pop out", (_label, input) => {
    expect(popOut(railActions(input)).enabled).toBe(true);
  });

  it("the Brief stays docked, with its reason", () => {
    const action = popOut(railActions({ kind: "chat", title: "Brief", presentation: "inspector" } as SurfaceOpenInput));
    expect(action.enabled).toBe(false);
    expect(action.reason).toBe("the brief stays in the rail");
  });

  it("the main chat lane never floats or closes", () => {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    const chat = state.surfaces[state.regions.main.activeSurfaceId!]!;
    const actions = surfaceFrameActions(surfaceFramePolicyFor({ port: port(state), surface: chat, placement: "main", decl: null }));
    for (const id of ["pop-out", "close"] as const) {
      const action = actions.find((candidate) => candidate.id === id)!;
      expect(action.enabled, id).toBe(false);
      expect(action.reason).toBe("main lane stays open");
    }
  });
});
