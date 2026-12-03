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
});

describe("usePeerLinks", () => {
  beforeEach(() => {
    clearPeerLinksCache();
  });

  afterEach(() => {
    cleanup();
    clearPeerLinksCache();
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
      if (verb === "link_grants_list") {
        return Promise.resolve({ node: "laptop", grants: [] });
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
