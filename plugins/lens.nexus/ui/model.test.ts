import { describe, expect, it } from "vitest";
import {
  groupThreadsByProject,
  harnessKind,
  runtimeCapabilities,
  visibleMembers,
} from "./model";

describe("harnessKind", () => {
  it("passes known kinds through and maps unknown to other", () => {
    expect(harnessKind("claude")).toBe("claude");
    expect(harnessKind("codex")).toBe("codex");
    expect(harnessKind("some-future-harness")).toBe("other");
    expect(harnessKind(null)).toBe("other");
  });
});

describe("runtimeCapabilities", () => {
  it("prefers the declared capabilities array when present", () => {
    expect(
      runtimeCapabilities({ transport: "acp", capabilities: ["prompt"] }),
    ).toEqual(["prompt"]);
  });
  it("infers attach from pty transport until the declared array lands", () => {
    expect(runtimeCapabilities({ transport: "pty" })).toContain("attach");
    expect(runtimeCapabilities({ transport: "acp" })).not.toContain("attach");
    expect(runtimeCapabilities({ transport: "codex-appserver" })).not.toContain(
      "attach",
    );
  });
});

describe("groupThreadsByProject", () => {
  it("groups by linked project with global fallback", () => {
    const threads = [
      { name: "egregore-lens execs", members: [], lastAt: null },
      { name: "Team Leaders", members: [], lastAt: null },
    ];
    const groups = groupThreadsByProject(threads, (name) =>
      name.startsWith("egregore") ? "Egregore" : null,
    );
    expect([...groups.keys()]).toEqual(["Egregore", "global"]);
    expect(groups.get("global")![0].name).toBe("Team Leaders");
  });
});

describe("visibleMembers", () => {
  it("never shows internal egregore agents (locked rule)", () => {
    const members = [
      { agentId: "a", name: "liv", sessionId: "s", agent: "claude",
        role: null, presence: "online", currentWork: null },
      { agentId: "b", name: "atlas", sessionId: "e", agent: "egregore",
        role: null, presence: "online", currentWork: null },
    ];
    expect(visibleMembers(members).map((m) => m.name)).toEqual(["liv"]);
  });
});
