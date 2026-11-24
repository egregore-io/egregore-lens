// @vitest-environment jsdom
// "Send to <agent>" for a decision's note (C40 decision host): the same
// thread, append, admission, provider send and receipt a person's first
// comment and Send take in DecisionDiscussion, through the REAL comments
// port, runtime bindings and the fake backend, with a host delivery whose
// provider send is a test double.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { addCommentRecipient, closeCommentThread, openCommentThread } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { useDecisionNoteSender, type DecisionNoteSenderInput } from "./useDecisionNoteSender";

const backend = createFakeActionItemsBackend();

const TRISHA: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "trisha",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_trisha" },
  state: "online",
};
const BOB: CommentDeliveryTarget = {
  linkId: "link-b",
  label: "bob",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_bob" },
  state: "online",
};

function delivery(
  fields: Partial<CommentDelivery> = {},
  answer: CommentDeliveryOutcome = { status: "accepted", providerId: "lens.nexus", messageId: "m_42" },
): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => answer);
  return {
    targets: [TRISHA, BOB], projectManagerLinkId: TRISHA.linkId, assigneeLinkId: null, unavailableReason: null,
    ...fields, send,
  } as never;
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

function seed(projectId = "p1") {
  return backend.seedDecision({ project_id: projectId, title: "Pick a database" });
}

async function mounted(input: DecisionNoteSenderInput) {
  const view = renderHook((props: DecisionNoteSenderInput) => useDecisionNoteSender(props), { initialProps: input });
  await waitFor(() => expect(view.result.current.ready).toBe(true));
  return view;
}

async function send(view: Awaited<ReturnType<typeof mounted>>, text: string) {
  let outcome: Awaited<ReturnType<ReturnType<typeof useDecisionNoteSender>["send"]>> | undefined;
  await act(async () => {
    outcome = await view.result.current.send(text);
  });
  return outcome!;
}

beforeEach(() => {
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("useDecisionNoteSender", () => {
  it("opens a thread when the decision has none and sends the note to the project manager", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current.recipientLabel).toBe("trisha");

    expect(await send(view, "Approved: SQLite. Go ahead.")).toEqual({ ok: true, threadRef: "TH-1" });
    expect(wire("comments.thread_open")).toEqual([
      { subject: { kind: "decision", v: 1, decisionId: decision.id }, expect_project_id: "p1" },
    ]);
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "Approved: SQLite. Go ahead." }]);
    expect(wire("comments.recipient_add")).toEqual([{
      thread_id: "thread-1",
      recipient: { project_id: "p1", kind: "nexus-agent", source: TRISHA.recipient.source, target_id: "a_trisha" },
    }]);
    expect(wire("comments.entry_admit")).toEqual([
      { entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-1", label: "trisha" }] },
    ]);
    expect(host.send).toHaveBeenCalledTimes(1);
    const [target, message] = host.send.mock.calls[0] as [CommentDeliveryTarget, { text: string; key: string }];
    expect(target.linkId).toBe(TRISHA.linkId);
    expect(message.key).toBe("lens-comment:snap-1");
    expect(JSON.parse(message.text).payload).toMatchObject({
      id: `${decision.ref}/TH-1`, type: "decision", seq: 0, content: "Approved: SQLite. Go ahead.",
    });
    expect(backend.comments.receipts.map(({ state, message_id }) => [state, message_id])).toEqual([["accepted_by_bus", "m_42"]]);
  });

  it("reuses the decision's most recent open thread and its one current recipient", async () => {
    const decision = seed();
    const subject = { kind: "decision" as const, v: 1 as const, decisionId: decision.id };
    await openCommentThread(subject);
    const recent = await openCommentThread(subject);
    await addCommentRecipient(recent.id, {
      project_id: "p1", kind: BOB.recipient.kind, source: BOB.recipient.source, target_id: BOB.recipient.targetId,
    });
    await closeCommentThread((await openCommentThread(subject)).id);
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current.recipientLabel).toBe("bob");
    backend.state.calls.length = 0;

    expect(await send(view, "Changed to Postgres.")).toEqual({ ok: true, threadRef: recent.ref });
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append")).toEqual([{ thread_id: recent.id, kind: "note", body: "Changed to Postgres." }]);
    expect((host.send.mock.calls[0] as [CommentDeliveryTarget])[0].linkId).toBe(BOB.linkId);
  });

  it("says saved but not sent, with the provider's reason, and records the refusal as the receipt", async () => {
    const decision = seed();
    const host = delivery({}, { status: "refused", reason: "Nexus is not connected" });
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    const outcome = await send(view, "Approved.");
    expect(outcome).toMatchObject({ ok: false, saved: true });
    expect(outcome.ok === false && outcome.message).toContain("Nexus is not connected");
    expect(outcome.ok === false && outcome.message).toContain("TH-1#1");
    expect(wire("comments.entry_append")).toHaveLength(1);
    expect(backend.comments.receipts.map(({ state, detail }) => [state, detail])).toEqual([["failed", "Nexus is not connected"]]);
  });

  it("refuses a decision in another project, or one that is gone, with nothing written or sent", async () => {
    const elsewhere = seed("p2");
    const host = delivery();
    const view = await mounted({ decisionId: elsewhere.id, decisionRef: elsewhere.ref, projectId: "p1", delivery: host });
    const outcome = await send(view, "Approved.");
    expect(outcome).toMatchObject({ ok: false, saved: false });
    expect(outcome.ok === false && outcome.message).toContain(`${elsewhere.ref} belongs to another project`);

    const gone = seed();
    view.rerender({ decisionId: gone.id, decisionRef: gone.ref, projectId: "p1", delivery: host });
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    backend.decisions.delete(gone.id);
    const missing = await send(view, "Approved.");
    expect(missing).toMatchObject({ ok: false, saved: false });
    expect(missing.ok === false && missing.message).toContain("no longer exists");

    expect(backend.comments.threads.size).toBe(0);
    expect(wire("comments.entry_append")).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("with no recipient names none and saves the note only, saying it was not sent", async () => {
    const decision = seed();
    const reason = "No agent is linked to this project yet.";
    for (const host of [delivery({ targets: [], projectManagerLinkId: null, unavailableReason: reason }), null]) {
      backend.comments.reset();
      backend.state.calls.length = 0;
      const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
      expect(view.result.current.recipientLabel).toBeNull();
      const outcome = await send(view, "Noted.");
      expect(outcome).toMatchObject({ ok: false, saved: true });
      expect(outcome.ok === false && outcome.message).toMatch(/^Saved as TH-1#1\. Not sent to an agent/);
      if (host) expect(outcome.ok === false && outcome.message).toContain(reason);
      expect(wire("comments.entry_append")).toHaveLength(1);
      expect(wire("comments.recipient_add")).toEqual([]);
      expect(wire("comments.entry_admit")).toEqual([]);
      view.unmount();
    }
  });

  it("never sends on stale evidence: not before its reads, nor to a recipient that changed since it was shown", async () => {
    const decision = seed();
    backend.comments.hold("comments.threads_list");
    const host = delivery();
    const initialProps: DecisionNoteSenderInput = {
      decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host,
    };
    const view = renderHook((props: DecisionNoteSenderInput) => useDecisionNoteSender(props), { initialProps });
    expect(view.result.current.ready).toBe(false);
    let early: Awaited<ReturnType<ReturnType<typeof useDecisionNoteSender>["send"]>> | undefined;
    await act(async () => {
      early = await view.result.current.send("Too soon");
    });
    expect(early).toMatchObject({ ok: false, saved: false });
    backend.comments.stopHolding("comments.threads_list");
    backend.comments.release("comments.threads_list");
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(view.result.current.recipientLabel).toBe("trisha");

    // Another window gives the decision a thread addressed to bob after the label was shown.
    const other = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    await addCommentRecipient(other.id, {
      project_id: "p1", kind: BOB.recipient.kind, source: BOB.recipient.source, target_id: BOB.recipient.targetId,
    });
    const stale = await send(view, "Approved.");
    expect(stale).toMatchObject({ ok: false, saved: false });
    expect(wire("comments.entry_append")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });
});
