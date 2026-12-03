// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import {
  clearPeerLinksCache,
  usePeerLinkLookup,
  type PeerLink,
  type PeerLinksBackend,
  type PeerLinksListResult,
} from "./linksApi";

function Probe({
  backend,
  gatewayUrl,
  node,
  label,
}: {
  backend: PeerLinksBackend;
  gatewayUrl: string | null;
  node: string | null;
  label: string;
}) {
  const link = usePeerLinkLookup(backend, gatewayUrl, node);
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
});
