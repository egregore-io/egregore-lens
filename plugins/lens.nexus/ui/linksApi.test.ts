// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  clearPeerLinksCache,
  usePeerLinkLookup,
  usePeerLinks,
  type PeerLink,
  type PeerLinksBackend,
  type PeerLinksListResult,
} from "./linksApi";

function Probe({
  backend,
  gatewayUrl,
  node,
  scopeKey,
  label,
}: {
  backend: PeerLinksBackend;
  gatewayUrl: string | null;
  node: string | null;
  scopeKey?: string | null;
  label: string;
}) {
  const link = usePeerLinkLookup(backend, gatewayUrl, node, scopeKey);
  return React.createElement(
    "div",
    { "data-testid": label },
    link ? `${link.node}:${link.mode}` : "none",
  );
}

function makeLink(node: string, mode: "owner" | "talk" = "talk"): PeerLink {
  return {
    node,
    direction: "outbound",
    mode,
    approvalState: "approved",
    generation: 1,
    status: "connected",
    rosterSynced: true,
    rosterRevision: 1,
    remoteAgentCount: 1,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

describe("usePeerLinkLookup", () => {
  beforeEach(() => {
    clearPeerLinksCache();
  });

  afterEach(() => {
    cleanup();
    clearPeerLinksCache();
  });

  it("singleflights concurrent mounts for the same gateway into one links_list call", async () => {
    let resolveLinks!: (value: PeerLinksListResult) => void;
    const invoke = vi.fn(
      () =>
        new Promise<PeerLinksListResult>((resolve) => {
          resolveLinks = resolve;
        }),
    );
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Probe, {
          backend,
          gatewayUrl,
          node: "laptop",
          label: "header",
        }),
        React.createElement(Probe, {
          backend,
          gatewayUrl,
          node: "laptop",
          label: "conversation",
        }),
      ),
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(1);
    });
    expect(invoke).toHaveBeenCalledWith("links_list", {
      expectedGatewayUrl: gatewayUrl,
    });

    resolveLinks({
      node: "workstation",
      links: [makeLink("laptop", "owner")],
    });

    await waitFor(() => {
      expect(screen.getByTestId("header").textContent).toBe("laptop:owner");
      expect(screen.getByTestId("conversation").textContent).toBe("laptop:owner");
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("negative-caches links_list errors until clearPeerLinksCache resets the cache", async () => {
    const invoke = vi
      .fn()
      .mockRejectedValueOnce(new Error("Gateway link administration unavailable: HTTP 403"))
      .mockResolvedValueOnce({
        node: "workstation",
        links: [makeLink("laptop", "talk")],
      } satisfies PeerLinksListResult);
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    const first = render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "first",
      }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    expect(screen.getByTestId("first").textContent).toBe("none");
    first.unmount();

    // Subsequent mount within TTL must NOT re-fire links_list after 403
    const second = render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "second",
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("second").textContent).toBe("none");
    second.unmount();

    // Clearing the cache allows a fresh mount to retry links_list
    clearPeerLinksCache();
    render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "third",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("third").textContent).toBe("laptop:talk");
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("ignores stale in-flight resolution after clearPeerLinksCache clears in-flight tracking", async () => {
    let resolveFirst!: (value: PeerLinksListResult) => void;
    const invoke = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<PeerLinksListResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        node: "workstation",
        links: [makeLink("laptop", "owner")],
      } satisfies PeerLinksListResult);
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    const first = render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "first",
      }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(1);
    });
    first.unmount();

    clearPeerLinksCache();
    render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "second",
      }),
    );
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("second").textContent).toBe("laptop:owner");
    });

    // Resolving the stale first promise with different data must not clobber the newer cache
    resolveFirst({
      node: "workstation",
      links: [makeLink("laptop", "talk")],
    });
    await Promise.resolve();
    expect(screen.getByTestId("second").textContent).toBe("laptop:owner");
  });

  it("isolates peerLinksCache and in-flight reads by (gatewayUrl, scopeKey) on the same gateway", async () => {
    let resolveScopeA!: (value: PeerLinksListResult) => void;
    let resolveScopeB!: (value: PeerLinksListResult) => void;
    const invoke = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<PeerLinksListResult>((resolve) => {
            resolveScopeA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<PeerLinksListResult>((resolve) => {
            resolveScopeB = resolve;
          }),
      );
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    const view = render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        scopeKey: "viewer-a:1",
        label: "scoped",
      }),
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    // Switching viewer/epoch on the SAME gatewayUrl starts an isolated in-flight read.
    view.rerender(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        scopeKey: "viewer-b:2",
        label: "scoped",
      }),
    );

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId("scoped").textContent).toBe("none");

    // Resolving scope A late must NOT leak into scope B.
    resolveScopeA({
      node: "workstation",
      links: [makeLink("laptop", "owner")],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId("scoped").textContent).toBe("none");

    resolveScopeB({
      node: "workstation",
      links: [makeLink("laptop", "talk")],
    });
    await waitFor(() => {
      expect(screen.getByTestId("scoped").textContent).toBe("laptop:talk");
    });

    // Switching back to viewer-a:1 reads viewer-a's isolated cache without re-fetching.
    view.rerender(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        scopeKey: "viewer-a:1",
        label: "scoped",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("scoped").textContent).toBe("laptop:owner");
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("refreshes mounted usePeerLinkLookup when clearPeerLinksCache fires on same-URL epoch change", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        node: "workstation",
        links: [makeLink("laptop", "owner")],
      } satisfies PeerLinksListResult)
      .mockResolvedValueOnce({
        node: "workstation",
        links: [makeLink("laptop", "talk")],
      } satisfies PeerLinksListResult);
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    render(
      React.createElement(Probe, {
        backend,
        gatewayUrl,
        node: "laptop",
        label: "mounted",
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("mounted").textContent).toBe("laptop:owner");
    });
    expect(invoke).toHaveBeenCalledTimes(1);

    act(() => {
      clearPeerLinksCache();
    });

    await waitFor(() => {
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("mounted").textContent).toBe("laptop:talk");
    });
  });

  it("synchronously retires visible link on the very first render of a new scopeKey without one-render leakage", async () => {
    const seenOnRender: Array<{ scopeKey: string; text: string }> = [];
    const invoke = vi.fn(async () => ({
      node: "workstation",
      links: [makeLink("laptop", "owner")],
    } satisfies PeerLinksListResult));
    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    function SyncProbe({ scopeKey }: { scopeKey: string }) {
      const link = usePeerLinkLookup(backend, gatewayUrl, "laptop", scopeKey);
      const text = link ? `${link.node}:${link.mode}` : "none";
      seenOnRender.push({ scopeKey, text });
      return React.createElement("div", { "data-testid": "sync-lookup" }, text);
    }

    const view = render(React.createElement(SyncProbe, { scopeKey: "viewer-a:1" }));
    await waitFor(() => {
      expect(screen.getByTestId("sync-lookup").textContent).toBe("laptop:owner");
    });

    seenOnRender.length = 0;
    view.rerender(React.createElement(SyncProbe, { scopeKey: "viewer-b:2" }));
    // The VERY FIRST render with viewer-b:2 must immediately return "none" (never viewer-a's link).
    expect(seenOnRender[0]).toEqual({ scopeKey: "viewer-b:2", text: "none" });
    expect(screen.getByTestId("sync-lookup").textContent).toBe("none");
  });
});

describe("usePeerLinks", () => {
  beforeEach(() => {
    clearPeerLinksCache();
  });

  afterEach(() => {
    cleanup();
    clearPeerLinksCache();
  });

  it("retires loaded machine rows when a new viewer on the same Gateway is denied", async () => {
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "links_list") {
        if (invoke.mock.calls.filter(([name]) => name === "links_list").length > 1) {
          throw new Error("Gateway link administration unavailable: HTTP 403");
        }
        return { node: "workstation", links: [makeLink("old-machine", "owner")] };
      }
      return { invites: [], threads: [] };
    });
    const backend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gateway = "http://127.0.0.1:8795";
    function Machines({ viewer }: { viewer: string }) {
      const state = usePeerLinks(backend, gateway, viewer);
      return React.createElement(
        "div", null, state.error,
        ...state.links.map((link) => React.createElement("span", { key: link.node }, link.node)),
      );
    }
    const view = render(React.createElement(Machines, { viewer: "old-viewer" }));
    await screen.findByText("old-machine");
    view.rerender(React.createElement(Machines, { viewer: "new-viewer" }));
    await screen.findByText(/403/);
    expect(screen.queryByText("old-machine")).toBeNull();
  });

  it("synchronously retires old scope state on first render of a pending scope change, stays retired on 403, refuses mutations on unready scopes, and recovers on valid scope", async () => {
    type RenderSnapshot = {
      scopeKey: string;
      scopeId: string;
      ready: boolean;
      loading: boolean;
      localNode: string | null;
      links: string[];
      error: string | null;
    };
    const renderSnapshots: RenderSnapshot[] = [];
    let resolveViewerB!: (value: PeerLinksListResult) => void;
    let rejectViewerB!: (reason?: unknown) => void;
    let latestHook!: ReturnType<typeof usePeerLinks>;

    const invoke = vi.fn((verb: string) => {
      if (verb === "links_list") {
        const listCall = invoke.mock.calls.filter(([v]) => v === "links_list").length;
        if (listCall === 1) {
          return Promise.resolve({
            node: "workstation-a",
            links: [makeLink("laptop", "owner")],
          } satisfies PeerLinksListResult);
        }
        if (listCall === 2) {
          return new Promise<PeerLinksListResult>((resolve, reject) => {
            resolveViewerB = resolve;
            rejectViewerB = reject;
          });
        }
        return Promise.resolve({
          node: "workstation-c",
          links: [makeLink("studio", "owner")],
        } satisfies PeerLinksListResult);
      }
      if (verb === "link_invites_list") return Promise.resolve({ node: "workstation", invites: [] });
      if (verb === "link_threads_list") return Promise.resolve({ node: "laptop", threads: [] });
      return Promise.resolve({ ok: true });
    });

    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    function ProbeLinks({ scopeKey }: { scopeKey: string }) {
      const hook = usePeerLinks(backend, gatewayUrl, scopeKey);
      latestHook = hook;
      renderSnapshots.push({
        scopeKey,
        scopeId: hook.scopeId,
        ready: hook.ready,
        loading: hook.loading,
        localNode: hook.localNode,
        links: hook.links.map((l) => l.node),
        error: hook.error,
      });
      return React.createElement(
        "div",
        { "data-testid": "probe" },
        `${hook.ready ? "ready" : "unready"}|${hook.localNode ?? "none"}|${hook.links.map((l) => l.node).join(",") || "empty"}|${hook.error ?? ""}`,
      );
    }

    // 1. Viewer A loads laptop cleanly.
    const view = render(React.createElement(ProbeLinks, { scopeKey: "viewer-a:1" }));
    await waitFor(() => {
      expect(screen.getByTestId("probe").textContent).toBe("ready|workstation-a|laptop|");
    });

    // 2. Switch to Viewer B while Viewer B's links_list is still pending.
    renderSnapshots.length = 0;
    view.rerender(React.createElement(ProbeLinks, { scopeKey: "viewer-b:2" }));
    // On the VERY FIRST render for Viewer B (before promise resolves), Viewer A's state is synchronously retired.
    expect(renderSnapshots[0]).toEqual({
      scopeKey: "viewer-b:2",
      scopeId: expect.stringContaining("viewer-b:2"),
      ready: false,
      loading: true,
      localNode: null,
      links: [],
      error: null,
    });
    expect(screen.getByTestId("probe").textContent).toBe("unready|none|empty|");

    // Mutating on pending Viewer B must refuse without hitting the backend.
    const callsBeforePendingMutation = invoke.mock.calls.length;
    await expect(latestHook.api.removeLink("laptop")).rejects.toThrow(/not ready/i);
    expect(invoke.mock.calls.length).toBe(callsBeforePendingMutation);

    // 3. Viewer B's links_list fails with 403 -> stays retired, error surfaced, mutations refused.
    rejectViewerB(new Error("Gateway link administration unavailable: HTTP 403"));
    await waitFor(() => {
      expect(screen.getByTestId("probe").textContent).toContain("403");
    });
    expect(latestHook.ready).toBe(false);
    expect(latestHook.links).toEqual([]);
    expect(latestHook.localNode).toBeNull();
    const callsBeforeRefusedMutation = invoke.mock.calls.length;
    await expect(latestHook.api.removeLink("laptop")).rejects.toThrow(/not ready/i);
    await expect(latestHook.api.createInvite({ node: "studio", mode: "owner" })).rejects.toThrow(/not ready/i);
    expect(invoke.mock.calls.length).toBe(callsBeforeRefusedMutation);

    // 4. Switch to Viewer C -> succeeds with fresh list and ready: true.
    view.rerender(React.createElement(ProbeLinks, { scopeKey: "viewer-c:3" }));
    await waitFor(() => {
      expect(screen.getByTestId("probe").textContent).toBe("ready|workstation-c|studio|");
    });
    void resolveViewerB;
  });

  it("fences in-flight reads and mutations to (gatewayUrl, scopeKey) and refreshes on clearPeerLinksCache", async () => {
    let resolveLinksA!: (value: PeerLinksListResult) => void;
    let resolveMutationB!: (value: { ok: boolean }) => void;
    let latestHook!: ReturnType<typeof usePeerLinks>;

    const invoke = vi.fn((verb: string) => {
      if (verb === "links_list") {
        const listCall = invoke.mock.calls.filter(([v]) => v === "links_list").length;
        if (listCall === 1) {
          return new Promise<PeerLinksListResult>((resolve) => {
            resolveLinksA = resolve;
          });
        }
        if (listCall === 2) {
          return Promise.resolve({
            node: "workstation",
            links: [makeLink("laptop", "talk")],
          } satisfies PeerLinksListResult);
        }
        return Promise.resolve({
          node: "workstation",
          links: [makeLink("desktop", "owner")],
        } satisfies PeerLinksListResult);
      }
      if (verb === "link_invites_list") {
        return Promise.resolve({ node: "workstation", invites: [] });
      }
      if (verb === "link_threads_list") {
        return Promise.resolve({ node: "laptop", threads: [] });
      }
      if (verb === "link_remove") {
        return new Promise<{ ok: boolean }>((resolve) => {
          resolveMutationB = resolve;
        });
      }
      return Promise.resolve({});
    });

    const backend: PeerLinksBackend = { invoke: invoke as PeerLinksBackend["invoke"] };
    const gatewayUrl = "http://127.0.0.1:8795";

    function LinksProbe({ scopeKey }: { scopeKey: string }) {
      const hook = usePeerLinks(backend, gatewayUrl, scopeKey);
      latestHook = hook;
      return React.createElement(
        "div",
        { "data-testid": "links-state" },
        hook.links.map((l) => `${l.node}:${l.mode}`).join(",") || "empty",
      );
    }

    const view = render(React.createElement(LinksProbe, { scopeKey: "viewer-a:1" }));
    await waitFor(() => {
      expect(invoke.mock.calls.filter(([v]) => v === "links_list")).toHaveLength(1);
    });
    const staleApiA = latestHook.api;

    // Switch scopeKey on the same gatewayUrl while scope A's links_list is still in flight.
    view.rerender(React.createElement(LinksProbe, { scopeKey: "viewer-b:2" }));
    await waitFor(() => {
      expect(screen.getByTestId("links-state").textContent).toBe("laptop:talk");
    });
    // T-1000: a Talk link refresh lists shared threads only; peer grants are retired (410).
    expect(invoke.mock.calls.some(([v]) => v === "link_threads_list")).toBe(true);
    expect(invoke.mock.calls.some(([v]) => String(v).startsWith("link_grant"))).toBe(false);

    // Late resolution of scope A's links_list must be discarded and not overwrite scope B.
    resolveLinksA({
      node: "workstation",
      links: [makeLink("laptop", "owner")],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getByTestId("links-state").textContent).toBe("laptop:talk");

    // Stale api captured for scope A must refuse mutations BEFORE invoking backend.
    const callsBeforeStaleMutation = invoke.mock.calls.length;
    await expect(staleApiA.removeLink("laptop")).rejects.toThrow(/scope changed/i);
    expect(invoke.mock.calls.length).toBe(callsBeforeStaleMutation);

    // An in-flight mutation on scope B rejects if clearPeerLinksCache fires mid-flight,
    // and the mounted hook refreshes cleanly for the new cache epoch.
    const pendingMutation = latestHook.api.removeLink("laptop");
    await waitFor(() => {
      expect(invoke.mock.calls.some(([v]) => v === "link_remove")).toBe(true);
    });

    act(() => {
      clearPeerLinksCache();
    });
    resolveMutationB({ ok: true });
    await expect(pendingMutation).rejects.toThrow(/scope changed/i);

    await waitFor(() => {
      expect(screen.getByTestId("links-state").textContent).toBe("desktop:owner");
    });
  });
});
