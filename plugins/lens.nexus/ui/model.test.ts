import { describe, expect, it } from "vitest";
import {
  agentActivityLine,
  filterAndSortMembers,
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

describe("filterAndSortMembers", () => {
  const members = [
    { agentId: "a", name: "warden", sessionId: "s1", agent: "codex",
      role: null, presence: "online", currentWork: "archive" },
    { agentId: "b", name: "harbor", sessionId: "s2", agent: "claude",
      role: null, presence: "online", currentWork: null },
    { agentId: "c", name: "dean", sessionId: "s3", agent: "opencode",
      role: null, presence: "offline", currentWork: "idle" },
    { agentId: "d", name: "atlas", sessionId: "s4", agent: "egregore",
      role: null, presence: "online", currentWork: null },
    { agentId: "e", name: "bianca", sessionId: "s5", agent: "codex",
      role: null, presence: "offline", currentWork: null },
  ];

  it("applies harness and presence filters over visible agents only", () => {
    expect(
      filterAndSortMembers(members, {
        harness: "codex",
        presence: "online",
        sort: "az",
      }).map((member) => member.name),
    ).toEqual(["warden"]);
  });

  it("sorts live rail rows in both directions", () => {
    expect(
      filterAndSortMembers(members, {
        harness: "all",
        presence: "all",
        sort: "az",
      }).map((member) => member.name),
    ).toEqual(["bianca", "dean", "harbor", "warden"]);
    expect(
      filterAndSortMembers(members, {
        harness: "all",
        presence: "all",
        sort: "za",
      }).map((member) => member.name),
    ).toEqual(["warden", "harbor", "dean", "bianca"]);
  });
});

describe("agentActivityLine", () => {
  it("surfaces current work before the fallback state", () => {
    expect(
      agentActivityLine({
        agentId: "a",
        name: "warden",
        sessionId: "s1",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: "building #46",
      }),
    ).toBe("building #46");
  });
});
