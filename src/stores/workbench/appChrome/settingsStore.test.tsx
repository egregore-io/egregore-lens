// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, waitFor } from "@testing-library/react";
import { SettingsProvider, useSettings } from "./settingsStore";
import { readThemingRecord } from "@/lib/themingStore";

const runtime = vi.hoisted(() => ({
  themes: { readThemeLook: async (id: string | null) => ({ themes: id ? [{ id, said: null, css: `/* ${id} */` }] : [], palette: null }), readSnippetCss: async () => "" },
}));
vi.mock("@/runtime", () => ({ useLensRuntime: () => runtime }));

function makeInMemoryCoreSettingsBridge() {
  const settings: Record<string, unknown> = {
    themeId: "obsidian-deco",
    themeMode: "dark",
    accent: "#6366f1",
    surface: "glass",
    density: "comfortable",
    contrast: 50,
    uiFont: "Inter",
    codeFont: "JetBrains Mono",
    uiFontSize: 14,
    codeFontSize: 13,
    translucentSidebar: true,
    chatWidth: 800,
    chatDetail: "sleek",
    openingAnimation: true,
    movingBackgrounds: true,
  };
  let lookFingerprint: string | null = null;
  let failLookCall = false;
  const watchers = new Set<() => void>();

  return {
    settings,
    setFailLookCall(v: boolean) {
      failLookCall = v;
    },
    bridge: {
      call: async (method: string, args: unknown[]) => {
        if (method === "takeoverWindowLook") {
          if (failLookCall) return { ok: false, kind: "unavailable", message: "bridge offline" };
          const payload = (args[0] ?? {}) as { themeId?: string | null; appearance?: Record<string, unknown> };
          const fp = JSON.stringify(payload);
          if (lookFingerprint === fp) {
            return { ok: true, value: { kind: "look", status: "unchanged", importedCount: 0 } };
          }
          lookFingerprint = fp;
          if (payload.themeId !== undefined) settings.themeId = payload.themeId;
          if (payload.appearance) Object.assign(settings, payload.appearance);
          return { ok: true, value: { kind: "look", status: "imported", importedCount: 1 } };
        }
        if (method === "getEffectiveSettings") {
          return { ok: true, value: { settings: { ...settings } } };
        }
        if (method === "patchGlobalSettings") {
          Object.assign(settings, (args[0] ?? {}) as Record<string, unknown>);
          for (const fn of watchers) fn();
          return { ok: true, value: { settings: { ...settings } } };
        }
        return { ok: false, kind: "unsupported", message: method };
      },
      watch: (_scope: unknown, listener: () => void) => {
        watchers.add(listener);
        return () => watchers.delete(listener);
      },
    },
  };
}

let captured: ReturnType<typeof useSettings> | null = null;
function Probe() {
  captured = useSettings();
  return null;
}

describe("SettingsProvider one-takeover window look", () => {
  beforeEach(() => {
    window.localStorage.clear();
    captured = null;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
  });

  afterEach(() => {
    delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  });

  it("takes over localStorage look on Start 1, core wins on Start 2/3, and bridge failure never overwrites localStorage with defaults", async () => {
    window.localStorage.setItem(
      "lens.theming.v1",
      JSON.stringify({
        themeId: "obsidian-deco",
        snippets: ["compact-rail"],
        appearance: {
          themeMode: "dark",
          accent: "#e5a93b",
          surface: "matte",
          density: "compact",
          contrast: 65,
          uiFont: "Inter",
          codeFont: "JetBrains Mono",
          uiFontSize: 15,
          codeFontSize: 14,
          translucentSidebar: false,
          chatWidth: 920,
          chatDetail: "detailed",
          openingAnimation: false,
          movingBackgrounds: false,
        },
      }),
    );
    window.localStorage.setItem("lens.rail.pinned", JSON.stringify(["proj_a", "agent_b"]));

    const mem = makeInMemoryCoreSettingsBridge();

    // Bridge call failure: localStorage look must NOT be overwritten with defaults
    mem.setFailLookCall(true);
    (window as unknown as { lensElectron: unknown }).lensElectron = { coreSettings: mem.bridge };
    const rFail = render(
      <SettingsProvider>
        <Probe />
      </SettingsProvider>,
    );
    await act(async () => {});
    expect(captured?.appearance.accent).toBe("#e5a93b");
    expect(captured?.appearance.uiFontSize).toBe(15);
    rFail.unmount();

    // Start 1 with healthy bridge: takes over localStorage look once
    mem.setFailLookCall(false);
    const firstRender = render(
      <SettingsProvider>
        <Probe />
      </SettingsProvider>,
    );
    await waitFor(() => {
      expect(mem.settings.accent).toBe("#e5a93b");
      expect(mem.settings.uiFontSize).toBe(15);
      expect(mem.settings.density).toBe("compact");
    });
    expect(readThemingRecord().themeId).toBe("obsidian-deco");
    expect(readThemingRecord().snippets).toEqual(["compact-rail"]);
    expect(window.localStorage.getItem("lens.rail.pinned")).toBe(JSON.stringify(["proj_a", "agent_b"]));
    firstRender.unmount();

    // Start 2: core wins — user updates accent & font size in core
    await mem.bridge.call("patchGlobalSettings", [{ accent: "#22c55e", uiFontSize: 16 }]);
    const secondRender = render(
      <SettingsProvider>
        <Probe />
      </SettingsProvider>,
    );
    await waitFor(() => {
      expect(captured?.appearance.accent).toBe("#22c55e");
      expect(captured?.appearance.uiFontSize).toBe(16);
    });
    secondRender.unmount();

    // Start 3: changed core settings survive
    const thirdRender = render(
      <SettingsProvider>
        <Probe />
      </SettingsProvider>,
    );
    await waitFor(() => {
      expect(captured?.appearance.accent).toBe("#22c55e");
      expect(captured?.appearance.uiFontSize).toBe(16);
      expect(captured?.appearance.density).toBe("compact");
    });
    expect(readThemingRecord().themeId).toBe("obsidian-deco");
    await act(async () => {
      thirdRender.unmount();
    });
  });
});
