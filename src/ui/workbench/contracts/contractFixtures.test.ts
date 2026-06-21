import { describe, expect, it } from "vitest";
import {
  buildChatContract,
  buildChromeContract,
  buildRegionChromeContract,
  buildCommandContract,
  buildContainerContract,
  buildControlRequestContract,
  buildDockContract,
  buildRailContract,
  buildRegionContract,
  buildSurfaceContract,
  createUnavailableCapabilities,
  createUnavailableChatAddOns,
  type CompositionBusContract,
  type CompositionStorageContract,
  type ChatContract,
  type CommandContextContract,
  type RegionClaimContract,
  type RegionContract,
  type RegionCompositionSeed,
  type SurfaceActions,
  type SurfaceAssociation,
  type SurfaceContract,
  type SurfaceSeed,
  type TileNodeSeed,
} from ".";

const header = {
  mode: "overlay" as const,
  insetBlockStart: "48px",
  safeAreaClassName: "lens-header-offset",
};

const capabilities = createUnavailableCapabilities("fixture");

const bus: CompositionBusContract = {
  publish() {},
  subscribe() {
    return () => {};
  },
};

const storage: CompositionStorageContract = {
  get() {
    return null;
  },
  set() {},
  delete() {},
};

const surfaceActions: SurfaceActions = {
  updateParams() {},
  focus() {},
  close() {},
};

const emptyRegionActions: RegionContract["actions"] = {
  open() {},
  close() {},
  collapse() {},
  restore() {},
  resize() {},
};

const emptyRegionCapabilities: RegionContract["capabilities"] = {
  close: { available: false },
  collapse: { available: false },
  resize: { available: false },
  tile: { available: false },
};

const mainDefaultTenant = {
  kind: "surface" as const,
  policy: "materialize-when-empty" as const,
  surface: {
    kind: "chat" as const,
    title: "New conversation",
    closePolicy: "locked" as const,
    regionAffinity: "main" as const,
  },
  closePolicy: "locked" as const,
  reason: "main region filler",
};

const codingOwner = {
  extensionId: "lens.projects",
  extensionSurfaceId: "project-coding",
};

describe("workbench contract fixtures", () => {
  it("constructs chrome and region default-tenant contracts", () => {
    const chrome = buildChromeContract({
      header: {
        insetBlockStart: "52px",
      },
      regions: {
        main: {
          styleVars: { "--lens-main-padding": "0px" },
        },
      },
    });
    const region = buildRegionContract({
      id: "main",
      layout: {
        id: "main",
        mode: "open",
        capabilities: {
          close: false,
          collapse: false,
          resize: false,
          tile: true,
        },
        tree: null,
        activeSurfaceId: null,
        size: 1,
      },
      chrome: buildRegionChromeContract({
        controls: "tile-frame",
        header: chrome.header,
      }),
      tenancy: {
        defaultTenant: mainDefaultTenant,
      },
      actions: emptyRegionActions,
      capabilities: emptyRegionCapabilities,
    });

    expect(chrome.header.insetBlockStart).toBe("52px");
    expect(chrome.regions.main?.safeAreaClassName).toBe("lens-header-offset");
    expect(region.tenancy.defaultTenant.kind).toBe("surface");
    if (region.tenancy.defaultTenant.kind !== "surface") {
      throw new Error("expected a surface default tenant");
    }
    expect(region.tenancy.defaultTenant.surface.kind).toBe("chat");
  });

  it("constructs chat contracts with stable core and optional add-ons", async () => {
    let submitted = "";
    const chat = buildMinimalChatContract({
      chatId: "main-chat",
      scope: "primary",
      sessionId: "session-1",
      submit(input) {
        submitted = input.text;
      },
      addOns: {
        ...createUnavailableChatAddOns("fixture"),
        queue: {
          available: true,
          pendingMessages: [],
          removeQueuedMessage() {},
          sendQueuedMessages() {},
        },
      },
    });

    await chat.core.composer.submit({ mode: "stream", text: "hello" });

    expect(chat.core.identity.sessionId).toBe("session-1");
    expect(chat.core.transcript.rows).toEqual([]);
    expect(chat.addOns.profile.available).toBe(false);
    expect(chat.addOns.queue.available).toBe(true);
    expect(submitted).toBe("hello");
  });

  it("constructs extension-compatible chat surface contracts", () => {
    const chat = buildMinimalChatContract({
      chatId: "assistant-chat",
      scope: "extension-assistant",
      sessionId: "assistant-session",
    });
    const surface = buildSurfaceContract({
      identity: {
        surfaceId: "assistant-surface",
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "assistant",
        sessionId: "assistant-session",
      },
      title: "Assistant",
      active: false,
      chrome: {
        regionId: "main",
        header,
        frame: "floating",
        safeAreaClassName: header.safeAreaClassName,
      },
      chat,
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });

    expect(surface.chat?.core.identity.scope).toBe("extension-assistant");
    expect(surface.chat?.addOns.profile.available).toBe(false);
    expect(surface.chat?.addOns.context.available).toBe(false);
    expect(surface.chat?.addOns.custom).toEqual([]);
  });

  it("constructs claim, companion, and seed tenancy contracts", () => {
    const exclusiveSurface = buildSurfaceContract({
      identity: {
        surfaceId: "action-detail",
        kind: "extension",
        extensionId: "lens.example",
        extensionSurfaceId: "detail",
      },
      title: "Action Detail",
      active: true,
      chrome: {
        regionId: "main",
        header,
        frame: "tile",
        safeAreaClassName: header.safeAreaClassName,
      },
      tenancy: {
        regionAffinity: "main",
        closePolicy: "close-leaf",
        regionClaim: "exclusive",
      },
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });
    const companionSurface = buildSurfaceContract({
      identity: {
        surfaceId: "coding-panels",
        kind: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding-panels",
      },
      title: "Coding Panels",
      active: true,
      chrome: {
        regionId: "right",
        header,
        frame: "tile",
        safeAreaClassName: header.safeAreaClassName,
      },
      tenancy: {
        regionAffinity: "right",
        closePolicy: "close-region-if-last",
        regionClaim: "exclusive",
        companionOf: codingOwner,
      },
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });
    const claimedBy: RegionClaimContract = {
      regionClaim: "exclusive",
      surfaceId: companionSurface.identity.surfaceId,
      kind: companionSurface.identity.kind,
      title: companionSurface.title,
      extensionId: companionSurface.identity.extensionId,
      extensionSurfaceId: companionSurface.identity.extensionSurfaceId,
      companionOf: codingOwner,
    };
    const rightRegion = buildRegionContract({
      id: "right",
      layout: {
        id: "right",
        mode: "open",
        capabilities: {
          close: true,
          collapse: true,
          resize: true,
          tile: true,
        },
        tree: null,
        activeSurfaceId: companionSurface.identity.surfaceId,
        size: 0.3,
      },
      chrome: buildRegionChromeContract({ controls: "tile-frame", header }),
      tenancy: {
        activeSurfaceId: companionSurface.identity.surfaceId,
        tenants: [
          {
            surfaceId: companionSurface.identity.surfaceId,
            kind: companionSurface.identity.kind,
            title: companionSurface.title,
            active: true,
            closePolicy: companionSurface.tenancy.closePolicy,
            regionClaim: companionSurface.tenancy.regionClaim,
            companionOf: codingOwner,
            extensionId: companionSurface.identity.extensionId,
            extensionSurfaceId: companionSurface.identity.extensionSurfaceId,
          },
        ],
        claimedBy,
        defaultTenant: {
          kind: "none",
          reason: "right region is filled by the coding companion while its owner is open",
        },
      },
      actions: emptyRegionActions,
      capabilities: emptyRegionCapabilities,
    });
    const actionDetailSeed: SurfaceSeed = {
      surfaceId: "action-detail",
      kind: "extension",
      title: "Action Detail",
      regionAffinity: "main",
      closePolicy: "close-leaf",
      regionClaim: "exclusive",
    };
    const codingCompanionSeed: SurfaceSeed = {
      surfaceId: "coding-panels",
      kind: "extension",
      title: "Coding Panels",
      regionAffinity: "right",
      closePolicy: "close-region-if-last",
      regionClaim: "exclusive",
      companionOf: codingOwner,
    };
    const mainRegionSeed: RegionCompositionSeed = {
      id: "main",
      mode: "open",
      tenancy: {
        defaultTenant: mainDefaultTenant,
        claimedBy: {
          regionClaim: "exclusive",
          surfaceId: actionDetailSeed.surfaceId,
          exit: { kind: "close-surface", surfaceId: actionDetailSeed.surfaceId },
        },
      },
    };

    expect(exclusiveSurface.tenancy.regionClaim).toBe("exclusive");
    expect(companionSurface.tenancy.companionOf).toEqual(codingOwner);
    expect(rightRegion.tenancy.claimedBy?.surfaceId).toBe("coding-panels");
    expect(rightRegion.tenancy.tenants[0]?.companionOf).toEqual(codingOwner);
    expect(actionDetailSeed.regionClaim).toBe("exclusive");
    expect(codingCompanionSeed.companionOf).toEqual(codingOwner);
    expect(mainRegionSeed.tenancy?.defaultTenant?.kind).toBe("surface");
    expect(mainRegionSeed.tenancy?.claimedBy?.surfaceId).toBe("action-detail");
  });

  it("constructs single-pane full-rail contracts", () => {
    const projectsRail = buildRailContract({
      id: "left",
      label: "Projects",
      composition: {
        kind: "single",
        pane: { surfaceId: "projects" },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header,
      capabilities,
    });

    expect(projectsRail.composition.kind).toBe("single");
    expect(projectsRail.chrome.controls).toBe("none");
    expect(projectsRail.composition.backdrop).toBe("full-rail");

    const codingRail = buildRailContract({
      id: "left",
      label: "Files",
      composition: {
        kind: "single",
        pane: { surfaceId: "project-coding-files" },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header,
      capabilities,
    });

    expect(codingRail.composition.kind).toBe("single");
    if (codingRail.composition.kind !== "single") {
      throw new Error("expected a single-pane coding rail contract");
    }
    expect(codingRail.chrome.controls).toBe("none");
    expect(codingRail.composition.pane.surfaceId).toBe("project-coding-files");
  });

  it("constructs multi-pane tiled rail contracts", () => {
    const initialTree: TileNodeSeed = {
      id: "rail-split",
      type: "split",
      direction: "column",
      sizes: [55, 45],
      children: [
        { id: "review-files-leaf", type: "leaf", surfaceId: "review-files" },
        {
          id: "review-comments-leaf",
          type: "leaf",
          surfaceId: "review-comments",
        },
      ],
    };

    const rail = buildRailContract({
      id: "left",
      label: "Review",
      composition: {
        kind: "tiles",
        panes: [
          { surfaceId: "review-files" },
          { surfaceId: "review-comments" },
        ],
        initialTree,
        paneChrome: "tile-frame",
        backdrop: "framed",
      },
      header,
      capabilities,
    });

    expect(rail.composition.kind).toBe("tiles");
    if (rail.composition.kind !== "tiles") {
      throw new Error("expected a tiled rail contract");
    }
    expect(rail.chrome.controls).toBe("tile-frame");
    expect(rail.composition.initialTree).toBe(initialTree);
  });

  it("constructs scaffold-associated surface contracts", () => {
    const associations: SurfaceAssociation[] = [
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "context",
        direction: "bidirectional",
        sessionId: "session-1",
      },
    ];

    const surface = buildSurfaceContract({
      identity: {
        surfaceId: "surface-editor",
        kind: "extension",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        sessionId: "session-1",
      },
      title: "Coding Mode",
      active: true,
      params: { projectId: "project-1" },
      chrome: {
        regionId: "main",
        header,
        frame: "tile",
        safeAreaClassName: header.safeAreaClassName,
      },
      associations,
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });

    expect(surface.identity.surfaceId).toBe("surface-editor");
    expect(surface.associations).toEqual(associations);
    expect(scaffoldKeys(surface)).toEqual(["file_manager"]);
  });

  it("carries surface tenancy: exclusive claim and companion lifetime", () => {
    const detail = buildSurfaceContract({
      identity: { surfaceId: "example-detail", kind: "extension" },
      title: "Action",
      active: true,
      chrome: {
        regionId: "right",
        header,
        frame: "tile",
        safeAreaClassName: header.safeAreaClassName,
      },
      tenancy: {
        regionClaim: "exclusive",
        companionOf: {
          extensionId: "lens.example",
          extensionSurfaceId: "example-main",
        },
      },
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });
    expect(detail.tenancy.regionClaim).toBe("exclusive");
    expect(detail.tenancy.companionOf?.extensionSurfaceId).toBe("example-main");

    // Default surfaces are shared and non-companion.
    const plain = buildSurfaceContract({
      identity: { surfaceId: "chat", kind: "chat" },
      title: "Chat",
      active: true,
      chrome: {
        regionId: "main",
        header,
        frame: "tile",
        safeAreaClassName: header.safeAreaClassName,
      },
      capabilities,
      actions: surfaceActions,
      bus,
      storage,
    });
    expect(plain.tenancy.regionClaim).toBe("shared");
    expect(plain.tenancy.companionOf).toBeUndefined();
  });

  it("constructs floating container contracts", () => {
    const container = buildContainerContract({
      kind: "floating",
      title: "Floating Context",
      bounds: { x: 10, y: 20, width: 640, height: 480 },
      state: "normal",
      zIndex: 10,
      chrome: { titlebar: "floating", dragRegion: true },
      actions: {
        focus() {},
        close() {},
      },
    });

    expect(container.kind).toBe("floating");
    expect(container.chrome.titlebar).toBe("floating");
    expect(container.bounds?.width).toBe(640);
  });

  it("constructs command contracts with unavailable capabilities", async () => {
    let ran = false;
    const command = buildCommandContract({
      id: "open-projects",
      label: "Open Projects",
      hint: "app",
      scope: "composition",
      available: { available: true },
      run(context: CommandContextContract) {
        expect(context.capabilities.project.available).toBe(false);
        ran = true;
      },
    });

    await command.run({ capabilities });

    expect(command.scope).toBe("composition");
    expect(ran).toBe(true);
  });

  it("constructs control request and dock contracts", async () => {
    let response = "";
    let dismissed = false;
    const controlRequest = buildControlRequestContract({
      id: "request-1",
      key: "request:session-1:tool-1",
      purpose: "approve tool",
      targetId: "tool-1",
      sessionId: "session-1",
      audience: "user",
      instructions: "Approve the pending tool call.",
      allowedActions: ["approve", "deny"],
      metadata: {},
      placement: "dock",
      resolution: null,
      respond(action) {
        response = action;
        return Promise.resolve({ ok: true });
      },
    });
    const dock = buildDockContract({
      id: "composer-dock",
      scope: "composer",
      entries: [
        {
          id: "request-1",
          priority: 10,
          label: "Approve tool",
          dismissed: false,
          dismiss() {
            dismissed = true;
          },
        },
      ],
    });

    await controlRequest.respond("approve");
    dock.entries[0]?.dismiss();

    expect(controlRequest.placement).toBe("dock");
    expect(dock.scope).toBe("composer");
    expect(response).toBe("approve");
    expect(dismissed).toBe(true);
  });
});

function scaffoldKeys(surface: SurfaceContract): string[] {
  return surface.associations
    .filter((association) => association.type === "scaffold")
    .map((association) => association.scaffoldKey);
}

function buildMinimalChatContract({
  addOns = createUnavailableChatAddOns("fixture"),
  chatId,
  scope,
  sessionId,
  submit = () => {},
}: {
  addOns?: ChatContract["addOns"];
  chatId: string;
  scope: ChatContract["core"]["identity"]["scope"];
  sessionId: string;
  submit?: ChatContract["core"]["composer"]["submit"];
}): ChatContract {
  return buildChatContract({
    core: {
      identity: {
        chatId,
        scope,
        sessionId,
      },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "activity_surface",
        viewport: null,
        messages: [],
        rows: [],
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit,
      },
      lifecycle: {
        status: "ready",
        ready: true,
        inFlight: false,
        bootError: null,
        activeSessionMeta: null,
      },
    },
    addOns,
  });
}
