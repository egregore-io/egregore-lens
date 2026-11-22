// @vitest-environment jsdom
// Sending a comment to an agent (C40 "Sending to an agent") through the REAL
// comments port, runtime bindings, AG-UI decoder and global bridge, with the
// fake backend behind `window.lensElectron` (fakeCommentsStore mirrors
// delivery.py) and a host delivery whose provider send is a test double.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  openCommentThread,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";
import { NOT_SENT_MARKER, STORE_READ_ONLY_TEXT, replyDoorAuthorText } from "./commentFormat";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };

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
  state: "offline",
};

type Send = (target: CommentDeliveryTarget, message: { text: string; key: string }) => Promise<CommentDeliveryOutcome>;

function delivery(fields: Partial<CommentDelivery> & { send?: Send } = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(fields.send ?? (async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" })));
  return { targets: [COORDINATOR, WORKER], projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null, ...fields, send } as never;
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

function row(alias: string) {
  return screen.getByRole("listitem", { name: `Comment ${alias}` });
}

async function startThread(body: string, sendName: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: "Start a thread" }), { target: { value: body } });
  fireEvent.click(screen.getByRole("button", { name: sendName }));
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set("a1", {
    id: "a1",
    ref: "T-1",
    title: "Plan release",
    egregoreProjectId: "p1",
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
  } as unknown as PersistedActionItem);
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("CommentThreads: choosing who a comment goes to", () => {
  it("keeps a new draft editable until its project default is known", async () => {
    const emptyReason = "No agent is linked to this project yet.";
    const host = delivery({ targets: [], loading: true, unavailableReason: emptyReason });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    const draft = await screen.findByRole("textbox", { name: "Start a thread" });
    expect(screen.queryByText(emptyReason)).toBeNull();
    fireEvent.change(draft, { target: { value: "Check the release" } });
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await flush();
    expect(wire("comments.thread_open")).toEqual([]);
    expect((draft as HTMLTextAreaElement).value).toBe("Check the release");

    rerender(<CommentThreads subject={subject} delivery={{ ...host, loading: false, targets: [COORDINATOR], projectManagerLinkId: COORDINATOR.linkId }} />);
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
  });

  it("allows an explicit Save only while waiting for the project's targets", async () => {
    const host = delivery({ targets: [], loading: true });
    render(<CommentThreads subject={subject} delivery={host} />);
    const choice = await screen.findByRole("combobox", { name: "Send to" });
    fireEvent.change(choice, { target: { value: "" } });
    await startThread("For my notes", "Send first comment of a new thread");
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("waits for the initial thread recipient unless the picker overrides it (override %s)", async (override) => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const runtime = domainCommentsRuntime();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const port = createRuntimeCommentsPort({
      ...runtime,
      async listRecipients(...args) {
        await held;
        return runtime.listRecipients(...args);
      },
    });
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} port={port} />);
    const draft = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Check the thread" } });
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await flush();
    expect(wire("comments.entry_append")).toEqual([]);

    if (override) {
      fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: COORDINATOR.linkId } });
    } else {
      await act(async () => finish());
    }
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(override ? COORDINATOR : WORKER);
    await act(async () => finish());
  });

  it("defaults to the linked PM before the assignee and falls back when the PM is unlinked", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, assigneeLinkId: WORKER.linkId });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe(COORDINATOR.linkId);

    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [WORKER] }} />);
    expect(picker.value).toBe(WORKER.linkId);
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [WORKER], assigneeLinkId: null }} />);
    expect(picker.value).toBe("");
    expect(host.send).not.toHaveBeenCalled();
  });

  it("prefers the thread's single exact recipient, even with the same agent ID linked on two gateways", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: "archived-gateway", target_id: WORKER.recipient.targetId,
    });
    const otherWorker = { ...WORKER, linkId: "another-bravo", recipient: { ...WORKER.recipient, source: "other-gateway" } };
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, targets: [COORDINATOR, otherWorker, WORKER] });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe(WORKER.linkId));
    const restoredWorker = { ...otherWorker, recipient: { ...WORKER.recipient, source: "archived-gateway" } };
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, restoredWorker, WORKER] }} />);
    expect(picker.value).toBe(COORDINATOR.linkId);
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, otherWorker] }} />);
    expect(picker.value).toBe(COORDINATOR.linkId);
  });

  it("sends to the picked agent instead of the PM", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} />);
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe(COORDINATOR.linkId);
    fireEvent.change(picker, { target: { value: WORKER.linkId } });
    await startThread("For Bravo", "Send first comment of a new thread to bravo");
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
  });

  it("honors Save only and lets the saved comment go to the PM in one click", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} />);
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe(WORKER.linkId));
    fireEvent.change(picker, { target: { value: "" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "For later" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(host.send).not.toHaveBeenCalled();

    fireEvent.change(picker, { target: { value: WORKER.linkId } });
    expect(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to bravo" })).toBeTruthy();
    const send = within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage" });
    expect(send.textContent).toBe("Send to triage");
    fireEvent.change(picker, { target: { value: "" } });
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
    expect(wire("comments.entry_admit")).toEqual([
      { entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-2", label: "triage" }] },
    ]);
    expect(picker.value).toBe("");
  });

  it("shows the target before sending: the exact assignee preselected, Save only first, presence words", async () => {
    render(<CommentThreads subject={subject} delivery={delivery({ assigneeLinkId: "link-t" })} />);

    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe("link-t");
    expect([...picker.options].map((option) => option.text)).toEqual(["Save only", "triage", "bravo (offline)"]);
    expect(screen.getByRole("button", { name: "Send first comment of a new thread to triage" })).toBeTruthy();
  });

  it("never picks a target silently: without an exact assignee, Send saves only", async () => {
    const host = delivery();
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe("");

    await startThread("Check the redirect", "Send first comment of a new thread");
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(within(row("TH-1#1")).getByText(NOT_SENT_MARKER)).toBeTruthy();
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    // No target chosen for this thread: the unsent comment offers no send.
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1 to/ })).toBeNull();

    // Choosing a target offers it on the saved comment, explicitly.
    fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: "link-b" } });
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to bravo" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByText("bravo: Accepted by the bus · m_42")).toBeTruthy());
    expect(host.send).toHaveBeenCalledWith(WORKER, expect.objectContaining({ key: expect.stringMatching(/^lens-comment:snap-/) }));
  });

  it("offers nothing to send to, quietly, when the project has no linked agent", async () => {
    render(
      <CommentThreads
        subject={subject}
        delivery={delivery({ targets: [], unavailableReason: "No agent is linked to this project yet." })}
      />,
    );
    await screen.findByRole("textbox", { name: "Start a thread" });
    expect(screen.queryByRole("combobox", { name: "Send to" })).toBeNull();
    expect(screen.getByText("No agent is linked to this project yet.")).toBeTruthy();
  });
});

describe("CommentThreads: sending to an agent", () => {
  it("shows sending, then the receipt; the agent gets the exact message with a stable key", async () => {
    let answer: (outcome: CommentDeliveryOutcome) => void = () => undefined;
    const host = delivery({
      assigneeLinkId: "link-t",
      send: () => new Promise<CommentDeliveryOutcome>((resolve) => (answer = resolve)),
    });
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );

    await startThread("Can you check the query string?", "Send first comment of a new thread to triage");
    await screen.findByText("Saved as TH-1#1.");
    await waitFor(() => expect(within(row("TH-1#1")).getByRole("status").textContent).toBe("Sending to triage…"));

    expect(wire("comments.recipient_add")).toEqual([{ thread_id: "thread-1", recipient: {
      project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage",
    } }]);
    expect(wire("comments.entry_admit")).toEqual([
      { entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-1", label: "triage" }] },
    ]);
    const [target, message] = host.send.mock.calls[0];
    expect(target).toEqual(COORDINATOR);
    expect(message.key).toBe("lens-comment:snap-1");
    const lines = message.text.split("\n");
    expect(lines[0]).toBe("[lens] Comment on T-1 · Plan release");
    expect(lines).toContain("Can you check the query string?");
    expect(message.text).toContain("lens_reply.py");
    expect(wire("comments.receipt_record")).toEqual([]);

    await act(async () => answer({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByText("triage: Accepted by the bus · m_42")).toBeTruthy());
    expect(wire("comments.receipt_record")).toEqual([
      { entry_recipient_id: "snap-1", state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_42" },
    ]);
    expect(within(row("TH-1#1")).queryByText(NOT_SENT_MARKER)).toBeNull();
  });

  it("shows a refusal with its reason, and Retry sends the same message with the same key", async () => {
    const answers: CommentDeliveryOutcome[] = [
      { status: "refused", reason: "Nexus is not connected." },
      { status: "accepted", providerId: "lens.nexus", messageId: "m_43" },
    ];
    const host = delivery({ assigneeLinkId: "link-t", send: async () => answers.shift()! });
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Ping", "Send first comment of a new thread to triage");
    await waitFor(() =>
      expect(within(row("TH-1#1")).getByText("triage: Not sent: failed · Nexus is not connected.")).toBeTruthy(),
    );

    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage again" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByText("triage: Accepted by the bus · m_43")).toBeTruthy());

    expect(host.send).toHaveBeenCalledTimes(2);
    expect(host.send.mock.calls[1][1]).toEqual(host.send.mock.calls[0][1]);
    // The retry replayed the frozen admission: one snapshot, one capability.
    expect(wire("comments.entry_admit")).toHaveLength(2);
    expect(backend.comments.capabilities.size).toBe(1);
    expect(wire("comments.receipt_record").map((args) => args.state)).toEqual(["failed", "accepted_by_bus"]);
  });

  it("records an unconfirmed send as unknown, never as sent, and offers Retry", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      // A provider answer without a message id is not a receipt.
      send: async () => ({ status: "accepted" }) as unknown as CommentDeliveryOutcome,
    });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Send first comment of a new thread to triage");
    await waitFor(() => expect(within(row("TH-1#1")).getByText(/^trisha: Delivery unknown · /)).toBeTruthy());
    expect(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage again" })).toBeTruthy();
    expect(wire("comments.receipt_record")[0]).toMatchObject({ state: "unknown" });
  });

  it("refuses before anything is sent while the reply door is not running, keeping the comment saved", async () => {
    backend.comments.stopReplyDoor();
    const host = delivery({ assigneeLinkId: "link-t" });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Send first comment of a new thread to triage");

    await waitFor(() => expect(within(row("TH-1#1")).getByText("Not sent.")).toBeTruthy());
    expect(within(row("TH-1#1")).getByText(/reply door is not running/)).toBeTruthy();
    expect(within(row("TH-1#1")).getByText(NOT_SENT_MARKER)).toBeTruthy();
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.receipt_record")).toEqual([]);
  });

  it("never sends a message whose reply key was withdrawn", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      send: async () => ({ status: "refused", reason: "Nexus is not connected." }),
    });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Send first comment of a new thread to triage");
    await waitFor(() => expect(within(row("TH-1#1")).getByText(/Nexus is not connected/)).toBeTruthy());

    backend.comments.revokeCapabilities("entry-1");
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage again" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByText(/Its reply key was withdrawn/)).toBeTruthy());
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("says when the provider accepted it but the receipt could not be saved, and never shows it as sent", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      send: async () => {
        backend.comments.refuse("the disk is full");
        return { status: "accepted", providerId: "lens.nexus", messageId: "m_44" };
      },
    });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Send first comment of a new thread to triage");

    await waitFor(() => expect(within(row("TH-1#1")).getByText(/accepted it \(m_44\), but Lens could not save the receipt/)).toBeTruthy());
    expect(within(row("TH-1#1")).queryByText(/Accepted by the bus/)).toBeNull();
    expect(screen.getByText(STORE_READ_ONLY_TEXT)).toBeTruthy();
  });

  it("sends nothing once the comment store is refused: the panel goes read-only", async () => {
    const host = delivery();
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Ping", "Send first comment of a new thread");
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: "link-t" } });

    backend.comments.refuse("unknown comment schema");
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage" }));

    await screen.findByText(STORE_READ_ONLY_TEXT);
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1/ })).toBeNull();
  });

  it("shows the agent's reply in the same thread with the reply door's provenance", async () => {
    const host = delivery({ assigneeLinkId: "link-t" });
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Can you check the query string?", "Send first comment of a new thread to triage");
    await waitFor(() => expect(within(row("TH-1#1")).getByText("triage: Accepted by the bus · m_42")).toBeTruthy());

    const [requestId] = [...backend.comments.capabilities.keys()];
    act(() => {
      backend.comments.doorReply(requestId, "Checked: the redirect drops it.");
    });

    const reply = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
    expect(within(reply).getByText("Checked: the redirect drops it.")).toBeTruthy();
    expect(within(reply).getByText("triage")).toBeTruthy();
    expect(within(reply).getByRole("button", { name: replyDoorAuthorText("triage") })).toBeTruthy();
    // A reply is never the user's and carries no delivery line or send action.
    expect(reply.getAttribute("data-author")).toBe("reply_door");
    expect(within(reply).queryByText(NOT_SENT_MARKER)).toBeNull();
    expect(within(reply).queryByRole("button", { name: /^Send / })).toBeNull();
  });

  it("offers no send or retry on a closed thread", async () => {
    const host = delivery({ assigneeLinkId: "link-t", send: async () => ({ status: "refused", reason: "No." }) });
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Ping", "Send first comment of a new thread to triage");
    await waitFor(() => expect(within(row("TH-1#1")).getByText(/No\.$/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Close thread TH-1" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send TH-1#1 to triage again" })).toBeNull());
  });
});
