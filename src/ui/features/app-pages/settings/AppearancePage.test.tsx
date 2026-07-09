// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { AppearancePage } from "./AppearancePage";

const { logInteractionMock, toastMock, themeLoader } = vi.hoisted(() => ({
  logInteractionMock: vi.fn(),
  toastMock: vi.fn(),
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
    replaceAppearance: vi.fn(),
    updateAppearance: vi.fn(),
  }),
  useThemeLoader: () => themeLoader,
}));

describe("AppearancePage silent-failure surfacing", () => {
  beforeEach(() => {
    toastMock.mockReset();
    logInteractionMock.mockReset();
    themeLoader.reload.mockClear();
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn(),
      },
    });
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
});
