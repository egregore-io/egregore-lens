import { describe, expect, it } from "vitest";
import {
  buildChromeContract,
  buildSurfaceContractFromInstance,
  buildSurfaceContractRegistryForLayout,
  surfaceAssociationsForBinding,
} from ".";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  type SurfaceInstance,
} from "../protocol";

function surface(partial: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: partial.id ?? "surface-chat",
    kind: partial.kind ?? "chat",
    title: partial.title ?? "Chat",
    closePolicy: partial.closePolicy ?? "close-leaf",
    regionAffinity: partial.regionAffinity ?? "main",
    ...(partial.regionClaim !== undefined
      ? { regionClaim: partial.regionClaim }
      : {}),
    ...(partial.companionOf !== undefined
      ? { companionOf: partial.companionOf }
      : {}),
    ...(partial.sessionId !== undefined ? { sessionId: partial.sessionId } : {}),
    ...(partial.associations !== undefined
      ? { associations: partial.associations }
      : {}),
    ...(partial.surfaceBinding !== undefined
      ? { surfaceBinding: partial.surfaceBinding }
      : {}),
    ...(partial.extensionId !== undefined ? { extensionId: partial.extensionId } : {}),
    ...(partial.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: partial.extensionSurfaceId }
      : {}),
    ...(partial.params !== undefined ? { params: partial.params } : {}),
  };
}

describe("surface contract builder", () => {
  it("builds chat surface contracts from mounted surface instances", () => {
    const contract = buildSurfaceContractFromInstance({
      surface: surface({
        id: "chat-1",
        sessionId: "session-1",
        params: { branchId: "main" },
      }),
      active: true,
      frame: "tile",
    });

    expect(contract.identity.surfaceId).toBe("chat-1");
    expect(contract.params.branchId).toBe("main");
    expect(contract.tenancy.regionClaim).toBe("shared");
    expect(contract.chat?.core.identity.chatId).toBe("chat-1");
    expect(contract.chat?.core.identity.sessionId).toBe("session-1");
    expect(contract.capabilities.scaffold.available).toBe(false);
    expect(contract.chat?.addOns.profile.available).toBe(false);
  });

  it("preserves exclusive claims, companion ownership, and scaffold associations", () => {
    const companionOf = {
      extensionId: "lens.projects",
      extensionSurfaceId: "project-coding",
    };
    const contract = buildSurfaceContractFromInstance({
      surface: surface({
        id: "coding-panels",
        kind: "extension",
        title: "Coding Panels",
        regionAffinity: "right",
        closePolicy: "close-region-if-last",
        regionClaim: "exclusive",
        companionOf,
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
        surfaceBinding: {
          surfaceId: "coding-panels",
          mode: "follow-active-session",
          scaffoldKey: "task_list",
          direction: "bidirectional",
        },
      }),
      active: true,
      frame: "tile",
      regionId: "right",
    });

    expect(contract.tenancy.regionClaim).toBe("exclusive");
    expect(contract.tenancy.companionOf).toEqual(companionOf);
    expect(contract.capabilities.extension.available).toBe(true);
    expect(contract.capabilities.scaffold.available).toBe(true);
    expect(contract.associations).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "task_list",
        role: "context",
        direction: "bidirectional",
      },
    ]);
  });

  it("derives project and session capabilities from extension surface params", () => {
    const contract = buildSurfaceContractFromInstance({
      surface: surface({
        id: "coding",
        kind: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        params: { projectId: "p1", sessionId: "s1" },
      }),
      active: true,
    });

    expect(contract.capabilities.project.available).toBe(true);
    if (contract.capabilities.project.available) {
      expect(contract.capabilities.project.projectId).toBe("p1");
    }
    expect(contract.capabilities.session.available).toBe(true);
    if (contract.capabilities.session.available) {
      expect(contract.capabilities.session.sessionId).toBe("s1");
    }
  });

  it("scopes surface actions through layout callbacks without mutating layout state", () => {
    const calls: string[] = [];
    const contract = buildSurfaceContractFromInstance({
      surface: surface({ id: "editor", kind: "extension" }),
      active: false,
      layoutActions: {
        focusSurface(surfaceId) {
          calls.push(`focus:${surfaceId}`);
        },
        updateSurfaceParams(surfaceId, params) {
          calls.push(`params:${surfaceId}:${String(params.mode)}`);
        },
        closeSurface(surfaceId) {
          calls.push(`close:${surfaceId}`);
        },
        splitSurface(surfaceId, direction, input) {
          calls.push(`split:${surfaceId}:${direction}:${input.kind}`);
          return "split-surface";
        },
        floatSurface(surfaceId) {
          calls.push(`float:${surfaceId}`);
        },
        openNativeSurfaceWindow({ surfaceId }) {
          calls.push(`native:${surfaceId}`);
          return Promise.resolve();
        },
      },
    });

    contract.actions.focus();
    contract.actions.updateParams({ mode: "review" });
    expect(contract.actions.split?.({ kind: "chat" })).toBe("split-surface");
    contract.actions.float?.();
    void contract.actions.openNative?.();
    contract.actions.close();

    expect(calls).toEqual([
      "focus:editor",
      "params:editor:review",
      "split:editor:row:chat",
      "float:editor",
      "native:editor",
      "close:editor",
    ]);
  });

  it("builds a surface contract registry from structural layout state", () => {
    const ids = createIdFactory();
    let layout = createDefaultLayout(ids);
    const opened = openSurface(
      layout,
      {
        kind: "extension",
        title: "Inspector",
        regionAffinity: "right",
        extensionId: "lens.example",
        extensionSurfaceId: "inspector",
      },
      ids,
    );
    layout = {
      ...opened.state,
      floating: [
        {
          id: "float-1",
          ref: { type: "surface", surfaceId: opened.surfaceId },
          bounds: { x: 0, y: 0, width: 640, height: 480 },
          state: "normal",
          zIndex: 10,
        },
      ],
    };
    const before = JSON.stringify(layout);
    const chrome = buildChromeContract({ layout });
    const registry = buildSurfaceContractRegistryForLayout({
      layout,
      header: chrome.header,
    });

    expect(registry.get(opened.surfaceId)?.chrome.frame).toBe("floating");
    expect(registry.get(layout.activeSurfaceId)?.active).toBe(true);
    expect(registry.get("missing")).toBeNull();
    expect(JSON.stringify(layout)).toBe(before);
  });

  it("can build native-frame contracts without container state", () => {
    const contract = buildSurfaceContractFromInstance({
      surface: surface({
        id: "native-context",
        kind: "context",
        title: "Native Context",
        regionAffinity: "right",
      }),
      active: true,
      frame: "native",
    });

    expect(contract.chrome.frame).toBe("native");
    expect(contract.identity.surfaceId).toBe("native-context");
  });

  it("maps legacy surface bindings into scaffold associations", () => {
    expect(
      surfaceAssociationsForBinding(
        {
          surfaceId: "files",
          mode: "pinned-session",
          sessionId: "session-1",
          scaffoldKey: "file_manager",
          direction: "control",
        },
        "fallback",
      ),
    ).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "controller",
        direction: "control",
        sessionId: "session-1",
      },
    ]);
  });

  it("preserves multiple mounted scaffold associations in the scaffold capability", () => {
    const contract = buildSurfaceContractFromInstance({
      surface: surface({
        id: "coding",
        kind: "extension",
        associations: [
          {
            type: "scaffold",
            scaffoldKey: "file_manager",
            role: "context",
            direction: "bidirectional",
            sessionId: "session-1",
          },
          {
            type: "scaffold",
            scaffoldKey: "shell",
            role: "projector",
            direction: "state",
            sessionId: "session-1",
          },
        ],
      }),
      active: true,
    });

    expect(contract.associations.map((association) => association.type)).toEqual([
      "scaffold",
      "scaffold",
    ]);
    expect(contract.capabilities.scaffold.available).toBe(true);
    if (!contract.capabilities.scaffold.available) {
      throw new Error("expected scaffold capability");
    }
    expect(
      contract.capabilities.scaffold.associations.map(
        (association) => association.scaffoldKey,
      ),
    ).toEqual(["file_manager", "shell"]);
  });
});
