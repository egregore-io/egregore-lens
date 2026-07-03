import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionMeta, RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "./extensionHost";
import {
  buildExtensionSurfaceOpenInput,
  extensionPaneId,
} from "./extensionStore";

const Icon: ComponentType<{ className?: string }> = () => null;

const baseMeta: ExtensionMeta = {
  id: "lens.test",
  name: "Test Extension",
  description: "Unit test extension",
  status: "installed",
  Icon,
};

const registered: RegisteredExtension[] = [];
afterEach(async () => {
  while (registered.length > 0) {
    await registered.pop()?.dispose();
  }
});

describe("buildExtensionSurfaceOpenInput — exclusive surfaces", () => {
  it("attaches a close-surface exit when regionClaim is exclusive", () => {
    const ext = registerBundledExtension(baseMeta, (host) => {
      host.surfaces.register({
        id: "action-board-detail",
        label: "Action",
        description: "Detail editor",
        listed: false,
        preferredChrome: "inspector",
        preferredSlot: "right",
        regionClaim: "exclusive",
        companionOf: "action-board",
        Render: () => null,
      });
    });
    registered.push(ext);

    const surfaceId = "action-board-detail";
    const paneId = extensionPaneId(baseMeta.id, surfaceId, "right");
    const input = buildExtensionSurfaceOpenInput({
      extensionId: baseMeta.id,
      surfaceId,
      paneId,
      params: {},
    });

    expect(input).not.toBeNull();
    expect(input?.regionClaim).toBe("exclusive");
    expect(input?.exit).toEqual({ kind: "close-surface", surfaceId: paneId });
  });

  it("does not attach an exit when regionClaim is shared", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.test.shared" },
      (host) => {
        host.surfaces.register({
          id: "shared-panel",
          label: "Shared Panel",
          description: "A shared surface",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          regionClaim: "shared",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const surfaceId = "shared-panel";
    const paneId = extensionPaneId("lens.test.shared", surfaceId, "main");
    const input = buildExtensionSurfaceOpenInput({
      extensionId: "lens.test.shared",
      surfaceId,
      paneId,
      params: {},
    });

    expect(input).not.toBeNull();
    expect(input?.regionClaim).toBeUndefined();
    expect(input?.exit).toBeUndefined();
  });

  it("does not attach an exit when regionClaim is absent", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.test.none" },
      (host) => {
        host.surfaces.register({
          id: "plain-panel",
          label: "Plain Panel",
          description: "No region claim",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const surfaceId = "plain-panel";
    const paneId = extensionPaneId("lens.test.none", surfaceId, "main");
    const input = buildExtensionSurfaceOpenInput({
      extensionId: "lens.test.none",
      surfaceId,
      paneId,
      params: {},
    });

    expect(input).not.toBeNull();
    expect(input?.exit).toBeUndefined();
  });

  it("returns null when the extension surface is not registered", () => {
    const input = buildExtensionSurfaceOpenInput({
      extensionId: "lens.nonexistent",
      surfaceId: "missing",
      paneId: "extension:lens.nonexistent:missing:main",
      params: {},
    });
    expect(input).toBeNull();
  });
});
