// @vitest-environment jsdom
// Discuss on a decision (C40 decision host) through the REAL comments port,
// runtime bindings, AG-UI decoder and global bridge, with the fake backend
// behind `window.lensElectron` (fakeCommentsStore mirrors threads.py and
// delivery.py for decision subjects) and a host delivery whose provider send
// is a test double.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { closeCommentThread, openCommentThread } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { LENS_COMMENT_THREADS_REFRESH_EVENT } from "@/lib/protocol";
import { commentsOverNexus } from "@/runtime/agui/__tests__/fakeCommentsStore";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { DecisionDiscussion } from "./DecisionDiscussion";

/**
 *: no sticky membership. The Send names who this one comment goes to and
 * never claims anyone "will receive later comments on this thread" (the retired join hover).
 */
function plainSend<T extends HTMLElement>(send: T, names: string): T {
  expect(send.textContent).toContain(names);
  expect(send.getAttribute("title") ?? "").not.toMatch(/later comments/);
  return send;
}

const backend = createFakeActionItemsBackend();

// A decision's owner is the project manager: every comment goes to them.
const SEND_TO_PM = "Send to triage";

const COORDINATOR: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "triage",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  state: "online",
};

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" }));
  return {
    targets: [COORDINATOR], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId, unavailableReason: null,
    ...fields, send,
  } as never;
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

function seed(projectId: string | null = "p1") {
  return backend.seedDecision({ project_id: projectId ?? undefined, title: "Pick a database" });
}

function discuss() {
  return screen.getByRole("button", { name: /^Discuss D-/ });
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("DecisionDiscussion: the Discuss control", () => {
  it("uses one embedded disclosure with an inline reply and preserves its draft", async () => {
    const decision = seed();
    await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    render(<DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" delivery={delivery()} embedded />);
    const toggle = await screen.findByRole("button", { name: /Discussion for/ });
    fireEvent.click(toggle);
    const field = await screen.findByRole("textbox");
    expect(field.closest(".lens-comments-reply-row")).toBeTruthy();
    expect(screen.queryByText(/Discussing keeps/)).toBeNull();
    fireEvent.change(field, { target: { value: "What about the test?" } });
    fireEvent.click(toggle);
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(toggle);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("What about the test?");
  });

  it("shows the open-thread count, nothing while reading, and never 'no threads' for a failed read", async () => {
    const decision = seed();
    const open = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    const done = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    await closeCommentThread(done.id);
    backend.comments.hold("comments.decision_summaries");
    const { unmount } = render(<DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" />);
    await flush();
    // Still reading: no number at all, not 0.
    expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, reading comment threads`);
    expect(discuss().textContent).toBe("Discuss");
    backend.comments.release("comments.decision_summaries");
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, 1 open comment thread`));
    expect(discuss().textContent).toBe("Discuss1");
    expect(open.id).not.toBe(done.id);
    unmount();

    backend.comments.stopHolding("comments.decision_summaries");
    backend.comments.refuse("the comment schema was refused");
    render(<DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" />);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(
      `Discuss ${decision.ref}, comment threads could not be read`,
    ));
    expect(discuss().textContent).toBe("Discuss?");
    expect(document.body.textContent).not.toMatch(/no comment threads/i);
  });

  it("says when a decision has no comment threads yet, or only closed ones", async () => {
    const decision = seed();
    render(<Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" /></Bridge>);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, no comment threads`));
    expect(discuss().textContent).toBe("Discuss");
    const thread = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    await closeCommentThread(thread.id);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(
      `Discuss ${decision.ref}, no open comment threads`,
    ));
  });

  it("onlyWhenDiscussed: nothing at all until the decision has a thread, then the control and a cue that it stays open", async () => {
    const decision = seed();
    const { container } = render(
      <Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" onlyWhenDiscussed /></Bridge>,
    );
    await flush();
    await flush();
    // No thread: no Discuss control, no box, no Send.
    expect(screen.queryByRole("button", { name: /^Discuss D-/ })).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).toBe("");
    await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, 1 open comment thread`));
    fireEvent.click(discuss());
    expect(screen.getByText(`Discussing keeps ${decision.ref} open.`)).toBeTruthy();
  });

  it("onlyWhenDiscussed: a failed read is never taken for 'no discussion'", async () => {
    const decision = seed();
    backend.comments.refuse("the comment schema was refused");
    render(<DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" onlyWhenDiscussed />);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(
      `Discuss ${decision.ref}, comment threads could not be read`,
    ));
  });

  // The shared store says that a discussion changed, not how. Reading again is right there.
  it.skipIf(commentsOverNexus.use)("an \"addressed\" change (who a comment went to) is quiet; a new comment re-reads the summary", async () => {
    const decision = seed();
    const thread = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    render(<DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" />);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, 1 open comment thread`));
    const reads = () => wire("comments.decision_summaries").length;
    const before = reads();
    const changed = (change: string) => window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT, {
      detail: { threadId: thread.id, subjectKind: "decision", subjectKey: decision.id, change },
    }));
    for (const change of ["addressed", "receipt"]) changed(change);
    await flush();
    expect(reads()).toBe(before);
    changed("appended");
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it("drops a superseded read when the host switches to another decision", async () => {
    const first = seed();
    const second = seed();
    await openCommentThread({ kind: "decision", v: 1, decisionId: first.id });
    backend.comments.hold("comments.decision_summaries");
    const { rerender } = render(<DecisionDiscussion decisionId={first.id} decisionRef={first.ref} projectId="p1" />);
    await flush();
    rerender(<DecisionDiscussion decisionId={second.id} decisionRef={second.ref} projectId="p1" />);
    await flush();
    backend.comments.release("comments.decision_summaries", 1);
    await flush();
    expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${second.ref}, reading comment threads`);
    backend.comments.release("comments.decision_summaries");
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${second.ref}, no comment threads`));
  });
});

describe("DecisionDiscussion: the thread panel", () => {
  it("opens the shared discussion: starts a thread on the captured decision and replies on it", async () => {
    const decision = seed();
    render(<Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" /></Bridge>);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toContain("no comment threads"));
    expect(screen.queryByRole("region", { name: `Comments on ${decision.ref}` })).toBeNull();
    fireEvent.click(discuss());
    expect(discuss().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("region", { name: `Comments on ${decision.ref}` })).toBeTruthy();
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Postgres or SQLite?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(1));
    expect(wire("comments.thread_open")).toEqual([
      { subject: { kind: "decision", v: 1, decisionId: decision.id }, expect_project_id: "p1" },
    ]);
    await waitFor(() => expect(discuss().getAttribute("aria-label")).toBe(`Discuss ${decision.ref}, 1 open comment thread`));
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "SQLite." } });
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(2));
    expect(wire("comments.entry_append").map((args) => args.body)).toEqual(["Postgres or SQLite?", "SQLite."]);
    fireEvent.click(discuss());
    expect(screen.queryByRole("region", { name: `Comments on ${decision.ref}` })).toBeNull();
  });

  it("sends a new comment to the decision's owner, the project manager, in the decision envelope", async () => {
    const decision = seed();
    const host = delivery();
    render(<Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" delivery={host} /></Bridge>);
    fireEvent.click(discuss());
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), {
      target: { value: "Please weigh in" },
    });
    fireEvent.click(plainSend(screen.getByRole("button", { name: SEND_TO_PM }), "triage"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    const [target, message] = host.send.mock.calls[0] as [CommentDeliveryTarget, { text: string; key: string }];
    expect(target.linkId).toBe(COORDINATOR.linkId);
    expect(JSON.parse(message.text)).toMatchObject({
      type: "message-thread", source: "action-board",
      //: the owner's @name leads the comment sent to them ("@manager I need this to change").
      payload: { id: `${decision.ref}/TH-1`, type: "decision", seq: 0, content: "@triage Please weigh in" },
    });
    expect(message.key).toMatch(/^lens-comment:/);
  });

  it("refuses in place for a decision in another project: nothing is written or sent", async () => {
    const decision = seed("p2");
    const host = delivery();
    render(<Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" delivery={host} /></Bridge>);
    fireEvent.click(discuss());
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Wrong board" } });
    fireEvent.click(plainSend(screen.getByRole("button", { name: SEND_TO_PM }), "triage"));
    expect(await screen.findByText(`${decision.ref} belongs to another project`)).toBeTruthy();
    expect(screen.getByText("Could not start a comment thread.")).toBeTruthy();
    expect(backend.comments.threads.size).toBe(0);
    expect(wire("comments.entry_append")).toEqual([]);
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(wire("comments.entry_address")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "Start a comment thread" }) as HTMLTextAreaElement).value).toBe("Wrong board");
  });

  it("refuses in place once the decision is gone: nothing is written or sent", async () => {
    const decision = seed();
    const host = delivery();
    render(<Bridge><DecisionDiscussion decisionId={decision.id} decisionRef={decision.ref} projectId="p1" delivery={host} /></Bridge>);
    fireEvent.click(discuss());
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    backend.decisions.delete(decision.id);
    fireEvent.change(draft, { target: { value: "Still there?" } });
    fireEvent.click(plainSend(screen.getByRole("button", { name: SEND_TO_PM }), "triage"));
    expect(await screen.findByText("Not saved: this subject no longer exists.")).toBeTruthy();
    expect(screen.getByText("This decision is no longer available. Its comments are read-only.")).toBeTruthy();
    expect(backend.comments.threads.size).toBe(0);
    expect(wire("comments.entry_address")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });
});
