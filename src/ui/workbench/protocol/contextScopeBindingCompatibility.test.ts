import { describe, expect, it } from "vitest";
import { surfaceToPane } from "../surfaces/surfacePaneBridge";
import { assertContextScopeCompatible } from "./contextScopeBinding";
import type { SurfaceInstance } from "./tiling";

describe("assertContextScopeCompatible", () => {
  it("passes when fixed context and chatBinding subject agree", () => {
    expect(() =>
      assertContextScopeCompatible({
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "session-a" },
        },
        chatBinding: {
          resolverId: "egregore.session",
          target: { sessionId: "session-a" },
          bindingRef: {
            subject: { kind: "egregore.session", id: "session-a" },
          },
        },
      }),
    ).not.toThrow();
  });

  it("throws when fixed context conflicts with chatBinding subject", () => {
    expect(() =>
      assertContextScopeCompatible({
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "session-a" },
        },
        chatBinding: {
          resolverId: "egregore.session",
          target: { sessionId: "session-b" },
          bindingRef: {
            subject: { kind: "egregore.session", id: "session-b" },
          },
        },
      }),
    ).toThrow(/contextScopeBinding.*chatBinding/);
  });

  it("throws when scope context conflicts with PaneContextBinding scope", () => {
    expect(() =>
      assertContextScopeCompatible({
        contextScopeBinding: {
          mode: "scope",
          scope: { kind: "lens.project", id: "project-a" },
        },
        paneContextBinding: {
          subject: { kind: "lens.settings.section", id: "files" },
          scope: { kind: "lens.project", id: "project-b" },
        },
      }),
    ).toThrow(/contextScopeBinding.*paneContextBinding/);
  });

  it("throws when fixed context conflicts with a session association", () => {
    expect(() =>
      assertContextScopeCompatible({
        contextScopeBinding: {
          mode: "fixed",
          target: { kind: "egregore.session", id: "session-a" },
        },
        associations: [
          { type: "session", sessionId: "session-b", role: "primary" },
        ],
      }),
    ).toThrow(/contextScopeBinding.*association/);
  });

  it("does not treat non-overlapping kinds as conflicts", () => {
    expect(() =>
      assertContextScopeCompatible({
        contextScopeBinding: {
          mode: "scope",
          scope: { kind: "lens.project", id: "project-a" },
        },
        chatBinding: {
          resolverId: "lens.nexus.conversation",
          target: { mode: "thread", target: "egregore-lens" },
          bindingRef: {
            subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" },
          },
        },
      }),
    ).not.toThrow();
  });

  it("surfaceToPane fails loud before render on incompatible persisted fields", () => {
    const surface: SurfaceInstance = {
      id: "surface-a",
      kind: "chat",
      title: "Bad",
      closePolicy: "close-leaf",
      regionAffinity: "right",
      contextScopeBinding: {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-a" },
      },
      chatBinding: {
        resolverId: "egregore.session",
        target: { sessionId: "session-b" },
        bindingRef: {
          subject: { kind: "egregore.session", id: "session-b" },
        },
      },
    };

    expect(() => surfaceToPane(surface, true)).toThrow(/contextScopeBinding/);
  });
});
