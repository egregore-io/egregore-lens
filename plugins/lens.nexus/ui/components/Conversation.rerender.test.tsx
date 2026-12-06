// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext } from "../plugin-api";
import { NexusUi } from "../runtime";
import { makeConversation } from "./Conversation";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => null,
}));

const gateway = "http://127.0.0.1:4100";
const trishaAuth = { agentId: "a_trisha", sessionId: "s_trisha" };
const bobAuth = { agentId: "a_bob", sessionId: "s_bob" };
const disposers: Array<() => void> = [];

let observerDisconnects = 0;
let mutationDisconnects = 0;

beforeEach(() => {
  observerDisconnects = 0;
  mutationDisconnects = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {
        observerDisconnects += 1;
      }
    },
  );
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {
        mutationDisconnects += 1;
      }
      takeRecords() {
        return [];
      }
    },
  );
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setupConversationHarness() {
  let bobPresence = "online";
  let bobWork: string | null = null;
  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: gateway,
            recordingMode: "gateway",
          };
        }
        if (verb === "members") {
          return {
            members: [
              {
                name: "trisha",
                ...trishaAuth,
                agent: "claude",
                kind: "agent",
                presence: "online",
                currentWork: null,
              },
              {
                name: "bob",
                ...bobAuth,
                agent: "codex",
                kind: "agent",
                presence: bobPresence,
                currentWork: bobWork,
              },
            ],
          };
        }
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: [] };
        if (verb === "queue_snapshot") {
          return { sessionId: trishaAuth.sessionId, commands: [] };
        }
        if (verb === "observe_tail") {
          return { live: true, turnActive: false, events: [] };
        }
        if (verb === "session_transcript") {
          return {
            events: [],
            head: { root_id: "file-trisha", revision: 0 },
            cursors: { before: null, after: null },
            has_before: false,
            has_after: false,
          };
        }
        if (verb === "submission_recovery") {
          return {
            sessionId: trishaAuth.sessionId,
            sourceGeneration: "g",
            entries: [],
            dismissed: [],
          };
        }
        if (verb === "history") return { messages: [] };
        return {};
      }),
    },
    events: { on: () => () => {} },
    storage: {
      get: (_key: string, fallback: unknown) => fallback,
      set: async () => {},
    },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();

  return {
    ui,
    setBobState(presence: string, work: string | null) {
      bobPresence = presence;
      bobWork = work;
    },
  };
}

describe("T-1082 Conversation re-render & LaneInbox observer stability", () => {
  it("isolates open Conversation from unrelated lane stream commits and unrelated member updates", async () => {
    const { ui, setBobState } = await setupConversationHarness();
    const trishaKey = ui.sessionLaneKey("trisha", trishaAuth);
    const bobKey = ui.sessionLaneKey("bob", bobAuth);
    ui.sessionStream.bindRuntimeSession(trishaKey, trishaAuth.sessionId);
    ui.sessionStream.bindRuntimeSession(bobKey, bobAuth.sessionId);
    ui.sessionStream.seed(
      trishaKey,
      [
        {
          id: "dm-delivery-1",
          messageId: "m_inbox_1",
          role: "agent",
          from: "bob",
          when: 100,
          text: "[dm from bob] Review ready",
          settled: true,
          sourceSeq: "1",
        },
        {
          id: "trisha-msg-1",
          messageId: "trisha-msg-1",
          role: "agent",
          from: "trisha",
          when: 200,
          text: "Starting review",
          sourceSeq: "2",
        },
      ],
      false,
    );

    const resolveIdentitySpy = vi.spyOn(ui, "resolveConversationIdentity");
    const onRender = vi.fn();
    const Conversation = makeConversation(ui);

    render(
      <Profiler id="conversation" onRender={onRender}>
        <Conversation
          params={{ mode: "session", target: "trisha", ...trishaAuth }}
          active={true}
          updateParams={() => {}}
        />
      </Profiler>,
    );
    await act(async () => {});

    expect(screen.getByText("Starting review")).toBeTruthy();
    onRender.mockClear();
    resolveIdentitySpy.mockClear();
    observerDisconnects = 0;
    mutationDisconnects = 0;

    // 1. Unrelated lane stream commits on bob's lane cause 0 re-renders on trisha's Conversation.
    act(() => {
      ui.sessionStream.apply({
        session: "bob",
        laneKey: bobKey,
        op: "upsert",
        row: { id: "bob-1", messageId: "bob-1", role: "agent", when: 300, text: "bob chunk" },
      });
      ui.sessionStream.apply({
        session: "bob",
        laneKey: bobKey,
        op: "turn_active",
        turnActive: true,
      });
    });
    expect(onRender).not.toHaveBeenCalled();

    // 2. Unrelated snapshot.members update (bob becomes busy) must NOT recompute conversationIdentity
    //    or tear down LaneInbox observers.
    setBobState("busy", "running checks");
    await act(async () => {
      await ui.store.refresh();
    });
    expect(resolveIdentitySpy).not.toHaveBeenCalled();
    expect(mutationDisconnects).toBe(0);

    // 3. Streaming text delta on trisha's open conversation updates the active row without
    //    tearing down LaneInbox's MutationObserver (inboxLandings + inboxItems remain stable).
    onRender.mockClear();
    mutationDisconnects = 0;
    observerDisconnects = 0;
    act(() => {
      ui.sessionStream.apply({
        session: "trisha",
        laneKey: trishaKey,
        op: "append_text",
        rowId: "trisha-msg-1",
        delta: " now.",
      });
    });
    expect(screen.getByText("Starting review now.")).toBeTruthy();
    expect(onRender).toHaveBeenCalled();
    expect(mutationDisconnects).toBe(0);
  });
});
