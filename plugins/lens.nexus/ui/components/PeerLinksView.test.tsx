// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearPeerLinksCache, type PeerLinksListResult } from "../linksApi";
import type { NexusMember } from "../model";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { PeerLinksView } from "./PeerLinksView";

const REMOTE_MEMBER: NexusMember = {
  name: "implementer@laptop",
  agentId: "a_shared",
  sessionId: "s_shared",
  agent: "claude",
  presence: "online",
  role: "agent",
  currentWork: null,
  node: "laptop",
};

function makeSnapshot(
  sourceEpoch: number,
  members: readonly NexusMember[],
): NexusSnapshot {
  return {
    status: {
      configured: true,
      connected: true,
      gatewayUrl: "http://127.0.0.1:8795",
      writeAuthenticated: true,
    },
    members,
    threads: [{ name: "core-leads", members: ["implementer"], lastAt: 1000 }],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch,
    rosterEpoch: sourceEpoch,
  };
}

describe("PeerLinksView authority retirement", () => {
  beforeEach(() => {
    clearPeerLinksCache();
  });

  afterEach(() => {
    cleanup();
    clearPeerLinksCache();
  });

  it("synchronously retires selected machine and all machine controls on pending scope change and 403 refusal, then renders fresh viewer list", async () => {
    let snapshot = makeSnapshot(1, [REMOTE_MEMBER]);
    let viewer = "viewer-a";
    const listeners = new Set<() => void>();
    let rejectViewerB!: (reason?: unknown) => void;

    const invoke = vi.fn((verb: string) => {
      if (verb === "links_list") {
        const listCalls = invoke.mock.calls.filter(([v]) => v === "links_list").length;
        if (listCalls === 1) {
          return Promise.resolve({
            node: "principal-desktop",
            ownerName: "Principal",
            links: [
              {
                node: "laptop",
                direction: "outbound",
                mode: "owner",
                ownerName: "Principal",
                generation: 1,
                status: "connected",
                rosterSynced: true,
                rosterRevision: 1,
                remoteAgentCount: 1,
                createdAt: 1000,
                updatedAt: Date.now(),
              },
            ],
          } satisfies PeerLinksListResult);
        }
        if (listCalls === 2) {
          return new Promise<PeerLinksListResult>((_resolve, reject) => {
            rejectViewerB = reject;
          });
        }
        return Promise.resolve({
          node: "viewer-c-desktop",
          ownerName: "Copyist",
          links: [
            {
              node: "studio",
              direction: "outbound",
              mode: "owner",
              ownerName: "Copyist",
              generation: 1,
              status: "connected",
              rosterSynced: true,
              rosterRevision: 1,
              remoteAgentCount: 0,
              createdAt: 1000,
              updatedAt: Date.now(),
            },
          ],
        } satisfies PeerLinksListResult);
      }
      if (verb === "link_invites_list") {
        return Promise.resolve({ node: "principal-desktop", invites: [] });
      }
      if (verb === "link_threads_list") {
        return Promise.resolve({
          node: "laptop",
          threads: [{ threadName: "core-leads", node: "laptop", createdAt: 1000 }],
        });
      }
      return Promise.resolve({ ok: true });
    });

    const store = {
      getSnapshot: () => snapshot,
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      refresh: vi.fn(async () => {}),
    };
    Object.defineProperty(store, "cacheAuthority", {
      get: () => viewer,
    });

    const ui = {
      store,
      openConversation: vi.fn(),
      ctx: {
        backend: { invoke },
      },
    } as unknown as NexusUi;

    // 1. Viewer A loads `laptop`, selects it, and sees machine detail + actions.
    render(<PeerLinksView ui={ui} onBack={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId("nexus-link-card-laptop")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("nexus-link-card-laptop"));
    await waitFor(() => {
      expect(screen.getByTestId("nexus-machine-detail-laptop")).toBeTruthy();
    });
    expect(screen.getByTestId("nexus-link-remove-laptop")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.getByTestId("nexus-link-thread-core-leads")).toBeTruthy();

    // 2. Switch to Viewer B while Viewer B's links_list is still PENDING.
    // On the very first render after scope change, selected machine and ALL action controls must retire synchronously.
    act(() => {
      viewer = "viewer-b";
      snapshot = makeSnapshot(2, []);
      for (const fn of listeners) fn();
    });

    expect(screen.queryByTestId("nexus-machine-detail-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-link-card-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-links-local-node")).toBeNull();
    expect(screen.queryByTestId("nexus-link-remove-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-link-thread-core-leads")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(screen.queryByTestId("nexus-links-open-add")).toBeNull();

    // 3. Viewer B's links_list returns 403: old machine rows and controls stay retired.
    await act(async () => {
      rejectViewerB(new Error("Gateway link administration unavailable: HTTP 403"));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByTestId("nexus-links-error").textContent).toContain("403");
    });
    expect(screen.queryByText("laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-machine-detail-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-link-card-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-links-local-node")).toBeNull();
    expect(screen.queryByTestId("nexus-links-open-add")).toBeNull();
    expect(screen.queryByTestId("nexus-links-empty")).toBeNull();
    expect(screen.queryByTestId("nexus-link-remove-laptop")).toBeNull();

    // 4. Switch to authorized Viewer C -> fresh list renders cleanly without reviving Viewer A's selection.
    act(() => {
      viewer = "viewer-c";
      snapshot = makeSnapshot(3, []);
      for (const fn of listeners) fn();
    });

    await waitFor(() => {
      expect(screen.getByTestId("nexus-link-card-studio")).toBeTruthy();
    });
    expect(screen.getByTestId("nexus-links-local-node").textContent).toContain("viewer-c-desktop");
    expect(screen.getByTestId("nexus-links-open-add")).toBeTruthy();
    expect(screen.queryByTestId("nexus-link-card-laptop")).toBeNull();
    expect(screen.queryByTestId("nexus-machine-detail-laptop")).toBeNull();
  });
});
