import { beforeEach, describe, expect, it } from "vitest";
import type { ChatPaneBinding } from "./chatPaneBinding";
import {
  clearPanePickerContributionsForTest,
  isPanePickerEligible,
  listPanePickerContributions,
  panePickerOpenInput,
  registerPanePickerContribution,
} from "./panePickerContribution";
import type { PaneContextSnapshot } from "./paneContextBinding";

describe("pane picker contributions", () => {
  beforeEach(() => clearPanePickerContributionsForTest());

  it("registers and lists durable pane picker contributions", () => {
    registerPanePickerContribution({
      id: "core.files",
      owner: "core",
      title: "Files",
      description: "Browse project files",
      icon: "FileDiff",
      category: "core",
      open: { surfaceId: "explorer", defaultRegion: "right" },
    });

    expect(listPanePickerContributions()).toEqual([
      expect.objectContaining({
        id: "core.files",
        owner: "core",
        title: "Files",
      }),
    ]);
  });

  it("fails loud on duplicate contribution ids", () => {
    registerPanePickerContribution({
      id: "core.files",
      owner: "core",
      title: "Files",
      open: { surfaceId: "explorer" },
    });

    expect(() =>
      registerPanePickerContribution({
        id: "core.files",
        owner: "core",
        title: "Files again",
        open: { surfaceId: "explorer" },
      }),
    ).toThrow(/already registered/i);
  });

  it("converts contribution open specs to SurfaceOpenInput", () => {
    const contribution = registerPanePickerContribution({
      id: "core.side-chat",
      owner: "core",
      title: "Side chat",
      open: {
        surfaceId: "chat",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "picker" },
      },
    });

    expect(panePickerOpenInput(contribution)).toMatchObject({
      kind: "chat",
      title: "Side chat",
      regionAffinity: "right",
      placement: "tab",
      params: { source: "picker" },
    });
  });

  it("converts plugin-owned contributions to extension surface open inputs", () => {
    const contribution = registerPanePickerContribution({
      id: "plugin:lens.testnexus:pane",
      owner: "plugin:lens.testnexus",
      title: "Plugin pane",
      open: {
        surfaceId: "pane",
        defaultRegion: "right",
        defaultPlacement: "tab",
        params: { source: "plugin" },
      },
    });

    expect(panePickerOpenInput(contribution)).toMatchObject({
      kind: "extension",
      extensionId: "lens.testnexus",
      extensionSurfaceId: "pane",
      title: "Plugin pane",
      regionAffinity: "right",
      placement: "tab",
      params: { source: "plugin" },
    });
  });

  it("rejects non-durable params and chat bindings before registration", () => {
    expect(() =>
      registerPanePickerContribution({
        id: "core.bad-params",
        owner: "core",
        title: "Bad params",
        open: {
          surfaceId: "chat",
          params: { when: new Date() },
        },
      }),
    ).toThrow(/durable/i);

    const badBinding = {
      resolverId: "egregore.session",
      target: { sessionId: "s_1", dropped: undefined },
    } as unknown as ChatPaneBinding;

    expect(() =>
      registerPanePickerContribution({
        id: "core.bad-binding",
        owner: "core",
        title: "Bad binding",
        open: {
          surfaceId: "chat",
          chatBinding: badBinding,
        },
      }),
    ).toThrow(/chatBinding/i);
  });
});

describe("pane picker context (C16 T9)", () => {
  beforeEach(() => clearPanePickerContributionsForTest());

  const snapWith: PaneContextSnapshot = {
    sourcePaneId: "pane-1",
    paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } },
  };
  const snapNone: PaneContextSnapshot = { sourcePaneId: "pane-2" };

  it("isPanePickerEligible: true when no requiresContext; matches/absent context", () => {
    const c = registerPanePickerContribution({ id: "core.x", owner: "core", title: "X", open: { surfaceId: "explorer" } });
    expect(isPanePickerEligible(c, snapNone)).toBe(true);
    expect(isPanePickerEligible(c, snapWith)).toBe(true);
  });

  it("isPanePickerEligible: honours requiresContext against the snapshot", () => {
    const c = registerPanePickerContribution({
      id: "core.threaded",
      owner: "core",
      title: "Threaded",
      requiresContext: { subjectKinds: ["lens.thread"] },
      open: { surfaceId: "chat" },
    });
    expect(isPanePickerEligible(c, snapWith)).toBe(true);
    expect(isPanePickerEligible(c, snapNone)).toBe(false);
  });

  it("panePickerOpenInput materializes {source:active} from the snapshot into the open input", () => {
    const c = registerPanePickerContribution({
      id: "core.threaded2",
      owner: "core",
      title: "Threaded2",
      requiresContext: { subjectKinds: ["lens.thread"] },
      open: { surfaceId: "chat", paneContext: { source: "active" } },
    });
    const input = panePickerOpenInput(c, snapWith);
    expect(input.paneContextBinding).toEqual({ subject: { kind: "lens.thread", id: "t1" } });
  });

  it("panePickerOpenInput adds no paneContextBinding when there is no snapshot/requiresContext/paneContext", () => {
    const c = registerPanePickerContribution({ id: "core.plain", owner: "core", title: "Plain", open: { surfaceId: "explorer" } });
    expect("paneContextBinding" in panePickerOpenInput(c)).toBe(false);
    expect("paneContextBinding" in panePickerOpenInput(c, snapWith)).toBe(false);
  });

  it("panePickerOpenInput FAILS LOUD when a requiresContext contribution is force-opened without a snapshot (§2.5 rule 2)", () => {
    const c = registerPanePickerContribution({
      id: "core.needs-ctx",
      owner: "core",
      title: "Needs context",
      requiresContext: { subjectKinds: ["lens.thread"] },
      open: { surfaceId: "chat" },
    });
    expect(() => panePickerOpenInput(c)).toThrow();
  });

  it("panePickerOpenInput FAILS LOUD when a paneContext contribution is force-opened without a snapshot", () => {
    const c = registerPanePickerContribution({
      id: "core.has-panectx",
      owner: "core",
      title: "Has paneContext",
      open: { surfaceId: "chat", paneContext: { source: "active" } },
    });
    expect(() => panePickerOpenInput(c)).toThrow();
  });
});

describe("pane picker context validation (B3 registration fail-loud)", () => {
  it("rejects a non-string-array requiresContext field", () => {
    expect(() => registerPanePickerContribution({ id: "bad.req", owner: "core", title: "Bad", requiresContext: { subjectKinds: [42] as never }, open: { surfaceId: "chat" } })).toThrow();
  });
  it("rejects an invalid paneContext source", () => {
    expect(() => registerPanePickerContribution({ id: "bad.src", owner: "core", title: "Bad", open: { surfaceId: "chat", paneContext: { source: "bogus" } as never } })).toThrow();
  });
  it("rejects a non-durable static paneContext value (smuggle path)", () => {
    expect(() => registerPanePickerContribution({ id: "bad.static", owner: "core", title: "Bad", open: { surfaceId: "chat", paneContext: { source: "static", value: { subject: { kind: "x", id: "y" }, metadata: { live: () => 1 } as never } } } })).toThrow();
  });
  it("accepts a valid contextual contribution", () => {
    expect(() => registerPanePickerContribution({ id: "ok.ctx", owner: "core", title: "OK", requiresContext: { subjectKinds: ["lens.thread"] }, open: { surfaceId: "chat", paneContext: { source: "active" } } })).not.toThrow();
  });
});
