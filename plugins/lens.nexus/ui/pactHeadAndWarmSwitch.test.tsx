// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { NexusStreamRow } from "./sessionStreamStore";

const renderLog = vi.hoisted(() => ({
  counts: [] as number[],
}));

vi.mock("@/ui/features/chat/ChatPanel", () => ({
  ChatPanel: ({
    contract,
    header,
  }: {
    contract: { messages?: Array<{ id: string; body: string }> };
    header?: React.ReactNode;
  }) => {
    const messages = contract?.messages ?? [];
    renderLog.counts.push(messages.length);
    return (
      <div data-testid="mock-chat-panel">
        {header}
        <ul data-testid="mock-chat-messages">
          {messages.map((msg) => (
            <li key={msg.id} data-testid="mock-chat-message">
              {msg.body}
            </li>
          ))}
        </ul>
      </div>
    );
  },
}));

const GW = "http://127.0.0.1:4100";
const AUTH_A: NexusSessionLaneAuthority = {
  agentId: "a_triage",
  sessionId: "s_triage",
  gatewayUrl: GW,
};
const AUTH_B: NexusSessionLaneAuthority = {
  agentId: "a_kernel",
  sessionId: "s_kernel",
  gatewayUrl: GW,
};

function makeChatPlane() {
  return {
    buildConversation: (input: {
      transcript?: { messages?: Array<{ id: string; content?: string; sender?: string }> };
      composer?: { readonly?: boolean; onSubmit?: (payload: unknown) => Promise<void> };
    }) => ({
      core: {
        composer: {
          readonly: Boolean(input.composer?.readonly),
          onSubmit: input.composer?.onSubmit ?? (async () => {}),
        },
      },
      messages: (input.transcript?.messages ?? []).map((m) => ({
        id: m.id,
        body: m.content ?? "",
        sender: m.sender ?? "",
      })),
    }),
  };
}

function pactRow(
  revision: number,
  kind: "user_input" | "text",
  text: string,
  ids: { messageId: string; clientMessageId?: string },
  authority: NexusSessionLaneAuthority = AUTH_A,
  file = "pact-t1823-file",
): NexusStreamRow {
  const tsMs = 1_797_552_300_000 + revision * 1_000;
  const createdAtNs = tsMs * 1_000_000;
  const data =
    kind === "user_input"
      ? {
          text,
          id: ids.messageId,
          ...(ids.clientMessageId ? { clientMessageId: ids.clientMessageId } : {}),
        }
      : {
          text,
          id: ids.messageId,
        };
  return {
    id: `${file}:${revision}:0`,
    occurrenceId: ids.messageId,
    messageId: ids.messageId,
    role: "evidence",
    when: tsMs,
    source: "pact",
    text: "",
    evidence: {
      binding: {
        gateway: GW,
        agentId: authority.agentId,
        sessionId: authority.sessionId,
      },
      recordingId: `rec:${authority.agentId}:${authority.sessionId}`,
      nativeVersion: null,
      kind: "hook",
      label: "hook",
      position: { fileIdentity: file, branchId: "main" },
      entry: {
        branch_id: "main",
        revision,
        ordinal: 0,
        created_at_ns: String(createdAtNs),
        created_at_ms: tsMs,
        record: {
          schema: "nexus.recording.hook.v1",
          kind: "nexus.recording.hook.v1",
          record_id: `rec-${revision}`,
          created_at_ns: String(createdAtNs),
          created_at_ms: tsMs,
          payload: {
            version: 1,
            generation: 1,
            binding: {
              gateway: GW,
              agentId: authority.agentId,
              sessionId: authority.sessionId,
            },
            event: {
              protocol: "hook.v1",
              invocationId: `inv-${revision}`,
              binding: {
                gateway: GW,
                agentId: authority.agentId,
                sessionId: authority.sessionId,
              },
              document: {
                kind,
                data,
              },
            },
          },
        },
      },
    } as unknown as NexusStreamRow["evidence"],
  };
}

function makeFakeContext(
  handlers: (verb: string, args: Record<string, unknown>) => unknown,
) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) =>
    handlers(verb, args ?? {}),
  );
  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: makeChatPlane(),
  } as unknown as PluginContext;
  return { ctx, invoke };
}

describe("PACT head open, 1-2 unrecorded live-tail catch-up, backup-only checkpoint, and instant warm switch", () => {
  afterEach(() => {
    cleanup();
    renderLog.counts = [];
  });

  it("opens from PACT head with 2 unrecorded live rows, then swaps them in place when PACT catches up (zero dupes, identical order)", async () => {
    const pactInitial = [
      pactRow(1, "user_input", "Earlier question", { messageId: "m-1", clientMessageId: "cm-1" }),
      pactRow(2, "text", "Earlier answer", { messageId: "m-2" }),
    ];
    const liveUnrecorded: NexusStreamRow[] = [
      {
        id: "m-3",
        occurrenceId: "m-3",
        messageId: "m-3",
        role: "operator",
        when: 1_797_552_303_000,
        text: "Unrecorded follow-up",
      },
      {
        id: "m-4",
        occurrenceId: "m-4",
        messageId: "m-4",
        role: "agent",
        when: 1_797_552_304_000,
        text: "Unrecorded reply",
      },
    ];
    const pactCatchup = [
      pactRow(3, "user_input", "Unrecorded follow-up", { messageId: "m-3", clientMessageId: "cm-3" }),
      pactRow(4, "text", "Unrecorded reply", { messageId: "m-4" }),
    ];

    let pactCaughtUp = false;
    const { ctx, invoke } = makeFakeContext((verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GW,
          recordingMode: "gateway",
          localOperatorName: "owner",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "triage", kind: "agent", agentId: AUTH_A.agentId, sessionId: AUTH_A.sessionId, presence: "idle" },
          ],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") {
        return { events: liveUnrecorded, live: true, turnActive: false };
      }
      if (verb === "session_transcript") {
        if (!pactCaughtUp) {
          return {
            mode: "replace",
            events: pactInitial,
            has_before: true,
            has_after: false,
            cursors: { before: { row_id: "2:1" }, after: { row_id: "2:2" } },
            head: { root_id: "pact-t1823-file", revision: 2 },
          };
        }
        expect(args.direction).toBe("after");
        expect(args.anchorRootId).toBe("pact-t1823-file");
        return {
          mode: "append",
          events: pactCatchup,
          has_before: true,
          has_after: false,
          cursors: { before: { row_id: "4:1" }, after: { row_id: "4:4" } },
          head: { root_id: "pact-t1823-file", revision: 4 },
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const release = ui.retainSessionObserver("triage", AUTH_A.sessionId, AUTH_A);
      await ui.bootstrapSession("triage", AUTH_A.sessionId, false, AUTH_A);

      // Cold open must request the bounded PACT head (limit: 40), not 80.
      const firstTranscriptCall = invoke.mock.calls.find(([v]) => v === "session_transcript");
      expect(firstTranscriptCall?.[1]).toMatchObject({
        direction: "before",
        limit: 40,
        syncLatest: true,
      });

      const beforeRows = ui.sessionConversationRows("triage", "owner", AUTH_A);
      expect(beforeRows.map((r) => [r.author, r.body])).toEqual([
        ["owner", "Earlier question"],
        ["triage", "Earlier answer"],
        ["owner", "Unrecorded follow-up"],
        ["triage", "Unrecorded reply"],
      ]);
      // First 2 rows are already recorded in PACT; last 2 are live tail rows not yet recorded.
      expect(beforeRows[0]?.rowSource).toBe("pact");
      expect(beforeRows[1]?.rowSource).toBe("pact");
      expect(beforeRows[2]?.rowSource).toBe("live");
      expect(beforeRows[3]?.rowSource).toBe("live");

      // Now PACT catches up and records revisions 3 and 4.
      pactCaughtUp = true;
      await ui.refreshSessionDelta("triage", AUTH_A);

      const afterRows = ui.sessionConversationRows("triage", "owner", AUTH_A);
      // View is identical in count, order, and body — zero duplicates, zero reordering!
      expect(afterRows.map((r) => [r.author, r.body])).toEqual(
        beforeRows.map((r) => [r.author, r.body]),
      );
      // Only status changed: all 4 rows are now recorded in PACT.
      expect(afterRows.map((r) => r.rowSource)).toEqual(["pact", "pact", "pact", "pact"]);
      release();
    } finally {
      ui.dispose();
    }
  });

  it("opens cold session directly from PACT without reloading disk checkpoint, and switches back to warm chat instantly", async () => {
    const firstLaneEvents = [
      pactRow(1, "user_input", "Hello triage", { messageId: "t-1", clientMessageId: "cm-t1" }, AUTH_A, "file-triage"),
      pactRow(2, "text", "Hi Owner from triage", { messageId: "t-2" }, AUTH_A, "file-triage"),
    ];
    const secondLaneEvents = [
      pactRow(1, "user_input", "Hello kernel", { messageId: "k-1", clientMessageId: "cm-k1" }, AUTH_B, "file-kernel"),
      pactRow(2, "text", "Hi Owner from kernel", { messageId: "k-2" }, AUTH_B, "file-kernel"),
    ];

    let holdFirstLaneReturn: Promise<void> | null = null;

    const { ctx, invoke } = makeFakeContext(async (verb, args) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GW,
          recordingMode: "gateway",
          localOperatorName: "owner",
          localOperatorProject: "egregore",
          sourceGeneration: "gen-1",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "triage", kind: "agent", agentId: AUTH_A.agentId, sessionId: AUTH_A.sessionId, presence: "idle", gatewayUrl: GW },
            { name: "kernel", kind: "agent", agentId: AUTH_B.agentId, sessionId: AUTH_B.sessionId, presence: "idle", gatewayUrl: GW },
          ],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], live: true, turnActive: false };
      if (verb === "observe_park" || verb === "observe_stop") return { ok: true };
      if (verb === "queue_snapshot") {
        return { sessionId: String(args.sessionId ?? ""), commands: [], sourceGeneration: "gen-1" };
      }
      if (verb === "chat_cache_read") return { entry: null };
      if (verb === "chat_cache_write") return { ok: true };
      if (verb === "session_transcript") {
        if (args.agentId === AUTH_A.agentId) {
          if (holdFirstLaneReturn) await holdFirstLaneReturn;
          if (args.direction === "after") {
            return {
              mode: "append",
              events: [],
              has_before: false,
              has_after: false,
              cursors: { before: { row_id: "2:1" }, after: { row_id: "2:2" } },
              head: { root_id: "file-triage", revision: 2 },
            };
          }
          return {
            mode: "replace",
            events: firstLaneEvents,
            has_before: false,
            has_after: false,
            cursors: { before: { row_id: "2:1" }, after: { row_id: "2:2" } },
            head: { root_id: "file-triage", revision: 2 },
          };
        }
        return {
          mode: "replace",
          events: secondLaneEvents,
          has_before: false,
          has_after: false,
          cursors: { before: { row_id: "2:1" }, after: { row_id: "2:2" } },
          head: { root_id: "file-kernel", revision: 2 },
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    const readLocalCacheSpy = vi.spyOn(ui, "readLocalChatCache");
    try {
      await ui.store.refresh();
      const Conversation = makeConversation(ui);

      // 1. Cold open triage -> reads PACT head directly, never reloads disk checkpoint cache.
      const view = render(
        <Conversation
          params={{
            mode: "session",
            target: "triage",
            agentId: AUTH_A.agentId,
            sessionId: AUTH_A.sessionId,
            gatewayUrl: GW,
          }}
          active
          updateParams={() => {}}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("Hi Owner from triage")).toBeTruthy();
      });
      expect(readLocalCacheSpy).not.toHaveBeenCalled();
      expect(
        invoke.mock.calls.filter(([v]) => v === "session_transcript_cached"),
      ).toHaveLength(0);

      // 2. Switch to kernel -> triage stays warm in memory.
      view.rerender(
        <Conversation
          params={{
            mode: "session",
            target: "kernel",
            agentId: AUTH_B.agentId,
            sessionId: AUTH_B.sessionId,
            gatewayUrl: GW,
          }}
          active
          updateParams={() => {}}
        />,
      );
      await waitFor(() => {
        expect(screen.getByText("Hi Owner from kernel")).toBeTruthy();
      });

      // 3. Hold triage's background incremental delta in flight and switch BACK to triage:
      // Frame 0 MUST paint triage immediately from memory with zero blank frames and zero checkpoint reload!
      renderLog.counts = [];
      let releaseReturn!: () => void;
      holdFirstLaneReturn = new Promise<void>((resolve) => {
        releaseReturn = resolve;
      });
      view.rerender(
        <Conversation
          params={{
            mode: "session",
            target: "triage",
            agentId: AUTH_A.agentId,
            sessionId: AUTH_A.sessionId,
            gatewayUrl: GW,
          }}
          active
          updateParams={() => {}}
        />,
      );

      // Immediate synchronous paint on switch-back (while network delta is still held!).
      expect(screen.getByText("Hi Owner from triage")).toBeTruthy();
      expect(renderLog.counts.length).toBeGreaterThan(0);
      expect(renderLog.counts.every((count) => count > 0)).toBe(true);
      expect(readLocalCacheSpy).not.toHaveBeenCalled();

      // Background catch-up used lightweight incremental `direction: "after"` with anchorRootId.
      const firstLaneTranscriptCalls = invoke.mock.calls.filter(
        ([v, a]) => v === "session_transcript" && a?.agentId === AUTH_A.agentId,
      );
      expect(firstLaneTranscriptCalls.at(-1)?.[1]).toMatchObject({
        direction: "after",
        anchorRootId: "file-triage",
        anchorSeq: 2,
      });

      await act(async () => {
        holdFirstLaneReturn = null;
        releaseReturn();
      });
      view.unmount();
    } finally {
      ui.dispose();
    }
  });

  it("pactRowWhenMs reads wire-safe created_at_ms and decimal-string created_at_ns when event.when is missing", async () => {
    const makeZeroWhenRow = (
      revision: number,
      text: string,
      entryTs: Record<string, unknown>,
      recordTs: Record<string, unknown> = {},
    ): NexusStreamRow => ({
      id: `pact-t1834:${revision}:0`,
      occurrenceId: `m-t1834-${revision}`,
      messageId: `m-t1834-${revision}`,
      role: "evidence",
      when: 0,
      source: "pact",
      text: "",
      evidence: {
        binding: {
          gateway: GW,
          agentId: AUTH_A.agentId,
          sessionId: AUTH_A.sessionId,
        },
        recordingId: `rec:${AUTH_A.agentId}:${AUTH_A.sessionId}`,
        nativeVersion: null,
        kind: "hook",
        label: "hook",
        position: { fileIdentity: "pact-t1834-file", branchId: "main" },
        entry: {
          branch_id: "main",
          revision,
          ordinal: 0,
          ...entryTs,
          record: {
            schema: "nexus.recording.hook.v1",
            kind: "nexus.recording.hook.v1",
            record_id: `rec-t1834-${revision}`,
            ...recordTs,
            payload: {
              version: 1,
              generation: 1,
              binding: {
                gateway: GW,
                agentId: AUTH_A.agentId,
                sessionId: AUTH_A.sessionId,
              },
              event: {
                protocol: "hook.v1",
                invocationId: `inv-t1834-${revision}`,
                binding: {
                  gateway: GW,
                  agentId: AUTH_A.agentId,
                  sessionId: AUTH_A.sessionId,
                },
                document: {
                  kind: "user_input",
                  data: { id: `m-t1834-${revision}`, clientMessageId: `cm-t1834-${revision}`, text },
                },
              },
            },
          },
        },
      } as unknown as NexusStreamRow["evidence"],
    });

    const pactEvents: NexusStreamRow[] = [
      // 1. Wire-safe created_at_ms integer takes priority
      makeZeroWhenRow(1, "ms row", { created_at_ms: 1_797_552_352_586, created_at_ns: "1797552352586952924" }),
      // 2. Wire-safe 64-bit decimal-string created_at_ns on record (no float rounding)
      makeZeroWhenRow(2, "string ns row", {}, { created_at_ns: "1797552353999123456" }),
      // 3. Sub-ms positive decimal-string created_at_ns clamps to 1ms
      makeZeroWhenRow(3, "sub-ms ns row", { created_at_ns: "500" }),
      // 4. Malformed / negative string created_at_ns rejected fail-closed without throwing
      makeZeroWhenRow(4, "invalid ts row", { created_at_ms: -5, created_at_ns: "-10" }, { created_at_ns: "not-digits" }),
    ];

    const { ctx } = makeFakeContext((verb) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: GW,
          recordingMode: "gateway",
          localOperatorName: "owner",
          localOperatorProject: "egregore",
        };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "triage", kind: "agent", agentId: AUTH_A.agentId, sessionId: AUTH_A.sessionId, presence: "idle" },
          ],
        };
      }
      if (verb === "threads") return { threads: [] };
      if (verb === "runtimes") return { runtimes: [] };
      if (verb === "observe_tail") return { events: [], live: true, turnActive: false };
      if (verb === "session_transcript") {
        return {
          mode: "replace",
          events: pactEvents,
          has_before: false,
          has_after: false,
          cursors: { before: { row_id: "4:1" }, after: { row_id: "4:4" } },
          head: { root_id: "pact-t1834-file", revision: 4 },
        };
      }
      return {};
    });

    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const release = ui.retainSessionObserver("triage", AUTH_A.sessionId, AUTH_A);
      await ui.bootstrapSession("triage", AUTH_A.sessionId, false, AUTH_A);

      const rows = ui.sessionConversationRows("triage", "owner", AUTH_A);
      expect(rows.map((r) => [r.body, r.when])).toEqual([
        ["ms row", 1_797_552_352_586],
        ["string ns row", 1_797_552_353_999],
        ["sub-ms ns row", 1],
        ["invalid ts row", 0],
      ]);
      release();
    } finally {
      ui.dispose();
    }
  });
});
