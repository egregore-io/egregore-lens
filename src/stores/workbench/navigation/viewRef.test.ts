import { describe, expect, it } from "vitest";
import { viewRefEquals, viewRefKey, type ViewRef } from "./viewRef";

describe("viewRefKey / viewRefEquals", () => {
  it("equal refs of the same kind share a key", () => {
    const a: ViewRef = { kind: "session", sessionId: "s1" };
    const b: ViewRef = { kind: "session", sessionId: "s1" };
    expect(viewRefKey(a)).toBe(viewRefKey(b));
    expect(viewRefEquals(a, b)).toBe(true);
  });

  it("different kinds are never equal", () => {
    const a: ViewRef = { kind: "session", sessionId: "s1" };
    const b: ViewRef = { kind: "app-page", page: "agents" };
    expect(viewRefEquals(a, b)).toBe(false);
  });

  it("extension-surface params are order-independent", () => {
    const a: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { a: 1, b: "x" } };
    const b: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { b: "x", a: 1 } };
    expect(viewRefEquals(a, b)).toBe(true);
  });

  it("takeover refs compare by viewDefId + params", () => {
    const a: ViewRef = { kind: "takeover", viewDefId: "coding", params: { projectId: "p1" } };
    const b: ViewRef = { kind: "takeover", viewDefId: "coding", params: { projectId: "p1" } };
    expect(viewRefEquals(a, b)).toBe(true);
    expect(viewRefEquals(a, { kind: "takeover", viewDefId: "settings", params: {} })).toBe(false);
    // a different project is a different takeover view
    expect(
      viewRefEquals(a, { kind: "takeover", viewDefId: "coding", params: { projectId: "p2" } }),
    ).toBe(false);
  });

  it("distinguishes number 1 from string '1' in extension-surface params", () => {
    const a: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { a: 1 } };
    const b: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { a: "1" } };
    expect(viewRefEquals(a, b)).toBe(false);
  });

  it("distinguishes boolean true from string 'true' in takeover params", () => {
    const a: ViewRef = { kind: "takeover", viewDefId: "v", params: { flag: true } };
    const b: ViewRef = { kind: "takeover", viewDefId: "v", params: { flag: "true" } };
    expect(viewRefEquals(a, b)).toBe(false);
  });

  it("value with special chars does not alias a different key set", () => {
    const a: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { a: "x&b=y" } };
    const b: ViewRef = { kind: "extension-surface", extensionId: "e", extensionSurfaceId: "s", params: { a: "x", b: "y" } };
    expect(viewRefEquals(a, b)).toBe(false);
  });
});

describe("viewRefKey terminal identity is endpoint-only", () => {
  it("ignores title/writable/metadata but changes on providerId/endpointId", () => {
    const base: ViewRef = {
      kind: "terminal",
      terminalBinding: {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:helper",
          title: "helper",
          writable: true,
        },
      },
    };
    // title/writable/metadata + ref-level title differ -> SAME identity
    const descriptiveDiff: ViewRef = {
      kind: "terminal",
      title: "a different tab title",
      terminalBinding: {
        endpoint: {
          providerId: "lens.plugins.nexus.terminal",
          endpointId: "agent:helper",
          title: "DIFFERENT",
          writable: false,
          metadata: { anything: 1 },
        },
      },
    };
    expect(viewRefKey(base)).toBe(viewRefKey(descriptiveDiff));
    expect(viewRefEquals(base, descriptiveDiff)).toBe(true);

    // providerId differs -> DIFFERENT identity
    expect(
      viewRefEquals(base, {
        kind: "terminal",
        terminalBinding: {
          endpoint: { providerId: "lens.plugins.other.terminal", endpointId: "agent:helper" },
        },
      }),
    ).toBe(false);

    // endpointId differs -> DIFFERENT identity
    expect(
      viewRefEquals(base, {
        kind: "terminal",
        terminalBinding: {
          endpoint: { providerId: "lens.plugins.nexus.terminal", endpointId: "agent:mona" },
        },
      }),
    ).toBe(false);
  });
});

describe("viewRefKey excludes paneContextBinding (C16 A2/I5 at the nav layer)", () => {
  it("two extension-surface refs differing only in paneContextBinding share the same key", () => {
    const base: ViewRef = { kind: "extension-surface", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", params: { mode: "thread", target: "t1" } };
    const withCtx: ViewRef = { ...base, paneContextBinding: { subject: { kind: "lens.plugins.nexus.thread", id: "t1" } } } as ViewRef;
    expect(viewRefKey(withCtx)).toBe(viewRefKey(base));
    expect(viewRefEquals(withCtx, base)).toBe(true);
  });
});

describe("viewRefKey name-only Nexus conversation equivalence", () => {
  it("matches a restored name-only Nexus binding with the equivalent unbound chip ref", () => {
    const unbound: ViewRef = {
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "thread", target: "Ops" },
    };
    const restoredNameOnly: ViewRef = {
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "thread", target: "Ops" },
      surfaceId: "extension:lens.nexus:nexus-conversation:main",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", target: "Ops" },
      },
    };
    expect(viewRefKey(restoredNameOnly)).toBe(viewRefKey(unbound));
    expect(viewRefEquals(restoredNameOnly, unbound)).toBe(true);
  });

  it("keeps exact-bound Nexus bindings distinct from unbound name-only refs", () => {
    const unbound: ViewRef = {
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { mode: "thread", target: "Ops" },
    };
    const gatewayBound: ViewRef = {
      ...unbound,
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", target: "Ops", gatewayUrl: "http://127.0.0.1:4100" },
      },
    };
    const refBound: ViewRef = {
      ...unbound,
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "thread", target: "Ops" },
        bindingRef: { subject: { kind: "thread", id: "th_ops" } },
      },
    };
    expect(viewRefEquals(gatewayBound, unbound)).toBe(false);
    expect(viewRefEquals(refBound, unbound)).toBe(false);
    expect(
      viewRefEquals(
        {
          ...unbound,
          chatBinding: {
            resolverId: "lens.nexus.conversation",
            target: { mode: "dm", target: "Ops" },
          },
        },
        unbound,
      ),
    ).toBe(false);
  });
});
