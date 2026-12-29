// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CommentEntry } from "@/runtime/types/comments";
import { commentEntryView } from "@/ports/comments/commentEntries";
import { agentAnswers } from "@/host/agentAnswers";
import { commentDelivery } from "@/host/commentDelivery";
import { INBOX, type LensStoreTransport } from "@/threads/storage/transport";
import { CommentDeliveryNote } from "./CommentThreadParts";

afterEach(cleanup);

function makeStore(
  receipts: Array<Record<string, unknown>>,
  recipients: Array<Record<string, unknown>>,
  inbox: Array<Record<string, unknown>> = [],
) {
  let seq = 1;
  let revision = 1;
  const store = {
    read: vi.fn(async (req: { table: string; filter?: Array<{ col: string; op: string; value: unknown }>; offset?: number }) => {
      const source =
        req.table === INBOX
          ? inbox
          : req.table === "comment_entry_receipts"
            ? receipts
            : req.table === "comment_entry_recipients"
              ? recipients
              : req.table === "ref_counters"
                ? [{ name: "answers_before_inbox", value: 1 }]
                : [];
      const filtered = source.filter(row =>
        (req.filter ?? []).every(f => {
          if (f.op === "eq") return row[f.col] === f.value;
          if (f.op === "in" && Array.isArray(f.value)) return f.value.includes(row[f.col]);
          return true;
        }),
      );
      const offset = req.offset ?? 0;
      return { rows: filtered.slice(offset), truncated: false, seq, revision, bootEpoch: "e1", elapsedMs: 1 };
    }),
    batch: vi.fn(async (req: { operations: Array<{ op: string; table: string; filter?: Array<{ col: string; op: string; value: unknown }> }> }) => {
      revision++;
      seq++;
      for (const op of req.operations) {
        if (op.op === "delete" && op.table === INBOX && op.filter?.length) {
          for (let i = inbox.length - 1; i >= 0; i--) {
            const match = op.filter.every(f =>
              f.op === "in" && Array.isArray(f.value) ? f.value.includes(inbox[i]![f.col]) : inbox[i]![f.col] === f.value,
            );
            if (match) inbox.splice(i, 1);
          }
        }
      }
      return { seq, revision, bootEpoch: "e1", elapsedMs: 1 };
    }),
    changes: vi.fn(),
  };
  return store as unknown as LensStoreTransport & { batch: ReturnType<typeof vi.fn>; changes: ReturnType<typeof vi.fn> };
}

describe("post-acceptance comment delivery settlement", () => {
  it("records an unknown receipt on the exact comment message ID and recipient", async () => {
    const record = vi.fn(async () => ({}));
    const store = makeStore(
      [
        { entry_recipient_id: "snap_1", number: 1, state: "accepted_by_bus", message_id: "m_comment_1" },
        { entry_recipient_id: "snap_2", number: 1, state: "accepted_by_bus", message_id: "m_comment_2" },
      ],
      [
        { id: "snap_1", kind: "nexus-agent", target_id: "a_scout", session_id: "s_scout" },
        { id: "snap_2", kind: "nexus-agent", target_id: "a_scout", session_id: "s_scout" },
      ],
    );
    const delivery = commentDelivery({
      messages: {} as never,
      source: () => "http://127.0.0.1:4100",
      person: async () => ({ id: "h_1", name: "Operator" }),
      address: vi.fn(),
      addressTogether: vi.fn(),
      record,
      elsewhere: vi.fn(),
      still: vi.fn(async () => null),
      prepare: vi.fn(async () => {}),
      live: () => true,
      warn: vi.fn(),
    });

    // An ordinary DM failure (different message_id) to the same agent must NOT touch any comment.
    const ignored = await delivery.settled(store, {
      messageId: "m_chat_dm_999",
      recipientId: "a_scout",
      outcome: "failed",
      reason: "offline",
      code: "target_unreachable",
      settledAt: Date.now(),
    });
    expect(ignored).toBe(false);
    expect(record).not.toHaveBeenCalled();

    // Settlement for the exact comment message_id records an unknown receipt on snap_1 only.
    const recorded = await delivery.settled(store, {
      messageId: "m_comment_1",
      recipientId: "a_scout",
      outcome: "unknown",
      reason: "native response source readiness timed out",
      code: "completion_timeout",
      settledAt: Date.now(),
    });
    expect(recorded).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith("snap_1", {
      state: "unknown",
      provider_id: "lens.nexus",
      message_id: "m_comment_1",
      detail: "native response source readiness timed out",
    });
  });

  it("keeps a fresh unmatched settlement until the accepted receipt lands, and drops expired non-comment settlements", async () => {
    const receipts: Array<Record<string, unknown>> = [];
    const recipients = [{ id: "snap_1", kind: "nexus-agent", target_id: "a_scout", session_id: "s_scout" }];
    const now = Date.now();
    const inbox: Array<Record<string, unknown>> = [
      {
        position: 1,
        kind: "settled",
        message_id: "m_raced",
        recipient: "a_scout",
        outcome: "unknown",
        reason: "native response source readiness timed out",
        code: "completion_timeout",
        created_at_ms: now,
      },
      {
        position: 2,
        kind: "settled",
        message_id: "m_old_dm",
        recipient: "a_scout",
        outcome: "failed",
        reason: "offline",
        code: "target_unreachable",
        created_at_ms: now - 10 * 60 * 1000,
      },
    ];
    const store = makeStore(receipts, recipients, inbox);
    const record = vi.fn(async () => ({}));
    const delivery = commentDelivery({
      messages: {} as never,
      source: () => "http://127.0.0.1:4100",
      person: async () => ({ id: "h_1", name: "Operator" }),
      address: vi.fn(),
      addressTogether: vi.fn(),
      record,
      elsewhere: vi.fn(),
      still: vi.fn(async () => null),
      prepare: vi.fn(async () => {}),
      live: () => true,
      warn: vi.fn(),
    });

    const controller = new AbortController();
    let pass = 0;
    store.changes.mockImplementation(async (req: { subject?: string }) => {
      if (!req.subject) return { latestSeq: 1, bootEpoch: "e1" };
      pass++;
      if (pass === 1) {
        // After pass 1: expired DM (pos 2) was deleted, fresh raced notice (pos 1) stayed in inbox.
        expect(inbox.map(r => r.position)).toEqual([1]);
        expect(record).not.toHaveBeenCalled();
        // Now Lens finishes writing the accepted_by_bus receipt.
        receipts.push({ entry_recipient_id: "snap_1", number: 1, state: "accepted_by_bus", message_id: "m_raced" });
        return { nextSeq: 2, gap: false };
      }
      controller.abort();
      return { nextSeq: 3, gap: false };
    });

    const runner = agentAnswers({
      store,
      source: "http://127.0.0.1:4100",
      messages: { after: vi.fn() },
      person: async () => ({ id: "h_1" }),
      live: () => !controller.signal.aborted,
      signal: controller.signal,
      resolve: vi.fn(),
      placement: vi.fn(),
      deliverySettled: notice => delivery.settled(store, notice),
      warn: vi.fn(),
    });
    await runner.run();

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith("snap_1", {
      state: "unknown",
      provider_id: "lens.nexus",
      message_id: "m_raced",
      detail: "native response source readiness timed out",
    });
    expect(inbox).toEqual([]);
  });

  it("renders Not sure it arrived through the real commentEntryView port mapper and asks before resending", () => {
    const onSend = vi.fn();
    const storedEntry = {
      id: "e_1",
      ref: "TH-1#1",
      number: 1,
      thread_id: "th_1",
      kind: "human",
      body: "Check this",
      author: { id: "h_1", label: "Operator" },
      created_at: 1_700_000_000,
      recipients: [
        {
          id: "snap_1",
          thread_recipient_id: null,
          label: "@scout",
          recipient: { project_id: "p_1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_scout" },
          delivery: {
            state: "unknown",
            provider_id: "lens.nexus",
            message_id: "m_comment_1",
            detail: "native response source readiness timed out",
            recorded_at: 1_700_000_030,
          },
        },
      ],
    } as unknown as CommentEntry;

    const view = commentEntryView(storedEntry);
    expect(view.delivery[0]?.messageId).toBe("m_comment_1");

    render(
      <CommentDeliveryNote
        entry={view}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: [{ label: "scout", role: "mention", ok: true, error: null }],
          onSend,
        }}
      />,
    );

    expect(screen.queryByText(/Sent to/)).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Not sure it arrived at @scout");
    expect(status.textContent).toContain("native response source readiness timed out");

    fireEvent.click(screen.getByRole("button", { name: "Send again to @scout" }));
    expect(onSend).not.toHaveBeenCalled();
    expect(status.textContent).toContain("@scout may have it already. Send it anyway?");

    fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("hides Send when the recipient was deleted", () => {
    const onSend = vi.fn();
    const storedEntry = {
      id: "e_2",
      ref: "TH-1#2",
      number: 2,
      thread_id: "th_1",
      kind: "human",
      body: "Follow-up",
      author: { id: "h_1", label: "Operator" },
      created_at: 1_700_000_000,
      recipients: [
        {
          id: "snap_2",
          thread_recipient_id: null,
          label: "@gone",
          recipient: { project_id: "p_1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_gone" },
          delivery: {
            state: "failed",
            provider_id: "lens.nexus",
            message_id: "m_comment_2",
            detail: "Recipient has been deleted.",
            recorded_at: 1_700_000_031,
          },
        },
      ],
    } as unknown as CommentEntry;

    const view = commentEntryView(storedEntry);

    render(
      <CommentDeliveryNote
        entry={view}
        controls={{
          nameForRecipient: () => "gone",
          sendingTo: null,
          outcomes: null,
          onSend,
        }}
      />,
    );

    expect(screen.getByText(/Not sent to @gone: Recipient has been deleted\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Send/ })).toBeNull();
  });
});

describe("three-state comment delivery presentation and host recording", () => {
  function entryWithReceipt(state: "accepted_by_bus" | "delivered" | "failed" | "unknown", detail = "") {
    return commentEntryView({
      id: "e_state_1",
      ref: "TH-1#1",
      number: 1,
      thread_id: "th_1",
      kind: "note",
      source: "local_user",
      body: "Please check",
      author: { type: "user", id: "h_1", label: "Operator" },
      created_at: 1_700_000_000,
      recipients: [
        {
          id: "snap_1",
          thread_recipient_id: null,
          label: "@scout",
          recipient: { project_id: "p_1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_scout" },
          delivery: {
            state,
            provider_id: "lens.nexus",
            message_id: "m_comment_1",
            detail,
            recorded_at: 1_700_000_030,
          },
        },
      ],
    } as unknown as CommentEntry);
  }

  it("keeps delivered settlement ignored in host when deliveryStatesEnabled is off by default", async () => {
    const record = vi.fn(async () => ({}));
    const store = makeStore(
      [{ entry_recipient_id: "snap_1", number: 1, state: "accepted_by_bus", message_id: "m_comment_1" }],
      [{ id: "snap_1", kind: "nexus-agent", target_id: "a_scout", session_id: "s_scout" }],
    );
    const delivery = commentDelivery({
      messages: {} as never,
      source: () => "http://127.0.0.1:4100",
      person: async () => ({ id: "h_1", name: "Operator" }),
      address: vi.fn(),
      addressTogether: vi.fn(),
      record,
      elsewhere: vi.fn(),
      still: vi.fn(async () => null),
      prepare: vi.fn(async () => {}),
      live: () => true,
      warn: vi.fn(),
    });

    const settled = await delivery.settled(store, {
      messageId: "m_comment_1",
      recipientId: "a_scout",
      outcome: "delivered",
      reason: null,
      code: null,
      settledAt: Date.now(),
    });
    expect(settled).toBe(true);
    expect(record).not.toHaveBeenCalled();
  });

  it("records a delivered receipt when deliveryStatesEnabled is true and guards against stale or unmatched notices", async () => {
    const record = vi.fn(async () => ({}));
    const receipts: Array<Record<string, unknown>> = [
      { entry_recipient_id: "snap_1", number: 1, state: "accepted_by_bus", message_id: "m_comment_1" },
    ];
    const store = makeStore(
      receipts,
      [{ id: "snap_1", kind: "nexus-agent", target_id: "a_scout", session_id: "s_scout" }],
    );
    const delivery = commentDelivery({
      messages: {} as never,
      source: () => "http://127.0.0.1:4100",
      person: async () => ({ id: "h_1", name: "Operator" }),
      address: vi.fn(),
      addressTogether: vi.fn(),
      record,
      elsewhere: vi.fn(),
      still: vi.fn(async () => null),
      prepare: vi.fn(async () => {}),
      live: () => true,
      warn: vi.fn(),
      deliveryStatesEnabled: true,
    });

    const unmatched = await delivery.settled(store, {
      messageId: "m_other",
      recipientId: "a_scout",
      outcome: "delivered",
      reason: null,
      code: null,
      settledAt: Date.now(),
    });
    expect(unmatched).toBe(false);
    expect(record).not.toHaveBeenCalled();

    const recorded = await delivery.settled(store, {
      messageId: "m_comment_1",
      recipientId: "a_scout",
      outcome: "delivered",
      reason: null,
      code: null,
      settledAt: Date.now(),
    });
    expect(recorded).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith("snap_1", {
      state: "delivered",
      provider_id: "lens.nexus",
      message_id: "m_comment_1",
      detail: "",
    });

    // Stale notice after a newer receipt must not overwrite or append again.
    receipts.unshift({ entry_recipient_id: "snap_1", number: 2, state: "delivered", message_id: "m_comment_1" });
    const stale = await delivery.settled(store, {
      messageId: "m_comment_1",
      recipientId: "a_scout",
      outcome: "delivered",
      reason: null,
      code: null,
      settledAt: Date.now(),
    });
    expect(stale).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("renders legacy Sent to copy for both accepted_by_bus and delivered when deliveryStates capability is off", () => {
    const acceptedView = entryWithReceipt("accepted_by_bus");
    const deliveredView = entryWithReceipt("delivered");
    expect(deliveredView.delivery[0]?.state).toBe("delivered");

    const { rerender } = render(
      <CommentDeliveryNote
        entry={acceptedView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          isRecipientBusy: () => true,
        }}
      />,
    );
    expect(screen.getByText(/Sent to @scout/)).toBeTruthy();
    expect(screen.queryByText(/Waiting/)).toBeNull();
    expect(screen.queryByText(/Taken by Nexus/)).toBeNull();

    rerender(
      <CommentDeliveryNote
        entry={deliveredView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          capabilities: { deliveryStates: false },
        }}
      />,
    );
    expect(screen.getByText(/Sent to @scout/)).toBeTruthy();
    expect(screen.queryByText(/With @scout/)).toBeNull();
  });

  it("renders Taken, Waiting because busy, and With agent when deliveryStates capability is on", () => {
    const acceptedView = entryWithReceipt("accepted_by_bus");
    const deliveredView = entryWithReceipt("delivered");
    const uncertainView = entryWithReceipt("unknown", "timed out");

    const { rerender } = render(
      <CommentDeliveryNote
        entry={acceptedView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          capabilities: { deliveryStates: true },
          isRecipientBusy: () => false,
        }}
      />,
    );
    const takenEl = screen.getByText("Taken by Nexus for @scout");
    expect(takenEl.getAttribute("title")).toBe("@scout: Taken by Nexus · m_comment_1");

    rerender(
      <CommentDeliveryNote
        entry={acceptedView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          capabilities: { deliveryStates: true },
          isRecipientBusy: (recipient) => recipient === "a_scout",
        }}
      />,
    );
    const busyEl = screen.getByText("Waiting — @scout is busy");
    expect(busyEl.getAttribute("title")).toBe("@scout: Waiting because the agent is busy · m_comment_1");

    rerender(
      <CommentDeliveryNote
        entry={deliveredView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          capabilities: { deliveryStates: true },
          isRecipientBusy: () => true,
        }}
      />,
    );
    const deliveredEl = screen.getByText(/With @scout/);
    expect(deliveredEl.getAttribute("title")).toBe("@scout: With agent · m_comment_1");

    rerender(
      <CommentDeliveryNote
        entry={uncertainView}
        controls={{
          nameForRecipient: () => "scout",
          sendingTo: null,
          outcomes: null,
          capabilities: { deliveryStates: true },
          onSend: vi.fn(),
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Not sure it arrived at @scout");
  });

  it("propagates live deliveryStates updates through sharedComments and runtimeCommentsPort into UI without reload", async () => {
    const { useEffect, useState } = await import("react");
    const { act } = await import("@testing-library/react");
    const { sharedComments } = await import("@/runtime/implementations/sharedComments");
    const { createRuntimeCommentsPort } = await import("@/ports/comments/runtimeCommentsPort");

    let pushCaps: ((caps: { readonly deliveryStates: boolean }) => void) | null = null;
    const bridge = {
      deliveryStates: false,
      operations: ["listThreads"],
      call: async () => ({ ok: true as const, value: { threads: [], threads_before: null, last_sent: null } }),
      watch: () => () => {},
      boardChanged: () => {},
      onCapabilities(changed: (caps: { readonly deliveryStates: boolean }) => void) {
        pushCaps = changed;
        return () => { pushCaps = null; };
      },
    };
    const runtime = sharedComments({ review: {} } as never, bridge);
    const port = createRuntimeCommentsPort(runtime);
    const acceptedView = entryWithReceipt("accepted_by_bus");

    function LiveNote() {
      const [caps, setCaps] = useState(port.capabilities);
      useEffect(() => port.subscribeCapabilities?.((next) => setCaps(next)), []);
      return (
        <CommentDeliveryNote
          entry={acceptedView}
          controls={{
            nameForRecipient: () => "scout",
            sendingTo: null,
            outcomes: null,
            capabilities: caps,
            isRecipientBusy: () => false,
          }}
        />
      );
    }

    const { unmount } = render(<LiveNote />);
    expect(screen.getByText("Sent to @scout")).toBeTruthy();

    await act(async () => { pushCaps!({ deliveryStates: true }); });
    expect(port.capabilities?.deliveryStates).toBe(true);
    expect(screen.getByText("Taken by Nexus for @scout")).toBeTruthy();

    await act(async () => { pushCaps!({ deliveryStates: false }); });
    expect(port.capabilities?.deliveryStates).toBe(false);
    expect(screen.getByText("Sent to @scout")).toBeTruthy();

    unmount();
    expect(pushCaps).toBeNull();
  });
});
