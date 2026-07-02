import { describe, expect, it } from "vitest";
import type { SessionMeta } from "@/ports";
import { filterSessionSearchResults } from "./sessionSearch";

function session(overrides: Partial<SessionMeta>): SessionMeta {
  return {
    id: "s-default",
    title: "Untitled",
    provider: "opencode-go:deepseek-v4-pro",
    scaffolds: [],
    created_at: 0,
    updated_at: 0,
    is_current: false,
    ...overrides,
  };
}

describe("filterSessionSearchResults", () => {
  const sessions = [
    session({
      id: "alpha-123",
      title: "Profile routing plan",
      provider: "opencode-go:deepseek-v4-pro",
      profile_name: "DS Pro Streaming",
      project_id: "egregore-lens",
    }),
    session({
      id: "beta-456",
      title: "Archived notification check",
      provider: "anthropic:claude-sonnet",
      agent_name: "main",
      archived_at: 100,
    }),
  ];

  it("matches title, id, provider, profile, project, and agent metadata", () => {
    expect(filterSessionSearchResults(sessions, "routing")).toEqual([sessions[0]]);
    expect(filterSessionSearchResults(sessions, "alpha-123")).toEqual([sessions[0]]);
    expect(filterSessionSearchResults(sessions, "deepseek")).toEqual([sessions[0]]);
    expect(filterSessionSearchResults(sessions, "DS Pro")).toEqual([sessions[0]]);
    expect(filterSessionSearchResults(sessions, "egregore-lens")).toEqual([sessions[0]]);
    expect(filterSessionSearchResults(sessions, "main")).toEqual([sessions[1]]);
  });

  it("keeps archived sessions searchable for all-conversation search", () => {
    expect(filterSessionSearchResults(sessions, "archived")).toEqual([sessions[1]]);
  });

  it("returns recent sessions when query is empty", () => {
    expect(filterSessionSearchResults(sessions, "")).toEqual(sessions);
  });
});
