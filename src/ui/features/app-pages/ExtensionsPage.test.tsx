// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ExtensionsPage } from "./ExtensionsPage";

const mocks = vi.hoisted(() => ({ setSection: vi.fn(), navigate: vi.fn() }));
vi.mock("@/stores/extensions", () => ({ listBundledExtensions: () => [] }));
vi.mock("@/stores/workbench/appChrome", () => ({ useSettings: () => ({ setSection: mocks.setSection }) }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({ useNavigation: () => ({ to: mocks.navigate }) }));

describe("Extensions plugin access entry", () => {
  it("opens the native Plugins settings contribution through workbench navigation", () => {
    render(<ExtensionsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Manage plugin access" }));
    expect(mocks.setSection).toHaveBeenCalledWith("plugins");
    expect(mocks.navigate).toHaveBeenCalledWith({ kind: "takeover", viewDefId: "settings", params: {} });
  });
});
