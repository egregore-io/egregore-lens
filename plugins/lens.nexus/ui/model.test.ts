import { describe, expect, it } from "vitest";
import {
  agentActivityLine,
  filterAndSortMembers,
  groupThreadsByProject,
  harnessKind,
  isLivePresence,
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

describe("isLivePresence", () => {
  it("keeps busy lanes live while excluding disconnected states", () => {
    expect(isLivePresence("online")).toBe(true);
    expect(isLivePresence("busy")).toBe(true);
    expect(isLivePresence("offline")).toBe(false);
    expect(isLivePresence("unknown")).toBe(false);
    expect(isLivePresence(null)).toBe(false);
  });
});

describe("runtimeCapabilities", () => {
  it("prefers the declared capabilities array when present", () => {
    expect(
      runtimeCapabilities({
        transport: "acp",
        harness: "claude",
        capabilities: ["prompt"],
      }),
    ).toEqual(["prompt"]);
  });
  it("infers attach from pty transport until the declared array lands", () => {
    expect(
      runtimeCapabilities({ transport: "pty", harness: "claude" }),
    ).toContain("attach");
    expect(
      runtimeCapabilities({ transport: "acp", harness: "claude" }),
    ).not.toContain("attach");
  });
  it("codex is ALWAYS attachable — its terminal is a hosted `nexus attach` (Earl 2026-07-11)", () => {
    expect(
      runtimeCapabilities({ transport: "codex-appserver", harness: "codex" }),
    ).toContain("attach");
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
      {
        agentId: "a",
        name: "liv",
        sessionId: "s",
        agent: "claude",
        role: null,
        presence: "online",
        currentWork: null,
      },
      {
        agentId: "b",
        name: "atlas",
        sessionId: "e",
        agent: "egregore",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ];
    expect(visibleMembers(members).map((m) => m.name)).toEqual(["liv"]);
  });
});

describe("filterAndSortMembers", () => {
  const members = [
    {
      agentId: "a",
      name: "wren",
      sessionId: "s1",
      agent: "codex",
      role: null,
      presence: "online",
      currentWork: "archive",
    },
    {
      agentId: "b",
      name: "hugo",
      sessionId: "s2",
      agent: "claude",
      role: null,
      presence: "online",
      currentWork: null,
    },
    {
      agentId: "c",
      name: "dean",
      sessionId: "s3",
      agent: "opencode",
      role: null,
      presence: "offline",
      currentWork: "idle",
    },
    {
      agentId: "d",
      name: "atlas",
      sessionId: "s4",
      agent: "egregore",
      role: null,
      presence: "online",
      currentWork: null,
    },
    {
      agentId: "e",
      name: "bianca",
      sessionId: "s5",
      agent: "codex",
      role: null,
      presence: "offline",
      currentWork: null,
    },
    {
      agentId: "f",
      name: "mona",
      sessionId: "s6",
      agent: "codex",
      role: null,
      presence: "busy",
      currentWork: null,
    },
  ];

  it("applies harness and presence filters over visible agents only", () => {
    expect(
      filterAndSortMembers(members, {
        harness: "codex",
        presence: "online",
        sort: "az",
      }).map((member) => member.name),
    ).toEqual(["mona", "wren"]);
  });

  it("sorts live rail rows in both directions", () => {
    expect(
      filterAndSortMembers(members, {
        harness: "all",
        presence: "all",
        sort: "az",
      }).map((member) => member.name),
    ).toEqual(["bianca", "dean", "hugo", "mona", "wren"]);
    expect(
      filterAndSortMembers(members, {
        harness: "all",
        presence: "all",
        sort: "za",
      }).map((member) => member.name),
    ).toEqual(["wren", "mona", "hugo", "dean", "bianca"]);
  });
});

describe("agentActivityLine", () => {
  it("surfaces current work before the fallback state", () => {
    expect(
      agentActivityLine({
        agentId: "a",
        name: "wren",
        sessionId: "s1",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: "building #46",
      }),
    ).toBe("building #46");
  });

  it("does not describe a busy lane as offline", () => {
    expect(
      agentActivityLine({
        agentId: "a",
        name: "wren",
        sessionId: "s1",
        agent: "codex",
        role: null,
        presence: "busy",
        currentWork: null,
      }),
    ).toBe("Busy, no activity reported");
  });
});
