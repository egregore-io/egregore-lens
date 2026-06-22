// @vitest-environment jsdom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
const mockListAgents = vi.fn();
const mockListProfiles = vi.fn();
vi.mock("@/stores/ai/agents", () => ({
  useAgentPort: () => ({
    listAgents: mockListAgents,
    listProfiles: mockListProfiles,
    resolveAgent: vi.fn(),
  }),
}));
vi.mock("@/stores/session/sessionChrome", () => ({
  useSessionChromePort: () => ({
    loadSession: vi.fn(),
  }),
}));
vi.mock("@/lib/useSubscribe", () => ({
  useSubscribe: vi.fn(),
}));
vi.mock("./appPageNavigation", () => ({
  useAppPageNavigation: () => ({ openPage: vi.fn(), to: vi.fn() }),
}));

import { AgentsPage } from "./AgentsPage";

describe("AgentsPage skeleton", () => {
  beforeEach(() => {
    mockListAgents.mockReset();
    mockListProfiles.mockReset();
  });
  afterEach(() => { cleanup(); });

  it("shows skeleton while loading with no agents", () => {
    // loading state: promise that never resolves
    mockListAgents.mockReturnValue(new Promise(() => {}));
    mockListProfiles.mockReturnValue(new Promise(() => {}));
    render(<AgentsPage />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows agents when loaded", async () => {
    mockListAgents.mockResolvedValue({ agents: [{ id: "a1", name: "My Agent", source: "saved", profile_id: "p1", status: "enabled", short_code: "MA", description: "", updated_at: 0 }] });
    mockListProfiles.mockResolvedValue({ profiles: [] });
    const { findByText } = render(<AgentsPage />);
    expect(await findByText("My Agent")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
