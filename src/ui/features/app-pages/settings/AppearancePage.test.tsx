// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { replayOpening } from "@/ui/workbench/surfaces/firstChatIntro";
import { SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { AppearancePage } from "./AppearancePage";

const { logInteractionMock, toastMock, updateAppearanceMock, replaceAppearanceMock, themeLoader } = vi.hoisted(() => ({
  logInteractionMock: vi.fn(),
  toastMock: vi.fn(),
  updateAppearanceMock: vi.fn(),
  replaceAppearanceMock: vi.fn(),
  themeLoader: {
    activeThemeId: null,
    enabledSnippets: [],
    presets: [],
    error: "",
    openFolder: vi.fn(),
    reload: vi.fn(async () => undefined),
    root: "",
    selectTheme: vi.fn(),
    snippets: [],
    themes: [],
    toggleSnippet: vi.fn(),
  },
}));

vi.mock("@/ui/workbench/surfaces/firstChatIntro", () => ({ replayOpening: vi.fn() }));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

vi.mock("@/stores/workbench/appChrome", () => ({
  useSettings: () => ({
    appearance: DEFAULT_APPEARANCE,
    replaceAppearance: replaceAppearanceMock,
    updateAppearance: updateAppearanceMock,
  }),
  useThemeLoader: () => themeLoader,
}));

describe("AppearancePage silent-failure surfacing", () => {
  afterEach(cleanup);
  beforeEach(() => {
    toastMock.mockReset();
    logInteractionMock.mockReset();
    updateAppearanceMock.mockReset();
    replaceAppearanceMock.mockReset();
    themeLoader.reload.mockClear();
    themeLoader.selectTheme.mockClear();
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(),
      },
    });
  });

  it("replays from Layout and follows the system motion preference", () => {
    const motion = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal("matchMedia", () => motion);
    try {
      render(<AppearancePage />);
      const replay = screen.getByRole("button", { name: "Play the opening again" });
      expect(replay.closest("[data-settings-row]")?.getAttribute("data-settings-row")).toBe("play-the-opening-again");
      fireEvent.click(replay);
      expect(replayOpening).toHaveBeenCalledTimes(1);

      motion.matches = true;
      act(() => { motion.dispatchEvent(new Event("change")); });
      expect(replay.hasAttribute("disabled")).toBe(true);
      fireEvent.click(replay);
      expect(replayOpening).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Turn off reduced motion/)).toBeTruthy();
      motion.matches = false;
      act(() => { motion.dispatchEvent(new Event("change")); });
      expect(replay.hasAttribute("disabled")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("selects Deco through the shared theme loader and returns to Void", () => {
    render(<AppearancePage />);
    fireEvent.click(screen.getByTestId("identity-deco"));
    expect(themeLoader.selectTheme).toHaveBeenLastCalledWith("obsidian-deco");
    fireEvent.click(screen.getByTestId("identity-void"));
    expect(themeLoader.selectTheme).toHaveBeenLastCalledWith(null);
  });

  it("surfaces clipboard-copy failures instead of dropping them", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard locked"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    render(<AppearancePage />);

    fireEvent.click(screen.getByRole("button", { name: /copy theme/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not copy theme. clipboard locked",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "settings.appearance",
      "copy-theme:error",
      expect.objectContaining({ error: "Error: clipboard locked" }),
    );
  });

  it("renders the live miniature Workbench preview, Density toggle, typography presets, and Reset defaults", () => {
    render(<AppearancePage />);

    const preview = screen.getByTestId("appearance-workbench-preview");
    expect(preview.getAttribute("data-surface")).toBe("glass");
    expect(preview.getAttribute("data-density")).toBe("comfortable");

    fireEvent.click(screen.getByTestId("appearance-density-compact"));
    expect(updateAppearanceMock).toHaveBeenCalledWith({ density: "compact" });

    fireEvent.click(screen.getByRole("button", { name: "Typography" }));
    fireEvent.click(screen.getByTestId("appearance-font-size-small"));
    expect(updateAppearanceMock).toHaveBeenCalledWith({ uiFontSize: 14 });

    fireEvent.click(screen.getByTestId("appearance-chat-width-narrow"));
    expect(updateAppearanceMock).toHaveBeenCalledWith({ chatWidth: 42 });

    fireEvent.click(screen.getByTestId("appearance-reset"));
    expect(replaceAppearanceMock).toHaveBeenCalledWith(
      expect.objectContaining({ surface: "glass", density: "comfortable" }),
    );
  });

  it("offers how much a chat shows only where the theme has the choice", () => {
    render(<AppearancePage />);
    expect(screen.queryByRole("group", { name: "Chat" })).toBeNull();
    cleanup();
    document.documentElement.dataset.lensTheme = "obsidian-deco";
    try {
      render(<AppearancePage />);
      expect((screen.getByRole("radio", { name: /^Sleek/ }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole("radio", { name: /^Detailed/ }));
      expect(updateAppearanceMock).toHaveBeenCalledWith({ chatDetail: "detailed" });
    } finally {
      delete document.documentElement.dataset.lensTheme;
    }
  });

  it("compares without writing until Apply, including wraparound", () => {
    render(<AppearancePage />);
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    click("Preview Obsidian Void");
    click("Previous theme");
    click("Next theme");
    click("Next theme");
    expect(themeLoader.selectTheme).not.toHaveBeenCalled();
    click("Apply theme");
    expect(themeLoader.selectTheme).toHaveBeenCalledWith("obsidian-starlight");
    expect(themeLoader.selectTheme).toHaveBeenCalledTimes(1);
  });
});

describe("Appearance in the quiet look", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const show = (sectionId: string) => render(
    <SettingsLookContext.Provider value={{ rows: {} }}><AppearancePage sectionId={sectionId} /></SettingsLookContext.Provider>,
  );

  it("turns the opening and the moving backgrounds off one by one", () => {
    show("layout");
    fireEvent.click(screen.getByRole("switch", { name: "Opening animation" }));
    expect(updateAppearanceMock).toHaveBeenLastCalledWith({ openingAnimation: false });
    fireEvent.click(screen.getByRole("switch", { name: "Moving backgrounds" }));
    expect(updateAppearanceMock).toHaveBeenLastCalledWith({ movingBackgrounds: false });
    expect(screen.queryByText(/asks for less motion/)).toBeNull();
  });

  it("says in one line that the computer asks for less motion", () => {
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
    show("layout");
    expect(screen.getByText(/asks for less motion/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Play the opening again" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("has one button for a choice of two and one row for a size", () => {
    show("layout");
    fireEvent.click(screen.getByRole("button", { name: /^Surface finish: Glass/ }));
    expect(updateAppearanceMock).toHaveBeenLastCalledWith({ surface: "matte" });
    cleanup();
    show("typography");
    fireEvent.click(screen.getByRole("button", { name: "UI font size: more" }));
    expect(updateAppearanceMock).toHaveBeenLastCalledWith({ uiFontSize: 18 });
  });
});
