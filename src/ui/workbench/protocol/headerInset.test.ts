import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mainSurfaceHeaderInset,
  registerPaneContribution,
  resolveSurfaceHeaderInset,
  type PaneKind,
  type SurfaceInstance,
  type SurfaceKind,
} from "./index";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeSurface(over: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: over.id ?? "test-surface",
    kind: over.kind ?? "page",
    title: over.title ?? "Test",
    closePolicy: over.closePolicy ?? "close-leaf",
    regionAffinity: over.regionAffinity ?? "main",
    ...over,
  };
}

describe("headerInset resolution for moved and main surfaces", () => {
  it("resolves declared headerInset: offset on movable right/bottom native panes without logging", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases: ReadonlyArray<readonly [string, SurfaceKind & PaneKind, "right" | "bottom" | undefined]> = [
      ["t599-files", "files", "right"],
      ["t599-browser", "browser", "right"],
      ["t599-terminal", "terminal", undefined],
      ["t599-context", "context", "right"],
      ["t599-logs", "logs", "bottom"],
      ["t599-shell", "shell", "bottom"],
    ];
    for (const [id, kind, slot] of cases) {
      registerPaneContribution({
        id,
        kind: "native",
        title: id,
        headerInset: "offset",
        ...(slot ? { defaultPane: { kind, slot } } : {}),
        Render: () => null,
      });
      const surface = makeSurface({ id, kind });
      expect(resolveSurfaceHeaderInset(surface)).toBe("offset");
      expect(mainSurfaceHeaderInset(surface)).toBe("offset");
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("defaults non-main-slot extension surfaces moved into main to offset without console.error", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    registerPaneContribution({
      id: "extension:lens.t599.ext:side-chat",
      kind: "extension",
      title: "Thread",
      defaultSlot: "right",
      Render: () => null,
    });
    const movedExt = makeSurface({
      id: "extension:lens.t599.ext:side-chat:main",
      kind: "extension",
      extensionId: "lens.t599.ext",
      extensionSurfaceId: "side-chat",
      regionAffinity: "main",
    });
    expect(mainSurfaceHeaderInset(movedExt)).toBe("offset");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("still logs a contract error once for an unregistered or main-slot surface missing headerInset", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const unknown = makeSurface({ id: "unregistered-main-surface-t599", kind: "page" });
    expect(mainSurfaceHeaderInset(unknown)).toBe("offset");
    expect(mainSurfaceHeaderInset(unknown)).toBe("offset");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("unregistered-main-surface-t599");
  });
});
