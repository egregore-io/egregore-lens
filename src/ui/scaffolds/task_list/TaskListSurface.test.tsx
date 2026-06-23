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

import { TaskListCard } from "./TaskListSurface";

describe("TaskListCard skeleton", () => {
  beforeEach(() => { mockGetScaffold.mockReset(); });
  afterEach(() => { cleanup(); });

  it("shows skeleton while loading with no tasks", () => {
    mockGetScaffold.mockReturnValue({ status: "loading", state: null });
    render(<TaskListCard />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows empty state when ready with no tasks", () => {
    mockGetScaffold.mockReturnValue({ status: "ready", state: { tasks: [] } });
    render(<TaskListCard />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText(/No progress items yet/)).toBeTruthy();
  });

  it("shows tasks when loaded", () => {
    mockGetScaffold.mockReturnValue({
      status: "ready",
      state: { tasks: [{ id: "t1", content: "My task", status: "pending", description: "" }] },
    });
    render(<TaskListCard />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("My task")).toBeTruthy();
  });
});
