// @vitest-environment jsdom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
const mockGetScaffold = vi.fn();
const mockInvoke = vi.fn();
vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPortForSurface: () => ({
    getScaffold: mockGetScaffold,
    invoke: mockInvoke,
    scaffolds: [],
  }),
}));
vi.mock("@/stores/workbench/notes", () => ({
  useNoteOpenRequest: () => null,
  consumeNoteOpenRequest: () => false,
}));
vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));

import { InternalNotesSurface } from "./InternalNotesSurface";

describe("InternalNotesSurface skeleton", () => {
  beforeEach(() => { mockGetScaffold.mockReset(); });
  afterEach(() => { cleanup(); });

  it("shows skeleton while loading with no notes", () => {
    mockGetScaffold.mockReturnValue({ status: "loading", state: null });
    render(<InternalNotesSurface />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows empty state when ready with no notes", () => {
    mockGetScaffold.mockReturnValue({ status: "ready", state: { notes: [], utilization: 0 } });
    render(<InternalNotesSurface />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(/No notes yet/)).toBeTruthy();
  });
});
