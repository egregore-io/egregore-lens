// @vitest-environment jsdom

import { test, beforeEach, vi } from "vitest";
import assert from "node:assert/strict";
import { act, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SurfaceInstance, WorkbenchPane } from "@/ui/workbench/protocol";
import { createDefaultLayout, createIdFactory } from "@/ui/workbench/protocol";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import {
  WorkbenchEngineProvider,
  useWorkbenchEngine,
} from "@/stores/workbench/engine";
import {
  buildSurfaceContractFromInstance,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import {
  registerPaneContribution,
  registerWorkbenchView,
  resetRegistryLoading,
  subscribeWorkbenchView,
  unregisterPaneContribution,
  unregisterWorkbenchView,
} from "@/ui/workbench/protocol";
import { resolvePane } from "@/ui/workbench/routing";
import { ExtensionSurface } from "@/ui/features/app-pages/frame/ExtensionSurface";
import * as tauriDomains from "@/runtime/implementations/tauriDomains";
import { useReportPluginsOff } from "@/plugin/runtime/reportPluginsOff";
import {
  __resetPluginActivations,
  registerManifestPluginsAsync,
} from "@/plugin/registerManifestPlugins";
import { promoteManifest } from "@/plugin/loadManifests";
import {
  registerBundledExtension,
  setRegisteredExtensionDisabled,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { createDrawnPages } from "../drawnPages";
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

function renderResolvedSurface(
  candidate: SurfaceInstance,
  options?: Parameters<typeof resolveSurface>[1],
): string {
  function ReconciledSurface() {
    const engine = useWorkbenchEngine();
    const layout = createDefaultLayout(createIdFactory());
    engine.stores.surfaceState.getState().reconcile(
      { ...layout, surfaces: { [candidate.id]: candidate } },
      () => null,
    );
    return <>{resolveSurface(candidate, options)}</>;
  }

  const rendered = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <ReconciledSurface />
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  const markup = rendered.container.innerHTML;
  rendered.unmount();
  return markup;
}

beforeEach(() => {
  registerDefaultSurfaces();
});

test("default native surfaces register and resolve", () => {
  assert.ok(hasSurfaceContribution("chat"));
  assert.ok(hasSurfaceContribution("files"));
  assert.ok(hasSurfaceContribution("context"));
  assert.ok(hasSurfaceContribution("shell"));
  assert.ok(hasSurfaceContribution("logs"));
  assert.ok(listSurfaceContributions().length >= 6);

  const chat = getSurfaceContribution("chat");
  assert.equal(chat?.defaultRegion, "main");
  const files = getSurfaceContribution("files");
  assert.equal(files?.defaultRegion, "right");
});

test("native surface contributions expose correct default regions", () => {
  assert.equal(getSurfaceContribution("chat")?.defaultRegion, "main");
  assert.equal(getSurfaceContribution("files")?.defaultRegion, "right");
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

  const files = surfaceToPane(
    surface({
      id: "surface-files-1",
      kind: "files",
      title: "Files",
      regionAffinity: "right",
    }),
    false,
  );
  assert.equal(files.id, "surface-files-1");
  assert.equal(files.surfaceId, "surface-files-1");
  assert.equal(files.componentId, "files");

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
  const originalExt = getSurfaceContribution("extension");
  try {
    unregisterSurface("extension");
    const markup = renderResolvedSurface(
      surface({ kind: "extension", title: "Ext" }),
    );
    assert.ok(markup.includes("isn&#x27;t available right now") || markup.includes("isn't available right now"));
  } finally {
    if (originalExt) registerSurface(originalExt);
  }
});

test("a custom (extension) contribution can be registered and resolves", () => {
  const originalExt = getSurfaceContribution("extension");
  let seenContract: SurfaceContract | null = null;
  try {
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
    const markup = renderResolvedSurface(
      surface({ kind: "extension", id: "x9", title: "MyExt" }),
      {
          ["active"]: true,
          contractContext: { frame: "floating" },
      },
    );
    assert.ok(markup.includes("ext:MyExt:floating"));
    const capturedContract = seenContract as SurfaceContract | null;
    assert.ok(capturedContract);
    assert.equal(capturedContract.identity.surfaceId, "x9");
    assert.equal(capturedContract.active, true);
  } finally {
    if (originalExt) registerSurface(originalExt);
  }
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

test("surface drawn before registration updates when registered without redrawing other pages", () => {
  const originalChat = getSurfaceContribution("chat");
  const originalFiles = getSurfaceContribution("files");
  let filesRenders = 0;

  try {
    unregisterSurface("chat");
    registerSurface({
      kind: "files",
      title: (s) => s.title,
      defaultRegion: "right",
      closePolicy: () => "close-leaf",
      render: ({ surface: s }) => {
        filesRenders += 1;
        return <div data-testid="stable-files-page">{s.title}</div>;
      },
    });

    const chatSurface = surface({ id: "s-chat-late", kind: "chat", title: "Late Chat" });
    const filesSurface = surface({
      id: "s-files-steady",
      kind: "files",
      title: "Steady Files",
      regionAffinity: "right",
    });
    const drawn = createDrawnPages();

    function Host() {
      const engine = useWorkbenchEngine();
      const layout = createDefaultLayout(createIdFactory());
      engine.stores.surfaceState.getState().reconcile(
        {
          ...layout,
          surfaces: {
            [chatSurface.id]: chatSurface,
            [filesSurface.id]: filesSurface,
          },
        },
        () => null,
      );
      return (
        <div>
          {drawn.draw(chatSurface.id, [chatSurface], () => resolveSurface(chatSurface, true))}
          {drawn.draw(filesSurface.id, [filesSurface], () => resolveSurface(filesSurface, false))}
        </div>
      );
    }

    const rendered = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <Host />
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    assert.equal(filesRenders, 1);
    assert.ok(rendered.container.textContent?.includes("Steady Files"));

    act(() => {
      registerSurface({
        kind: "chat",
        title: (s) => s.title,
        defaultRegion: "main",
        closePolicy: () => "close-leaf",
        render: ({ surface: s }) => <div data-testid="late-chat-body">Chat ready: {s.title}</div>,
      });
    });

    assert.ok(
      rendered.container.textContent?.includes("Chat ready: Late Chat"),
      "registered surface must appear without remounting or changing drawnPages inputs",
    );
    assert.equal(filesRenders, 1, "unrelated pages must not redraw when another surface kind registers");

    act(() => {
      unregisterSurface("chat");
    });

    assert.ok(
      rendered.container.textContent?.includes("isn't available right now"),
      "unregistered surface must show unavailable message",
    );
    assert.equal(filesRenders, 1, "unrelated pages must not redraw when another surface kind unregisters");

    rendered.unmount();
  } finally {
    if (originalChat) registerSurface(originalChat);
    if (originalFiles) registerSurface(originalFiles);
  }
});

test("pane drawn before plugin registers updates on register and shows message when disabled without redrawing siblings", async () => {
  const Icon = () => null;
  let steadyRenders = 0;

  const steadyExt = registerBundledExtension(
    {
      id: "lens.steady-pane-ext",
      name: "Steady Plugin",
      description: "Already registered",
      status: "installed",
      Icon,
    },
    (host) => {
      host.surfaces.register({
        id: "steady-view",
        label: "Steady",
        description: "Steady view",
        preferredSlot: "main",
        preferredChrome: "main",
        headerInset: "offset",
        Render: () => {
          steadyRenders += 1;
          return <div data-testid="steady-ext-body">Steady plugin live</div>;
        },
      });
    },
    { source: "manifest" },
  );

  const steadyPane: WorkbenchPane = {
    id: "pane-steady",
    surfaceId: "steady-view",
    extensionId: "lens.steady-pane-ext",
    extensionSurfaceId: "steady-view",
    kind: "extension",
    slot: "main",
    chrome: "main",
    title: "Steady",
    active: false,
  };
  const latePane: WorkbenchPane = {
    id: "pane-late",
    surfaceId: "late-view",
    extensionId: "lens.late-pane-ext",
    extensionSurfaceId: "late-view",
    kind: "extension",
    slot: "main",
    chrome: "main",
    title: "Late",
    active: true,
  };

  let lateExt: ReturnType<typeof registerBundledExtension> | null = null;
  try {
    const rendered = render(
      <div>
        {resolvePane(steadyPane)}
        {resolvePane(latePane)}
      </div>,
    );

    assert.equal(steadyRenders, 1);
    assert.ok(rendered.container.textContent?.includes("Steady plugin live"));

    act(() => {
      lateExt = registerBundledExtension(
        {
          id: "lens.late-pane-ext",
          name: "Late Plugin",
          description: "Registered after first paint",
          status: "installed",
          Icon,
        },
        (host) => {
          host.surfaces.register({
            id: "late-view",
            label: "Late",
            description: "Late view",
            preferredSlot: "main",
            preferredChrome: "main",
            headerInset: "offset",
            Render: () => <div data-testid="late-ext-body">Late plugin live</div>,
          });
        },
        { source: "manifest" },
      );
    });

    assert.ok(
      rendered.container.textContent?.includes("Late plugin live"),
      "late extension pane must appear once its plugin registers",
    );
    assert.equal(steadyRenders, 1, "sibling extension pane must not redraw when another plugin registers");

    act(() => {
      setRegisteredExtensionDisabled("lens.late-pane-ext", true);
    });

    assert.ok(
      rendered.container.textContent?.includes("isn't available right now"),
      "disabled extension pane must show unavailable message",
    );
    assert.equal(steadyRenders, 1, "sibling extension pane must not redraw when another plugin is disabled");

    rendered.unmount();
  } finally {
    setRegisteredExtensionDisabled("lens.late-pane-ext", false);
    if (lateExt) await unregisterExtension("lens.late-pane-ext");
    await unregisterExtension(steadyExt.id);
  }
});

test("while initial plugins.off_set sync is in flight missing surfaces and panes show quiet placeholder, and release on both success and failure", async () => {
  vi.useFakeTimers();
  const originalChat = getSurfaceContribution("chat");
  const originalFiles = getSurfaceContribution("files");
  let filesRenders = 0;

  let resolveSync: (() => void) | null = null;
  let rejectSync: ((err: Error) => void) | null = null;
  const tellSpy = vi
    .spyOn(tauriDomains, "setPluginsOff")
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSync = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectSync = reject;
        }),
    );

  try {
    unregisterSurface("chat");
    registerSurface({
      kind: "files",
      title: (s) => s.title,
      defaultRegion: "right",
      closePolicy: () => "close-leaf",
      render: ({ surface: s }) => {
        filesRenders += 1;
        return <div>{s.title}</div>;
      },
    });

    const chatSurface = surface({ id: "s-loading-chat", kind: "chat", title: "Loading Chat" });
    const filesSurface = surface({ id: "s-loading-files", kind: "files", title: "Ready Files" });
    const missingPane: WorkbenchPane = {
      id: "pane-never-arrives",
      componentId: "never-arrives-pane",
      kind: "tool-detail",
      slot: "left",
      chrome: "rail",
      title: "Never Arrives",
      active: true,
    };

    function Host() {
      useReportPluginsOff(true);
      const engine = useWorkbenchEngine();
      const layout = createDefaultLayout(createIdFactory());
      engine.stores.surfaceState.getState().reconcile(
        {
          ...layout,
          surfaces: {
            [chatSurface.id]: chatSurface,
            [filesSurface.id]: filesSurface,
          },
        },
        () => null,
      );
      return (
        <div>
          <div data-testid="slot-chat">{resolveSurface(chatSurface, true)}</div>
          <div data-testid="slot-files">{resolveSurface(filesSurface, false)}</div>
          <div data-testid="slot-rail">{resolvePane(missingPane)}</div>
        </div>
      );
    }

    const rendered = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <Host />
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    // Real production useReportPluginsOff started loading automatically without manual beginRegistryLoading.
    const chatSlot = rendered.getByTestId("slot-chat");
    const railSlot = rendered.getByTestId("slot-rail");
    assert.equal(filesRenders, 1);
    assert.ok(chatSlot.querySelector("[data-lens-opening-pending]"), "loading surface must show quiet pending placeholder");
    assert.ok(!chatSlot.textContent?.includes("isn't available right now"), "loading surface must not show unavailable message");
    assert.ok(railSlot.querySelector("[data-lens-opening-pending]"), "loading rail pane must show quiet pending placeholder");
    assert.ok(!railSlot.textContent?.includes("isn't available right now"), "loading rail pane must not show unavailable message");

    act(() => {
      registerSurface({
        kind: "chat",
        title: (s) => s.title,
        defaultRegion: "main",
        closePolicy: () => "close-leaf",
        render: () => <div>Arrived during load</div>,
      });
    });

    assert.ok(chatSlot.textContent?.includes("Arrived during load"));
    assert.equal(filesRenders, 1, "already-resolved page must not redraw when another registers during load");

    await act(async () => {
      resolveSync?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.ok(
      railSlot.textContent?.includes("isn't available right now"),
      "pane that never registered must show unavailable message once loading ends",
    );
    assert.equal(filesRenders, 1, "already-resolved page must not redraw when loading ends");

    act(() => {
      registerPaneContribution({
        id: "never-arrives-pane",
        kind: "native",
        title: "Late Rail",
        Render: () => <div>Late rail arrived</div>,
      });
    });
    assert.ok(railSlot.textContent?.includes("Late rail arrived"));

    rendered.unmount();

    // Failure path: if plugins.off_set rejects, loading must still release so missing panes never stay pending forever.
    unregisterPaneContribution("never-arrives-pane");
    const renderedFailure = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <Host />
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    const failRailSlot = renderedFailure.getByTestId("slot-rail");
    assert.ok(failRailSlot.querySelector("[data-lens-opening-pending]"));

    await act(async () => {
      rejectSync?.(new Error("backend offline"));
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.ok(
      failRailSlot.textContent?.includes("isn't available right now"),
      "failed plugins.off_set must release loading so missing panes show unavailable",
    );
    renderedFailure.unmount();
  } finally {
    tellSpy.mockRestore();
    resetRegistryLoading();
    vi.useRealTimers();
    unregisterPaneContribution("never-arrives-pane");
    if (originalChat) registerSurface(originalChat);
    if (originalFiles) registerSurface(originalFiles);
  }
});

test("workbench view registry notifies per-view subscribers on register and unregister", () => {
  let targetCalls = 0;
  let otherCalls = 0;
  const offTarget = subscribeWorkbenchView("late-view", () => {
    targetCalls += 1;
  });
  const offOther = subscribeWorkbenchView("other-view", () => {
    otherCalls += 1;
  });

  try {
    registerWorkbenchView({
      id: "late-view",
      title: "Late View",
      composition: {
        exit: { kind: "deactivate-view", viewId: "late-view" },
      },
    });
    assert.equal(targetCalls, 1);
    assert.equal(otherCalls, 0);

    unregisterWorkbenchView("late-view");
    assert.equal(targetCalls, 2);
    assert.equal(otherCalls, 0);
  } finally {
    offTarget();
    offOther();
    unregisterWorkbenchView("late-view");
  }
});

test("async manifest plugin registration delayed by three seconds keeps quiet placeholder until arrival and releases on failure", async () => {
  vi.useFakeTimers();
  const pluginId = "lens.delayed-manifest-probe";
  const surfaceId = "probe-surface";
  const rawManifest = {
    id: pluginId,
    name: "Delayed Probe",
    version: "0.1.0",
    description: "Delayed manifest test plugin",
    capabilities: [],
    contributes: {
      surfaces: [
        {
          id: surfaceId,
          label: "Probe",
          slot: "main",
          chrome: "main",
          headerInset: "offset",
          listed: false,
        },
      ],
    },
  };
  const promoted = promoteManifest(pluginId, rawManifest);
  assert.ok(promoted.manifest, "test manifest must promote cleanly");

  const originalFiles = getSurfaceContribution("files");
  let filesRenders = 0;

  try {
    registerSurface({
      kind: "files",
      title: (s) => s.title,
      defaultRegion: "right",
      closePolicy: () => "close-leaf",
      render: ({ surface: s }) => {
        filesRenders += 1;
        return <div>{s.title}</div>;
      },
    });

    const missingExtSurface = surface({
      id: "s-delayed-manifest",
      kind: "extension",
      title: "Delayed Probe",
      extensionId: pluginId,
      extensionSurfaceId: surfaceId,
    });
    const filesSurface = surface({ id: "s-ready-files-async", kind: "files", title: "Ready Files" });
    const drawn = createDrawnPages();

    function Host() {
      const engine = useWorkbenchEngine();
      const layout = createDefaultLayout(createIdFactory());
      engine.stores.surfaceState.getState().reconcile(
        {
          ...layout,
          surfaces: {
            [missingExtSurface.id]: missingExtSurface,
            [filesSurface.id]: filesSurface,
          },
        },
        () => null,
      );
      return (
        <div>
          <div data-testid="delayed-ext">{drawn.draw(missingExtSurface.id, [missingExtSurface], () => resolveSurface(missingExtSurface, true))}</div>
          <div data-testid="ready-files">{drawn.draw(filesSurface.id, [filesSurface], () => resolveSurface(filesSurface, false))}</div>
        </div>
      );
    }

    // Start real async manifest registration delayed by 3 seconds (no manual beginRegistryLoading).
    const registrationPromise = registerManifestPluginsAsync(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              manifests: [promoted],
              entries: {
                [pluginId]: async () => ({
                  default: {
                    activate(ctx) {
                      ctx.surfaces.bind(surfaceId, () => <div>Delayed manifest body live</div>);
                    },
                  },
                }),
              },
            });
          }, 3000);
        }),
    );

    const rendered = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <Host />
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    try {
      await act(async () => {
        vi.advanceTimersByTime(1500);
        await Promise.resolve();
      });
      const extNode = rendered.getByTestId("delayed-ext");
      assert.ok(extNode.querySelector("[data-lens-opening-pending]"), "missing extension entry must show pending placeholder at 1.5s");
      assert.ok(!extNode.textContent?.includes("isn't available right now"), "must not flash unavailable during 3s registration delay");
      assert.equal(filesRenders, 1);

      await act(async () => {
        vi.advanceTimersByTime(1500);
        await registrationPromise;
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      assert.ok(extNode.textContent?.includes("Delayed manifest body live"), "registered manifest surface must render automatically after 3s");
      assert.equal(filesRenders, 1, "ready sibling page must not redraw when delayed manifest plugin registers");
    } finally {
      rendered.unmount();
    }

    // Failure path: async loader rejects -> loading releases and genuinely missing entry shows unavailable.
    await unregisterExtension(pluginId);
    let rejectLoader: ((err: Error) => void) | null = null;
    const failedLoad = registerManifestPluginsAsync(
      () =>
        new Promise((_, reject) => {
          rejectLoader = reject;
        }),
    );

    const renderedFail = render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <Host />
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    try {
      const failExtNode = renderedFail.getByTestId("delayed-ext");
      assert.ok(failExtNode.querySelector("[data-lens-opening-pending]"));
      await act(async () => {
        rejectLoader?.(new Error("manifest load failed"));
        await failedLoad.catch(() => undefined);
        await Promise.resolve();
      });
      assert.ok(
        failExtNode.textContent?.includes("isn't available right now"),
        "failed async registration must release loading and show unavailable",
      );
    } finally {
      renderedFail.unmount();
    }
  } finally {
    resetRegistryLoading();
    vi.useRealTimers();
    await unregisterExtension(pluginId);
    __resetPluginActivations();
    if (originalFiles) registerSurface(originalFiles);
  }
});

test("unavailable surface, pane, and extension fallbacks state why they cannot open", () => {
  const originalExt = getSurfaceContribution("extension");
  try {
    unregisterSurface("extension");
    const missingSurface: SurfaceInstance = {
      id: "surf_missing_ext",
      kind: "extension",
      title: "Uninstalled plugin",
      closePolicy: "close-leaf",
      regionAffinity: "right",
      extensionId: "plugin.missing",
      extensionSurfaceId: "panel",
    };
    const surfaceMarkup = renderResolvedSurface(missingSurface);
    assert.ok(surfaceMarkup.includes("isn&#x27;t available right now") || surfaceMarkup.includes("isn't available right now"));
    assert.ok(surfaceMarkup.includes("plugin.missing"));
    assert.ok(surfaceMarkup.includes("panel"));
    assert.ok(surfaceMarkup.includes("not loaded"));
  } finally {
    if (originalExt) registerSurface(originalExt);
  }

  const missingPane: WorkbenchPane = {
    id: "pane_missing",
    kind: "extension",
    slot: "main",
    chrome: "main",
    title: "Missing pane",
    active: true,
    extensionId: "plugin.missing",
    extensionSurfaceId: "drawer",
  };
  const paneMarkup = renderToStaticMarkup(<>{resolvePane(missingPane)}</>);
  assert.ok(paneMarkup.includes("plugin.missing"));
  assert.ok(paneMarkup.includes("drawer"));
  assert.ok(paneMarkup.includes("not loaded"));

  const invalidRefMarkup = renderToStaticMarkup(
    <ExtensionSurface
      surfaceId="not-an-extension-ref"
      params={{}}
      updateParams={() => undefined}
    />,
  );
  assert.ok(invalidRefMarkup.includes("Invalid plugin view reference"));

  const missingExtMarkup = renderToStaticMarkup(
    <ExtensionSurface
      surfaceId="extension:plugin.missing:overview"
      params={{}}
      updateParams={() => undefined}
    />,
  );
  assert.ok(missingExtMarkup.includes("plugin.missing"));
  assert.ok(missingExtMarkup.includes("overview"));
  assert.ok(missingExtMarkup.includes("not loaded"));
});
