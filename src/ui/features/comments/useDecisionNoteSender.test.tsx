// @vitest-environment jsdom
// "Send to <agent>" for a decision's note (C40 decision host): the same
// owner, thread, append, registration, admission, provider send and receipt
// a person's first comment and Send take in DecisionDiscussion, under the
// panel's explicit-choice rules (the click's exact link on every new store
// write, membership proved before each registration and admission), through
// the REAL comments port, runtime bindings and the fake backend, with a host
// delivery whose provider send is a test double.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  closeCommentThread,
  openCommentThread,
  removeCommentRecipient,
} from "@/runtime/implementations/tauriDomains";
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
import { CHOOSE_SEVERAL } from "./recipientDecision";
import { useDecisionNoteSender, type DecisionNoteSenderInput } from "./useDecisionNoteSender";

const backend = createFakeActionItemsBackend();

const COORDINATOR: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "triage",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  state: "online",
};
const WORKER: CommentDeliveryTarget = {
  linkId: "link-b",
  label: "bravo",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_bravo" },
  state: "online",
};

/** A target's identity as the store holds it. */
function stored(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}
const COORDINATOR_LINK = { link_id: COORDINATOR.linkId, recipient: stored(COORDINATOR) };
const BOARD_LINK = { link_id: WORKER.linkId, recipient: stored(WORKER) };

function delivery(
  fields: Partial<CommentDelivery> = {},
  answer: CommentDeliveryOutcome = { status: "accepted", providerId: "lens.nexus", messageId: "m_42" },
): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => answer);
  return {
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, assigneeLinkId: null, unavailableReason: null,
    ...fields, send,
  } as never;
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

function seed(projectId = "p1") {
  return backend.seedDecision({ project_id: projectId, title: "Pick a database" });
}

function subjectOf(decision: { id: string }) {
  return { kind: "decision" as const, v: 1 as const, decisionId: decision.id };
}

type Result = Awaited<ReturnType<ReturnType<typeof useDecisionNoteSender>["send"]>>;

async function mounted(input: DecisionNoteSenderInput) {
  const view = renderHook((props: DecisionNoteSenderInput) => useDecisionNoteSender(props), { initialProps: input });
  await waitFor(() => expect(view.result.current.ready).toBe(true));
  return view;
}

async function send(view: { result: { current: ReturnType<typeof useDecisionNoteSender> } }, text: string): Promise<Result> {
  let outcome: Result | undefined;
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
  it("opens a thread when the decision has none and adds and sends to the project manager with the chosen link", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    // As the panel's "Add triage to thread and send": the button must say it adds.
    expect(view.result.current).toMatchObject({ recipientLabel: "triage", registers: true, note: null });

    expect(await send(view, "Approved: SQLite. Go ahead.")).toEqual({ ok: true, threadRef: "TH-1" });
    expect(wire("comments.thread_open")).toEqual([
      { subject: subjectOf(decision), expect_project_id: "p1" },
    ]);
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "Approved: SQLite. Go ahead." }]);
    // The click's exact link (id and identity) and the proved membership on every new store write.
    expect(wire("comments.recipient_add")).toEqual([{
      thread_id: "thread-1", recipient: stored(COORDINATOR),
      expected_membership: { active: [], removed: [] }, expected_links: [COORDINATOR_LINK],
    }]);
    expect(wire("comments.entry_admit")).toEqual([{
      entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-1", label: "triage" }],
      expected_membership: { active: ["recipient-1"], removed: [] }, expected_links: [COORDINATOR_LINK],
    }]);
    expect(host.send).toHaveBeenCalledTimes(1);
    const [target, message] = host.send.mock.calls[0] as [CommentDeliveryTarget, { text: string; key: string }];
    expect(target.linkId).toBe(COORDINATOR.linkId);
    expect(message.key).toBe("lens-comment:snap-1");
    expect(JSON.parse(message.text).payload).toMatchObject({
      id: `${decision.ref}/TH-1`, type: "decision", seq: 0, content: "Approved: SQLite. Go ahead.",
    });
    expect(backend.comments.receipts.map(({ state, message_id }) => [state, message_id])).toEqual([["accepted_by_bus", "m_42"]]);
  });

  it("reuses the decision's most recent open thread and sends through its one registered row", async () => {
    const decision = seed();
    await openCommentThread(subjectOf(decision));
    const recent = await openCommentThread(subjectOf(decision));
    const board = await addCommentRecipient(recent.id, stored(WORKER));
    await closeCommentThread((await openCommentThread(subjectOf(decision))).id);
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current).toMatchObject({ recipientLabel: "bravo", registers: false });
    backend.state.calls.length = 0;

    expect(await send(view, "Changed to Postgres.")).toEqual({ ok: true, threadRef: recent.ref });
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append")).toEqual([{ thread_id: recent.id, kind: "note", body: "Changed to Postgres." }]);
    // A registered recipient is admitted through its row, never added again.
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([{
      entry_id: expect.any(String), recipients: [{ thread_recipient_id: board.id, label: "bravo" }],
      expected_membership: { active: [board.id], removed: [] }, expected_links: [BOARD_LINK],
    }]);
    expect((host.send.mock.calls[0] as [CommentDeliveryTarget])[0].linkId).toBe(WORKER.linkId);
  });

  it("names no default when several are on the thread and writes nothing", async () => {
    const decision = seed();
    const thread = await openCommentThread(subjectOf(decision));
    await addCommentRecipient(thread.id, stored(WORKER));
    await addCommentRecipient(thread.id, stored(COORDINATOR));
    const host = delivery();
    const view = renderHook((props: DecisionNoteSenderInput) => useDecisionNoteSender(props), {
      initialProps: { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host },
    });
    await waitFor(() => expect(view.result.current.note).toBe(CHOOSE_SEVERAL));
    expect(view.result.current).toMatchObject({ ready: false, recipientLabel: null });
    backend.state.calls.length = 0;
    expect(await send(view, "Approved.")).toEqual({ ok: false, saved: false, message: CHOOSE_SEVERAL });
    expect(wire("comments.entry_append")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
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

  it("refuses with nothing written when the decision's existing thread is in another project than shown", async () => {
    const elsewhere = seed("p2");
    await openCommentThread(subjectOf(elsewhere));
    const host = delivery();
    const view = await mounted({ decisionId: elsewhere.id, decisionRef: elsewhere.ref, projectId: "p1", delivery: host });
    backend.state.calls.length = 0;
    expect(await send(view, "Approved.")).toEqual({
      ok: false, saved: false, message: `Not saved: ${elsewhere.ref} belongs to another project.`,
    });
    expect(wire("comments.entry_append")).toEqual([]);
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

  it("writes nothing before its reads", async () => {
    const decision = seed();
    backend.comments.hold("comments.threads_list");
    const host = delivery();
    const initialProps: DecisionNoteSenderInput = {
      decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host,
    };
    const view = renderHook((props: DecisionNoteSenderInput) => useDecisionNoteSender(props), { initialProps });
    expect(view.result.current.ready).toBe(false);
    expect(await send(view, "Too soon")).toMatchObject({ ok: false, saved: false });
    backend.comments.stopHolding("comments.threads_list");
    backend.comments.release("comments.threads_list");
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append")).toEqual([]);
  });

  it("sends nothing to a link replaced since it was shown: the store refuses, nothing is added or admitted", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    // Triage is relinked elsewhere: her identity's current link is another id.
    backend.comments.setLinks([{ linkId: "link-t2", recipient: stored(COORDINATOR) }, { linkId: WORKER.linkId, recipient: stored(WORKER) }]);
    const outcome = await send(view, "Approved.");
    expect(outcome).toMatchObject({ ok: false, saved: true });
    expect(outcome.ok === false && outcome.message).toContain("triage is no longer linked");
    expect(wire("comments.recipient_add")).toEqual([expect.objectContaining({ expected_links: [COORDINATOR_LINK] })]);
    expect([...backend.comments.threads.values()].flatMap((thread) => thread.recipients)).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("sends nothing when someone else changed who the thread goes to since it was shown", async () => {
    const decision = seed();
    const thread = await openCommentThread(subjectOf(decision));
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current).toMatchObject({ recipientLabel: "triage", registers: true });
    // Another window adds bravo to that thread; this view has not seen it.
    await addCommentRecipient(thread.id, stored(WORKER));
    backend.state.calls.length = 0;
    const outcome = await send(view, "Approved.");
    expect(outcome).toMatchObject({ ok: false, saved: true });
    expect(outcome.ok === false && outcome.message).toContain("who this thread goes to changed");
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });
});

describe("useDecisionNoteSender: the recipient held from the click", () => {
  const CHANGED = "Not sent: who this goes to changed after you clicked. Nothing was written.";

  function nothingWritten(host: { send: ReturnType<typeof vi.fn> }) {
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append")).toEqual([]);
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  }

  async function sendExpecting(
    view: { result: { current: ReturnType<typeof useDecisionNoteSender> } },
    text: string,
    recipientKey: string | null,
  ): Promise<Result> {
    let outcome: Result | undefined;
    await act(async () => {
      outcome = await view.result.current.send(text, { recipientKey });
    });
    return outcome!;
  }

  it("sends as before when the recipient is the one held from the click", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    const held = view.result.current.recipientKey;
    expect(held).not.toBeNull();
    expect(await sendExpecting(view, "Approved.", held)).toEqual({ ok: true, threadRef: "TH-1" });
    expect(host.send).toHaveBeenCalledTimes(1);
    expect((host.send.mock.calls[0] as [CommentDeliveryTarget])[0].linkId).toBe(COORDINATOR.linkId);
  });

  it("writes nothing when the default changed to another agent between the click and the send", async () => {
    const decision = seed();
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current.recipientLabel).toBe("triage");
    const held = view.result.current.recipientKey;
    // The project's manager becomes bravo after the click, before the send.
    view.rerender({ ...props, delivery: { ...host, projectManagerLinkId: WORKER.linkId } });
    await waitFor(() => expect(view.result.current.recipientLabel).toBe("bravo"));
    backend.state.calls.length = 0;
    expect(await sendExpecting(view, "Approved.", held)).toEqual({ ok: false, saved: false, message: CHANGED });
    nothingWritten(host);
  });

  it("writes nothing when nobody was to be told at the click and someone is now", async () => {
    const decision = seed();
    const nobody = delivery({ targets: [], projectManagerLinkId: null, unavailableReason: "No agent is linked to this project yet." });
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: nobody };
    const view = await mounted(props);
    expect(view.result.current.recipientKey).toBeNull();
    const host = delivery();
    view.rerender({ ...props, delivery: host });
    await waitFor(() => expect(view.result.current.recipientLabel).toBe("triage"));
    backend.state.calls.length = 0;
    expect(await sendExpecting(view, "Noted.", null)).toEqual({ ok: false, saved: false, message: CHANGED });
    nothingWritten(host);
    expect(nobody.send).not.toHaveBeenCalled();
  });

  it("writes nothing when the same agent would now be added to the thread, which the click did not say", async () => {
    const decision = seed();
    const thread = await openCommentThread(subjectOf(decision));
    await addCommentRecipient(thread.id, stored(WORKER));
    const host = delivery({ projectManagerLinkId: WORKER.linkId });
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current).toMatchObject({ recipientLabel: "bravo", registers: false });
    const held = view.result.current.recipientKey;
    // Another window closes that thread: the next note would open one and ADD bravo.
    await closeCommentThread(thread.id);
    window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { threadId: thread.id, subjectKind: "decision", subjectKey: decision.id, change: "closed" },
    }));
    await waitFor(() => expect(view.result.current).toMatchObject({ recipientLabel: "bravo", registers: true }));
    backend.state.calls.length = 0;
    expect(await sendExpecting(view, "Approved.", held)).toEqual({ ok: false, saved: false, message: CHANGED });
    nothingWritten(host);
  });

  it("R1B: writes nothing when the same link id now points at another agent", async () => {
    const decision = seed();
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current.recipientLabel).toBe("triage");
    const held = view.result.current.recipientKey;
    // While the answer is recorded, link-t is re-pointed from a_triage to a_mallory.
    const mallory: CommentDeliveryTarget = {
      ...COORDINATOR, label: "mallory", recipient: { ...COORDINATOR.recipient, targetId: "a_mallory" },
    };
    const repointed = { ...host, targets: [mallory, WORKER] };
    view.rerender({ ...props, delivery: repointed });
    await waitFor(() => expect(view.result.current.recipientLabel).toBe("mallory"));
    backend.state.calls.length = 0;
    expect(await sendExpecting(view, "Approved.", held)).toEqual({ ok: false, saved: false, message: CHANGED });
    nothingWritten(repointed);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("R1C: writes nothing when the recipient was removed and added back as a new row", async () => {
    const decision = seed();
    const thread = await openCommentThread(subjectOf(decision));
    const first = await addCommentRecipient(thread.id, stored(COORDINATOR));
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current).toMatchObject({ recipientLabel: "triage", registers: false });
    const held = view.result.current.recipientKey;
    // While the answer is recorded, triage's row is removed and she is added back (another row).
    await removeCommentRecipient(thread.id, first.id);
    const again = await addCommentRecipient(thread.id, stored(COORDINATOR));
    expect(again.id).not.toBe(first.id);
    backend.state.calls.length = 0;
    window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { threadId: thread.id, subjectKind: "decision", subjectKey: decision.id, change: "recipient_added" },
    }));
    // The view has read the thread's rows again (triage now on the new row).
    await waitFor(() => expect(wire("comments.recipients_list").length).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.result.current).toMatchObject({ recipientLabel: "triage", registers: false });
    backend.state.calls.length = 0;
    expect(await sendExpecting(view, "Approved.", held)).toEqual({ ok: false, saved: false, message: CHANGED });
    nothingWritten(host);
  });
});
