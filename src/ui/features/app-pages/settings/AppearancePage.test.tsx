// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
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
