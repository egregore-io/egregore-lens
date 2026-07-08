import { describe, expect, it } from "vitest";
import { resolveScaffoldContextSessionIds } from "./scaffoldPortAdapter";

const fixedSession = {
  mode: "fixed" as const,
  target: { kind: "egregore.session", id: "bound-session" },
};

const projectScope = {
  mode: "scope" as const,
  scope: { kind: "lens.project", id: "project-a" },
  accepts: ["egregore.session"],
};

describe("useScaffoldPort contextScopeBinding", () => {
  it("uses fixed context instead of ambient current session", () => {
    expect(
      resolveScaffoldContextSessionIds({
        associations: [],
        contextScopeBinding: fixedSession,
        contextScopeSnapshot: {},
      }),
    ).toEqual(["bound-session"]);
  });

  it("resolves scope context through active main chat when scope matches", () => {
    expect(
      resolveScaffoldContextSessionIds({
        associations: [],
        contextScopeBinding: projectScope,
        contextScopeSnapshot: {
          activeMainSurface: {
            surfaceId: "main",
            contextScopeBinding: {
              mode: "scope",
              scope: { kind: "lens.project", id: "project-a" },
            },
            sessionRef: { kind: "egregore.session", id: "session-a" },
          },
        },
      }),
    ).toEqual(["session-a"]);
  });

  it("returns no sessions for unmatched scope instead of ambient fallback", () => {
    expect(
      resolveScaffoldContextSessionIds({
        associations: [],
        contextScopeBinding: projectScope,
        contextScopeSnapshot: {
          activeMainSurface: {
            surfaceId: "main",
            contextScopeBinding: {
              mode: "scope",
              scope: { kind: "lens.project", id: "project-b" },
            },
            sessionRef: { kind: "egregore.session", id: "session-b" },
          },
        },
      }),
    ).toEqual([]);
  });

  it("returns no sessions with no binding instead of ambient fallback", () => {
    expect(
      resolveScaffoldContextSessionIds({
        associations: [],
        contextScopeSnapshot: {},
      }),
    ).toEqual([]);
  });
});
