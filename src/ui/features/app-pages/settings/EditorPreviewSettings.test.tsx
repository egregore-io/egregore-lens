// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const flavor = vi.hoisted(() => ({ preview: true }));
vi.mock("@/ui/features/editor/vimSettings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/ui/features/editor/vimSettings")>();
  return {
    ...original,
    get PREVIEW_BUILD() {
      return flavor.preview;
    },
  };
});

// The real provider needs the Lens runtime; a local state holder stands in
// for useSettings so the real page and switches are exercised.
vi.mock("@/stores/workbench/appChrome", async () => {
  const React = await import("react");
  const { DEFAULT_EXPERIMENTAL_SETTINGS } = await import("@/stores/workbench/appChrome/experimentalSettings");
  return {
    useSettings: () => {
      const [experimental, setExperimental] = React.useState(DEFAULT_EXPERIMENTAL_SETTINGS);
      return {
        experimental,
        updateExperimental: (patch: Partial<typeof DEFAULT_EXPERIMENTAL_SETTINGS>) =>
          setExperimental((current) => ({ ...current, ...patch })),
      };
    },
  };
});

import { ExperimentalPage } from "./SettingsPanels";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  flavor.preview = true;
});

const page = () => render(<ExperimentalPage />);

describe("editor settings", () => {
  it("a preview build offers Vim keys enabled independently of editor preview", () => {
    page();
    const preview = screen.getByRole("switch", { name: "Editor preview features" });
    const vim = screen.getByRole("switch", { name: "Vim keys in the editor" });
    expect(preview.getAttribute("aria-checked")).toBe("false");
    expect(vim.getAttribute("aria-checked")).toBe("false");
    expect((vim as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(vim);
    expect(screen.getByRole("switch", { name: "Vim keys in the editor" }).getAttribute("aria-checked")).toBe("true");
  });

  it("a release build hides editor preview but keeps Vim keys in the editor available and enabled", () => {
    flavor.preview = false;
    page();
    expect(screen.queryByRole("switch", { name: "Editor preview features" })).toBeNull();
    const vim = screen.getByRole("switch", { name: "Vim keys in the editor" });
    expect(vim.getAttribute("aria-checked")).toBe("false");
    expect((vim as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(vim);
    expect(screen.getByRole("switch", { name: "Vim keys in the editor" }).getAttribute("aria-checked")).toBe("true");
  });
});
