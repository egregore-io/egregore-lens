import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionMeta, RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "./extensionHost";
import {
  buildExtensionSurfaceOpenInputs,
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
  it("carries registered cardinality into the open input", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.test.cardinal" },
      (host) => {
        host.surfaces.register({
          id: "files-like",
          label: "Files-like",
          description: "Cardinal surface",
          preferredChrome: "inspector",
          preferredSlot: "right",
          cardinality: 1,
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const input = buildExtensionSurfaceOpenInput({
      extensionId: ext.id,
      surfaceId: "files-like",
      paneId: "files-like-right",
      params: {},
    });

    expect(input?.cardinality).toBe(1);
  });

  it("opens the roster with Nexus but sends only a main request for New session", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.nexus" },
      (host) => {
        host.surfaces.register({
          id: "nexus",
          label: "Nexus",
          description: "Dashboard",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
        host.surfaces.register({
          id: "nexus-pane",
          label: "Nexus",
          description: "Members",
          preferredChrome: "inspector",
          preferredSlot: "right",
          regionClaim: "exclusive",
          companionOf: "nexus",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const session = buildExtensionSurfaceOpenInputs({
      extensionId: ext.id,
      surfaceId: "nexus",
      params: { view: "new-agent" },
    });
    expect(session).toHaveLength(1);
    expect(session[0]).toMatchObject({
      extensionSurfaceId: "nexus",
      regionAffinity: "main",
      params: { view: "new-agent" },
    });

    const inputs = buildExtensionSurfaceOpenInputs({
      extensionId: "lens.nexus",
      surfaceId: "nexus",
      params: { view: "dashboard" },
    });

    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus",
      regionAffinity: "main",
      surfaceId: "extension:lens.nexus:nexus:main",
    });
    expect(inputs[1]).toMatchObject({
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-pane",
      regionAffinity: "right",
      regionClaim: "exclusive",
      companionOf: {
        extensionId: "lens.nexus",
        extensionSurfaceId: "nexus",
      },
      surfaceId: "extension:lens.nexus:nexus-pane:right",
    });
  });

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
    expect(input?.regionClaim).toBe("shared");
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

  it("derives distinct extension surface ids from chatBinding", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.store-test" },
      (host) => {
        host.surfaces.register({
          id: "pane",
          label: "Pane",
          description: "Bound pane",
          preferredChrome: "inspector",
          preferredSlot: "right",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const first = buildExtensionSurfaceOpenInputs({
      extensionId: "lens.store-test",
      surfaceId: "pane",
      params: {},
      chatBinding: {
        resolverId: "lens.store-test.conversation",
        target: { target: "one" },
      },
    })[0]!;
    const second = buildExtensionSurfaceOpenInputs({
      extensionId: "lens.store-test",
      surfaceId: "pane",
      params: {},
      chatBinding: {
        resolverId: "lens.store-test.conversation",
        target: { target: "two" },
      },
    })[0]!;

    expect(first.surfaceId).not.toBe(second.surfaceId);
    expect(first.chatBinding?.target).toEqual({ target: "one" });
    expect(second.chatBinding?.target).toEqual({ target: "two" });
  });

  it("preserves an explicit tiled placement from plugin navigation", () => {
    const ext = registerBundledExtension(
      { ...baseMeta, id: "lens.test.placement" },
      (host) => {
        host.surfaces.register({
          id: "side-chat",
          label: "Side Chat",
          description: "Bound side conversation",
          preferredChrome: "inspector",
          preferredSlot: "right",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(ext);

    const input = buildExtensionSurfaceOpenInput({
      extensionId: "lens.test.placement",
      surfaceId: "side-chat",
      paneId: extensionPaneId("lens.test.placement", "side-chat", "right"),
      params: {},
      placement: "split",
    });

    expect(input?.placement).toBe("split");
  });
});

it("buildExtensionSurfaceOpenInputs threads paneContextBinding onto the owner input (C16 nexus-ctx)", () => {
  const ext = registerBundledExtension(
    { id: "lens.ctxsrc", name: "Ctx", description: "", status: "installed", Icon: () => null },
    (host) => {
      host.surfaces.register({ id: "main-conv", label: "Conv", description: "", preferredChrome: "main", preferredSlot: "main", headerInset: "offset", Render: () => null });
    },
    { source: "manifest" },
  );
  registered.push(ext);
  const ctx = { subject: { kind: "lens.plugins.nexus.thread", id: "t1" } };
  const inputs = buildExtensionSurfaceOpenInputs({
    extensionId: "lens.ctxsrc",
    surfaceId: "main-conv",
    params: {},
    paneContextBinding: ctx,
  });
  expect(inputs[0]!.paneContextBinding).toEqual(ctx);
});
