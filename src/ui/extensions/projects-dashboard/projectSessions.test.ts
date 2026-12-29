import { describe, expect, it } from "vitest";
import type { SessionMeta } from "@/runtime/types/sessions";
import { recentProjectSessions, sessionDisplayTitle } from "./projectSessions";

describe("project dashboard sessions", () => {
  it("shows the newest non-archived sessions first", () => {
    expect(
      recentProjectSessions(
        [
          session({ id: "old", updated_at: 10 }),
          session({ id: "archived", updated_at: 99, archived_at: 100 }),
          session({ id: "new", updated_at: 30 }),
          session({ id: "middle", updated_at: 20 }),
        ],
        2,
      ).map((item) => item.id),
    ).toEqual(["new", "middle"]);
  });

  it("falls back to a human label instead of the session id for untitled rows", () => {
    expect(sessionDisplayTitle(session({ id: "s1", title: "  " }))).toBe("Session without a title");
  });
});

function session(overrides: Partial<SessionMeta>): SessionMeta {
  return {
    id: "session",
    title: "Session",
    provider: "test",
    scaffolds: [],
    created_at: 0,
    updated_at: 0,
    is_current: false,
    ...overrides,
  };
}
