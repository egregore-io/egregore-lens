// @vitest-environment jsdom
// "Send to <agent>" for a decision's note (C40 decision host): the
// note is saved owner-led on the decision's thread, then sent to the owner (the project
// manager, by exact id) plus each agent it @mentions, resolved from the delivery the host
// holds AT SEND; one ordinary Nexus send each, owner first, and Nexus's own answer per
// recipient. No Retry, binding or click fence. Through the REAL comments port, runtime
// bindings and the fake backend, with a host delivery whose provider send is a test double.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  closeCommentThread,
  openCommentThread,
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
import { decisionNoteOutcome, useDecisionNoteSender, type DecisionNoteSenderInput } from "./useDecisionNoteSender";

const backend = createFakeActionItemsBackend();

const COORDINATOR: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "triage",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  state: "online",
};
const WORKER: CommentDeliveryTarget = {
  linkId: "link-b",
  label: "bot",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_bot" },
  state: "online",
};

/** A target's identity as the store holds it. */
function stored(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}
/** Who each `entry_address` call recorded the note for, by label. */
function addressed(): string[][] {
  return wire("comments.entry_address").map((call) =>
    (call as { recipients: { label: string }[] }).recipients.map((recipient) => recipient.label));
}
/** Who the provider was asked to send to (agent ids), in order. */
function sentTo(host: { send: ReturnType<typeof vi.fn> }): string[] {
  return host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).recipient.targetId);
}

function delivery(
  fields: Partial<CommentDelivery> = {},
  answer: CommentDeliveryOutcome = { status: "accepted", providerId: "lens.nexus", messageId: "m_42" },
): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => answer);
  return {
    // A decision's owner is its project manager: every note goes to them.
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId, unavailableReason: null,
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

it("distinguishes a missing receipt from a refusal in the decision summary", () => {
  expect(decisionNoteOutcome("TH-1", [
    { label: "owner", role: "owner", ok: true, error: null },
    { label: "reviewer", role: "mention", ok: false, pending: true, error: "No receipt" },
    { label: "editor", role: "mention", ok: false, error: "Refused" },
  ])).toMatchObject({ sentTo: ["owner"], pending: ["reviewer"], notSent: [{ label: "editor", error: "Refused" }] });
});

describe("useDecisionNoteSender", () => {
  it("opens a thread when the decision has none and sends the owner-led note to its owner, the project manager", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current).toMatchObject({ recipientLabel: "triage", note: null });
    // The binding and click-key API are gone.
    expect(view.result.current).not.toHaveProperty("edit");
    expect(view.result.current).not.toHaveProperty("recipientKey");

    expect(await send(view, "Approved: SQLite. Go ahead.")).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["triage"], notSent: [], unreachable: [],
    });
    expect(wire("comments.thread_open")).toEqual([
      { subject: subjectOf(decision), expect_project_id: "p1" },
    ]);
    // (C40): the owner's @name leads the saved note.
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "@triage Approved: SQLite. Go ahead." }]);
    expect(addressed()).toEqual([["triage"]]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).toHaveBeenCalledTimes(1);
    const [target, message] = host.send.mock.calls[0] as [CommentDeliveryTarget, { text: string; key: string }];
    expect(target.linkId).toBe(COORDINATOR.linkId);
    expect(message.key).toMatch(/^lens-comment:\S+$/);
    expect(JSON.parse(message.text).payload).toMatchObject({
      id: `${decision.ref}/TH-1`, type: "decision", seq: 0, content: "@triage Approved: SQLite. Go ahead.",
    });
    expect(backend.comments.receipts.map(({ state, message_id }) => [state, message_id])).toEqual([["accepted_by_bus", "m_42"]]);
  });

  it("reuses the decision's most recent open thread and sends to its owner", async () => {
    const decision = seed();
    await openCommentThread(subjectOf(decision));
    const recent = await openCommentThread(subjectOf(decision));
    await addCommentRecipient(recent.id, stored(WORKER));
    await closeCommentThread((await openCommentThread(subjectOf(decision))).id);
    // reviewer manages the project, so he owns the decision.
    const host = delivery({ projectManagerLinkId: WORKER.linkId, ownerLinkId: WORKER.linkId });
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current).toMatchObject({ recipientLabel: "bot", note: null });
    backend.state.calls.length = 0;

    expect(await send(view, "Changed to Postgres.")).toEqual({
      ok: true, threadRef: recent.ref, sentTo: ["bot"], notSent: [], unreachable: [],
    });
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append")).toEqual([{ thread_id: recent.id, kind: "note", body: "@bot Changed to Postgres." }]);
    expect(addressed()).toEqual([["bot"]]);
    expect(sentTo(host)).toEqual(["a_bot"]);
  });

  it("sends only to the owner when several are on the thread: nobody else is a default, no group send", async () => {
    const decision = seed();
    const thread = await openCommentThread(subjectOf(decision));
    await addCommentRecipient(thread.id, stored(WORKER));
    await addCommentRecipient(thread.id, stored(COORDINATOR));
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current).toMatchObject({ ready: true, recipientLabel: "triage", note: null });
    backend.state.calls.length = 0;
    expect(await send(view, "Approved.")).toMatchObject({ ok: true, threadRef: thread.ref, sentTo: ["triage"] });
    expect(wire("comments.entry_append")).toEqual([{ thread_id: thread.id, kind: "note", body: "@triage Approved." }]);
    // reviewer's row (an earlier comment's recipient) is not a default.
    expect(addressed()).toEqual([["triage"]]);
    expect(sentTo(host)).toEqual(["a_triage"]);
  });

  it("shows Nexus's own refusal for the owner, records it as the receipt, and does not send again", async () => {
    const decision = seed();
    const host = delivery({}, { status: "refused", reason: "Nexus is not connected" });
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(await send(view, "Approved.")).toEqual({
      ok: true, threadRef: "TH-1", sentTo: [], notSent: [{ label: "triage", error: "Nexus is not connected" }], unreachable: [],
    });
    expect(wire("comments.entry_append")).toHaveLength(1);
    expect(backend.comments.receipts.map(({ state, detail }) => [state, detail])).toEqual([["failed", "Nexus is not connected"]]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.send).toHaveBeenCalledTimes(1);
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
    expect(wire("comments.entry_address")).toEqual([]);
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
    for (const host of [delivery({ targets: [], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: reason }), null]) {
      backend.comments.reset();
      backend.state.calls.length = 0;
      const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
      expect(view.result.current.recipientLabel).toBeNull();
      const outcome = await send(view, "Noted.");
      expect(outcome).toMatchObject({ ok: false, saved: true });
      expect(outcome.ok === false && outcome.message).toMatch(/^Saved as TH-1#1\. Not sent to an agent/);
      if (host) expect(outcome.ok === false && outcome.message).toContain(reason);
      expect(wire("comments.entry_append")).toEqual([{ thread_id: expect.any(String), kind: "note", body: "Noted." }]);
      expect(wire("comments.entry_address")).toEqual([]);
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
});

// "check how many are mentioned, send them all in nexus". Who a note goes to
// is resolved at Send from the delivery the host holds then; nothing pins it while typing.
describe("useDecisionNoteSender: the owner plus each @mention, resolved at Send", () => {
  it("a Discuss note \"@worker please look\" goes to the owner and worker: one send each, owner first, with the note's envelope", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(view.result.current.audience("@bot please look")).toEqual({ labels: ["triage", "bot"], unreachable: [] });
    expect(await send(view, "@bot please look")).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["triage", "bot"], notSent: [], unreachable: [],
    });
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "@triage @bot please look" }]);
    expect(addressed()).toEqual([["triage", "bot"]]);
    expect(sentTo(host)).toEqual(["a_triage", "a_bot"]);
    for (const [, message] of host.send.mock.calls as [CommentDeliveryTarget, { text: string }][]) {
      expect(JSON.parse(message.text)).toMatchObject({
        type: "message-thread",
        payload: { id: `${decision.ref}/TH-1`, type: "decision", content: "@triage @bot please look" },
      });
    }
  });

  it("a note that mentions the owner is not sent to them twice", async () => {
    const decision = seed();
    const host = delivery();
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    expect(await send(view, "Thanks @triage, and @bot please look")).toMatchObject({ ok: true, sentTo: ["triage", "bot"] });
    // The typed owner mention stays where it was written: no second lead.
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "Thanks @triage, and @bot please look" }]);
    expect(sentTo(host)).toEqual(["a_triage", "a_bot"]);
  });

  it("worker replaced by another live agent named worker between typing and Send: the current worker gets it, never the old one", async () => {
    const decision = seed();
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    // While typing, the preview names reviewer (a_reviewer).
    expect(view.result.current.audience("@bot please look").labels).toEqual(["triage", "bot"]);
    // Before Send, reviewer is relinked to another agent with the same name.
    const bot2: CommentDeliveryTarget = {
      linkId: "link-b2", label: "bot",
      recipient: { ...WORKER.recipient, targetId: "a_bot2" }, state: "online",
    };
    const now = delivery({ targets: [COORDINATOR, bot2] });
    view.rerender({ ...props, delivery: now });
    expect(await send(view, "@bot please look")).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["triage", "bot"], notSent: [], unreachable: [],
    });
    expect(sentTo(now)).toEqual(["a_triage", "a_bot2"]);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("worker removed between typing and Send: says \"@worker isn't a live agent\" and still sends to the owner", async () => {
    const decision = seed();
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current.audience("@bot please look").labels).toEqual(["triage", "bot"]);
    const now = delivery({ targets: [COORDINATOR] });
    view.rerender({ ...props, delivery: now });
    expect(view.result.current.audience("@bot please look")).toEqual({ labels: ["triage"], unreachable: ["bot"] });
    expect(await send(view, "@bot please look")).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["triage"], notSent: [],
      unreachable: [{ label: "bot", role: "mention", reason: "@bot isn't a live agent." }],
    });
    expect(sentTo(now)).toEqual(["a_triage"]);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("owner id gone at Send: nothing to the owner, shown not reachable, the mention still sent; never matched by name", async () => {
    const decision = seed();
    const host = delivery();
    const props = { decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host };
    const view = await mounted(props);
    expect(view.result.current.recipientLabel).toBe("triage");
    // The owner's exact id (a_manager) is no longer a live agent; another live agent is named manager.
    const namesake: CommentDeliveryTarget = {
      linkId: "link-t2", label: "triage",
      recipient: { ...COORDINATOR.recipient, targetId: "a_triage_other" }, state: "online",
    };
    const now = delivery({ targets: [namesake, WORKER], projectManagerLinkId: null, ownerLinkId: null, ownerId: "a_triage" });
    view.rerender({ ...props, delivery: now });
    await waitFor(() => expect(view.result.current.recipientLabel).toBeNull());
    const outcome = await send(view, "@bot please look");
    expect(outcome).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["bot"], notSent: [],
      unreachable: [{ label: "Unknown agent", role: "owner", reason: "The owner Unknown agent isn't a live agent, so it was not sent to them." }],
    });
    // No owner lead for an owner that is not live, and the namesake is never sent to.
    expect(wire("comments.entry_append")).toEqual([{ thread_id: "thread-1", kind: "note", body: "@bot please look" }]);
    expect(sentTo(now)).toEqual(["a_bot"]);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a Nexus error for one recipient is shown with its text, the other is sent, no Retry and no second send", async () => {
    const decision = seed();
    const host = delivery();
    host.send.mockImplementation(async (target: CommentDeliveryTarget) =>
      target.recipient.targetId === "a_bot"
        ? { status: "refused", reason: "bot's session is closed" }
        : { status: "accepted", providerId: "lens.nexus", messageId: "m_1" });
    const view = await mounted({ decisionId: decision.id, decisionRef: decision.ref, projectId: "p1", delivery: host });
    const outcome = await send(view, "@bot please look");
    expect(outcome).toEqual({
      ok: true, threadRef: "TH-1", sentTo: ["triage"],
      notSent: [{ label: "bot", error: "bot's session is closed" }], unreachable: [],
    });
    expect(view.result.current).not.toHaveProperty("retry");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sentTo(host)).toEqual(["a_triage", "a_bot"]);
    expect(backend.comments.receipts.map(({ state }) => state).sort()).toEqual(["accepted_by_bus", "failed"]);
  });
});
