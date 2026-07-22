import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionMeta, RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  registerPaneContribution,
  type PaneContribution,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { extensionPaneId } from "@/stores/extensions";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { OPEN_INPUT_FIELD_POLICY } from "./surfaceOpenInputContract";

const Icon: ComponentType<{ className?: string }> = () => null;

const registered: RegisteredExtension[] = [];
afterEach(async () => {
  while (registered.length > 0) {
    await registered.pop()?.dispose();
  }
});

const baseMeta: ExtensionMeta = {
  id: "lens.c8",
  name: "C8 Fixture",
  description: "SurfaceOpenInput fixture",
  status: "installed",
  Icon,
};

describe("SurfaceOpenInput contract", () => {
  it("classifies every open-input field before it can ship", () => {
    const policy: Record<keyof SurfaceOpenInput, unknown> =
      OPEN_INPUT_FIELD_POLICY;
    expect(policy.headerInset).toMatchObject({ class: "registered-carried" });
    expect(policy.chatBinding).toMatchObject({ class: "per-open" });
    expect(policy.regionClaim).toMatchObject({ class: "registered-carried" });
    expect(policy.companionOf).toMatchObject({ class: "registered-carried" });
    expect(policy.detachable).toMatchObject({ class: "registered-carried" });
    expect(policy.navProvenance).toMatchObject({ class: "per-open" });
    expect(policy.presentation).toMatchObject({ class: "registered-carried" });
    expect(policy.cardinality).toMatchObject({ class: "registered-carried" });
    expect(policy.paneContextBinding).toMatchObject({ class: "per-open" });
  });

  it("fills registered extension-carried fields and rejects caller overrides", () => {
    const extension = registerBundledExtension(
      baseMeta,
      (host) => {
        host.surfaces.register({
          id: "chat-thread",
          label: "Thread",
          description: "Thread projection",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          presentation: "chat",
          regionClaim: "shared",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const ids = createIdFactory();
    const { state, surfaceId } = openSurface(
      createDefaultLayout(ids),
      {
        extensionId: baseMeta.id,
        extensionSurfaceId: "chat-thread",
        kind: "extension",
        navProvenance: markNavDriven("to"),
        params: {},
        regionAffinity: "main",
        surfaceId: "extension:lens.c8:chat-thread:main",
        title: "Thread",
      },
      ids,
    );

    expect(state.surfaces[surfaceId]).toMatchObject({
      headerInset: "offset",
      presentation: "chat",
      regionClaim: "shared",
    });
    expect(() =>
      openSurface(
        state,
        {
          extensionId: baseMeta.id,
          extensionSurfaceId: "chat-thread",
          headerInset: "under",
          kind: "extension",
          navProvenance: markNavDriven("to"),
          params: {},
          regionAffinity: "main",
          surfaceId: "extension:lens.c8:chat-thread:main",
          title: "Thread",
        },
        ids,
      ),
    ).toThrow(/SurfaceOpenInput\.headerInset/);
  });

  it("copies companion ownership from the registered extension before the open door checks it", () => {
    const extension = registerBundledExtension(
      { ...baseMeta, id: "lens.c8.companion" },
      (host) => {
        host.surfaces.register({
          id: "owner",
          label: "Owner",
          description: "Owner",
          preferredChrome: "main",
          preferredSlot: "main",
          headerInset: "offset",
          Render: () => null,
        });
        host.surfaces.register({
          id: "detail",
          label: "Detail",
          description: "Detail",
          preferredChrome: "inspector",
          preferredSlot: "right",
          companionOf: "owner",
          regionClaim: "exclusive",
          Render: () => null,
        });
      },
      { source: "manifest" },
    );
    registered.push(extension);

    const ids = createIdFactory();
    let state = createDefaultLayout(ids);
    state = openSurface(
      state,
      {
        extensionId: "lens.c8.companion",
        extensionSurfaceId: "owner",
        kind: "extension",
        navProvenance: markNavDriven("to"),
        params: {},
        regionAffinity: "main",
        surfaceId: "extension:lens.c8.companion:owner:main",
        title: "Owner",
      },
      ids,
    ).state;

    const paneId = extensionPaneId("lens.c8.companion", "detail", "right");
    const opened = openSurface(
      state,
      {
        extensionId: "lens.c8.companion",
        extensionSurfaceId: "detail",
        exit: { kind: "close-surface", surfaceId: paneId },
        kind: "extension",
        params: {},
        regionAffinity: "right",
        surfaceId: paneId,
        title: "Detail",
      },
      ids,
    );

    expect(opened.surfaceId).toBe(paneId);
    expect(opened.state.surfaces[paneId]?.companionOf).toEqual({
      extensionId: "lens.c8.companion",
      extensionSurfaceId: "owner",
    });
    expect(opened.state.surfaces[paneId]?.regionClaim).toBe("exclusive");
  });

  it("copies native pane contribution truth for page opens and rejects drift", () => {
    const contribution: PaneContribution = {
      id: "c8-native-page",
      kind: "native",
      title: "C8 Native Page",
      cardinality: 1,
      headerInset: "offset",
      detachable: true,
      Render: () => null,
    };
    registerPaneContribution(contribution);

    const ids = createIdFactory();
    const input: SurfaceOpenInput = {
      kind: "page",
      navProvenance: markNavDriven("to"),
      params: { contributionId: contribution.id },
      regionAffinity: "main",
      title: "C8 Native Page",
    };
    const opened = openSurface(createDefaultLayout(ids), input, ids);

    expect(opened.state.surfaces[opened.surfaceId]).toMatchObject({
      cardinality: 1,
      detachable: true,
      headerInset: "offset",
    });
    expect(() =>
      openSurface(
        opened.state,
        { ...input, headerInset: "under", surfaceId: "c8-bad-native" },
        ids,
      ),
    ).toThrow(/SurfaceOpenInput\.headerInset/);
    expect(() =>
      openSurface(
        opened.state,
        {
          ...input,
          cardinality: 2,
          surfaceId: "c8-bad-cardinality",
        } as unknown as SurfaceOpenInput,
        ids,
      ),
    ).toThrow(/SurfaceOpenInput\.cardinality/);
  });
});
