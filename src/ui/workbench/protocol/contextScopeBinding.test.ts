import { describe, expect, it } from "vitest";
import {
  contextRefEquals,
  isContextRef,
  isContextScopeBinding,
  resolveContextScopeBinding,
  type ContextScopeBinding,
} from "./contextScopeBinding";

const projectScope = {
  kind: "lens.project",
  id: "proj-1",
  label: "Project One",
};

const sessionA = {
  kind: "egregore.session",
  id: "session-a",
  label: "Session A",
};

describe("ContextScopeBinding", () => {
  it("accepts opaque provider-owned ref kinds without enumerating them", () => {
    expect(
      isContextRef({
        kind: "lens.plugins.nexus.agent",
        id: "inspector",
        label: "inspector",
      }),
    ).toBe(true);
  });

  it("rejects non-durable data anywhere in the binding", () => {
    expect(
      isContextScopeBinding({
        mode: "fixed",
        target: {
          kind: "egregore.session",
          id: "s1",
          metadata: { live: () => "not durable" },
        },
      }),
    ).toBe(false);
  });

  it("rejects session id stored as a scope field", () => {
    expect(
      isContextScopeBinding({
        mode: "scope",
        scope: {
          kind: "lens.project",
          id: "proj-1",
          sessionId: "session-a",
        },
      }),
    ).toBe(false);
  });

  it("compares refs by kind and id only", () => {
    expect(
      contextRefEquals(
        { kind: "lens.project", id: "proj-1", label: "A" },
        { kind: "lens.project", id: "proj-1", label: "B" },
      ),
    ).toBe(true);
  });

  it("resolves fixed binding to its target", () => {
    const binding: ContextScopeBinding = { mode: "fixed", target: sessionA };
    expect(resolveContextScopeBinding(binding, {})).toEqual(sessionA);
  });

  it("resolves scope binding through the main active chat only when scope matches", () => {
    const binding: ContextScopeBinding = {
      mode: "scope",
      scope: projectScope,
      accepts: ["egregore.session"],
    };

    expect(
      resolveContextScopeBinding(binding, {
        activeMainSurface: {
          surfaceId: "main-chat",
          contextScopeBinding: { mode: "scope", scope: projectScope },
          sessionRef: sessionA,
        },
      }),
    ).toEqual(sessionA);
  });

  it("returns null for a scope binding when the main active chat is outside the scope", () => {
    const binding: ContextScopeBinding = { mode: "scope", scope: projectScope };

    expect(
      resolveContextScopeBinding(binding, {
        activeMainSurface: {
          surfaceId: "main-chat",
          contextScopeBinding: {
            mode: "scope",
            scope: { kind: "lens.project", id: "proj-2" },
          },
          sessionRef: sessionA,
        },
      }),
    ).toBeNull();
  });

  it("returns null for a scope binding when there is no main active session", () => {
    const binding: ContextScopeBinding = { mode: "scope", scope: projectScope };
    expect(resolveContextScopeBinding(binding, {})).toBeNull();
  });
});
