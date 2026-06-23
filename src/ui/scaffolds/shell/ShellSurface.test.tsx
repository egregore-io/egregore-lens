// @vitest-environment jsdom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
const mockGetScaffold = vi.fn();
vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPortForSurface: () => ({
    getScaffold: mockGetScaffold,
    invoke: vi.fn(),
    scaffolds: [],
  }),
}));

import { ShellSurface } from "./ShellSurface";

describe("ShellSurface skeleton", () => {
  beforeEach(() => { mockGetScaffold.mockReset(); });
  afterEach(() => { cleanup(); });

  it("shows skeleton while loading with no history", () => {
    mockGetScaffold.mockReturnValue({ status: "loading", state: null });
    render(<ShellSurface />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("does not show skeleton when loaded", () => {
    mockGetScaffold.mockReturnValue({ status: "ready", state: { command_history: [], current_directory: "~" } });
    render(<ShellSurface />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
