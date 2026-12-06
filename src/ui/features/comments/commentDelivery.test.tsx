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
  recordCommentReceipt,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { fileOwnerRecipient, type CommentReceiptInputView, type CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type {
  CommentDelivery,
  CommentDeliveryOutcome,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";
import { NOT_SENT_MARKER, STORE_READ_ONLY_TEXT, RELAY_PROVENANCE_LABEL } from "./commentFormat";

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
  fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), { target: { value: body } });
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
  it("sends a standalone file comment to its exact owner without registering a project recipient", async () => {
    const direct = { providerId: "lens.nexus", gatewayUrl: COORDINATOR.recipient.source, agentId: "a_box", node: "peer" };
    const target: CommentDeliveryTarget = {
      linkId: "owner-box", label: "box@peer", recipient: fileOwnerRecipient(direct), direct, state: "online",
    };
    const projectless: CommentSubjectInput = {
      kind: "file", path: "/standalone/note.md",
      placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Editable text" },
    };
    const store = createRuntimeCommentsPort(domainCommentsRuntime());
    const addRecipient = vi.fn(store.addRecipient);
    const admitForDelivery = vi.fn(async (entryId: string) => ({
      entryId, entryAlias: "TH-1#1", replayed: false,
      recipients: [{ snapshotId: "direct-snapshot", recipient: target.recipient,
        label: target.label, deliveryState: null, message: "file comment envelope" }],
    }));
    const recordReceipt = vi.fn(async () => {});
    const host = delivery({ targets: [target], fileOwnerOnly: true, askerLinkId: target.linkId });
    render(<CommentThreads subject={projectless} delivery={host}
      port={{ ...store, addRecipient, admitForDelivery, recordReceipt }} />);
    await startThread("Please edit this paragraph", "Send first comment of a new comment thread to box@peer");
    await waitFor(() => expect(recordReceipt).toHaveBeenCalledWith("direct-snapshot", {
      state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_42",
    }));
    expect(admitForDelivery).toHaveBeenCalledWith(expect.any(String), [], { fileOwner: direct });
    expect(addRecipient).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenCalledWith(target, { key: "lens-comment:direct-snapshot", text: "file comment envelope" });
  });

  it.each(["unknown receipt", "receipt write failure"])("retries a frozen standalone send after changing owner (%s)", async (phase) => {
    const owner = (agentId: string, label: string, node: string | null): CommentDeliveryTarget => {
      const direct = { providerId: "lens.nexus", gatewayUrl: COORDINATOR.recipient.source, agentId, node };
      return { linkId: label, label, direct, recipient: fileOwnerRecipient(direct), state: "online" };
    };
    const original = owner("a_shared", "box@peer", "peer");
    const next = owner("a_shared", "box", null);
    const projectless: CommentSubjectInput = {
      kind: "file", path: "/standalone/retry.md",
      placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Editable text" },
    };
    const store = createRuntimeCommentsPort(domainCommentsRuntime());
    const snapshots = new Map<string, { target: CommentDeliveryTarget; snapshotId: string; message: string }>();
    const receipts = new Map<string, CommentReceiptInputView>();
    const port = {
      ...store,
      async listThreads(...args: Parameters<typeof store.listThreads>) {
        const page = await store.listThreads(...args);
        return { ...page, threads: page.threads.map((thread) => ({
          ...thread, entries: thread.entries.map((entry) => {
            const saved = snapshots.get(entry.id);
            const receipt = saved && receipts.get(saved.snapshotId);
            if (!saved || !receipt) return entry;
            return { ...entry, delivery: [{
              snapshotId: saved.snapshotId, threadRecipientId: `row-${saved.snapshotId}`,
              recipient: saved.target.recipient, recipientLabel: saved.target.label,
              targetId: saved.target.recipient.targetId, state: receipt.state,
              detail: receipt.state === "accepted_by_bus" ? "" : receipt.detail,
              messageId: receipt.state === "accepted_by_bus" ? receipt.messageId : null,
            }] };
          }),
        })) };
      },
      admitForDelivery: vi.fn<typeof store.admitForDelivery>(async (entryId, recipients, options) => {
        expect(recipients).toEqual([]);
        const target = options?.fileOwner?.node === "peer" ? original : next;
        const prior = snapshots.get(entryId);
        if (prior && prior.target !== target) throw new Error("The original recipient is frozen");
        const saved = prior ?? { target, snapshotId: `snap-${entryId}`, message: `file envelope ${entryId}` };
        snapshots.set(entryId, saved);
        return { entryId, entryAlias: "", replayed: Boolean(prior), recipients: [{
          snapshotId: saved.snapshotId, recipient: saved.target.recipient, label: saved.target.label,
          deliveryState: receipts.get(saved.snapshotId)?.state ?? null, message: saved.message,
        }] };
      }),
      recordReceipt: vi.fn(async (snapshotId: string, receipt: CommentReceiptInputView) => {
        if (phase === "receipt write failure" && !receipts.size && receipt.state !== "accepted_by_bus") {
          throw new Error("Receipt write interrupted");
        }
        receipts.set(snapshotId, receipt);
      }),
    };
    const resolveFileOwnerRetry = vi.fn((identity: CommentDeliveryTarget["recipient"]) =>
      identity.targetId === original.recipient.targetId ? original : null);
    const host = delivery({ fileOwnerOnly: true, targets: [original], askerLinkId: original.linkId, resolveFileOwnerRetry });
    host.send.mockResolvedValueOnce({ status: "unknown", reason: "Reply lost" });
    const renderOwner = (target: CommentDeliveryTarget) => <CommentThreads subject={projectless}
      port={port} delivery={{ ...host, targets: [target], askerLinkId: target.linkId }} />;
    const { rerender } = render(renderOwner(original));
    await startThread("First note", "Send first comment of a new comment thread to box@peer");
    const retry = await screen.findByRole("button", { name: "Send TH-1#1 to box@peer again" });
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(resolveFileOwnerRetry).not.toHaveBeenCalled();

    rerender(renderOwner(next));
    if (phase === "unknown receipt") {
      resolveFileOwnerRetry.mockReturnValueOnce(null);
      fireEvent.click(retry);
      await screen.findByTitle("The comment’s original file owner is no longer available.");
      expect(host.send).toHaveBeenCalledTimes(1);
    }
    fireEvent.click(screen.getByRole("button", { name: "Send TH-1#1 to box@peer again" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(resolveFileOwnerRetry).toHaveBeenCalledWith(original.recipient);
    expect(host.send.mock.calls[1]).toEqual(host.send.mock.calls[0]);
    expect(port.admitForDelivery.mock.calls[1]).toEqual(port.admitForDelivery.mock.calls[0]);
    await waitFor(() => expect(port.recordReceipt).toHaveBeenLastCalledWith(
      host.send.mock.calls[0][1].key.replace("lens-comment:", ""),
      { state: "accepted_by_bus", messageId: "m_42", providerId: "lens.nexus" },
    ));

    const input = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(input, { target: { value: "New note" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1 to box" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(3));
    expect(host.send.mock.calls[2][0]).toEqual(next);
  });

  it("shows the selected agent's name from its own project link, with its id only on hover", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const elsewhere = {
      ...WORKER, linkId: "elsewhere", label: "Other agent", recipient: { ...WORKER.recipient, source: "other" },
    };
    const { container } = render(<CommentThreads subject={subject} delivery={delivery({ targets: [elsewhere, WORKER] })} />);
    expect((await screen.findByTitle(WORKER.recipient.targetId)).textContent).toBe(WORKER.label);
    expect(container.textContent).not.toContain(WORKER.recipient.targetId);
    expect(container.textContent).not.toContain(WORKER.recipient.kind);
  });

  it.each(["discussion", "full"] as const)("never checks reply-door status on the %s composer", async (presentation) => {
    backend.comments.stopReplyDoor();
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} presentation={presentation} />);
    await screen.findByRole("textbox", { name: "Start a comment thread" });
    expect(screen.queryByText("Agent replies are off")).toBeNull();
    expect(wire("comments.reply_status")).toEqual([]);
  });

  it("keeps a new draft editable until its project default is known", async () => {
    const emptyReason = "No agent is linked to this project yet.";
    const host = delivery({ targets: [], loading: true, unavailableReason: emptyReason });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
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
    await startThread("For my notes", "Send first comment of a new comment thread");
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
      // Adapted (explicit-choice cut, Bravo 2026-11-24): while who the thread
      // goes to is unknown there is no one to pick, and nothing is sent.
      expect(screen.getByRole("combobox", { name: "Send to" }).querySelector(`option[value="${COORDINATOR.linkId}"]`)).toBeNull();
      fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
      await flush();
      expect(wire("comments.entry_append")).toEqual([]);
    }
    await act(async () => finish());
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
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
    // Adapted (explicit-choice successor, Bravo 2026-11-24): the thread's
    // registered rows are counted BEFORE filtering to linked agents, so two
    // rows (one linked) ask for a choice: no default, and never the project
    // manager in their place, whichever of them is linked.
    await screen.findByText("Several agents are on this thread. Choose who this comment goes to.");
    expect(picker.value).toBe(" ");
    const restoredWorker = { ...otherWorker, recipient: { ...WORKER.recipient, source: "archived-gateway" } };
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, restoredWorker, WORKER] }} />);
    expect(picker.value).toBe(" ");
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, otherWorker] }} />);
    expect(picker.value).toBe(" ");
    // Only the exact registered BRAVO can be chosen for this comment.
    expect([...picker.options].map((option) => option.value)).toEqual([" ", ""]);
  });

  it("sends to the picked agent instead of the PM", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} />);
    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe(COORDINATOR.linkId);
    fireEvent.change(picker, { target: { value: WORKER.linkId } });
    await startThread("For Bravo", "Add bravo to thread and send (Send first comment of a new comment thread)");
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
  });

  // Adapted (explicit-choice cut, Bravo 2026-11-24): a thread with a recipient
  // offers its saved comment to that recipient through its row; the project
  // manager is no shortcut there (a send never registers someone new).
  it("honors Save only and lets the saved comment go to the thread's recipient in one click", async () => {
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

    const send = within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to bravo" });
    expect(within(row("TH-1#1")).queryByRole("button", { name: "Send TH-1#1 to triage" })).toBeNull();
    expect(send.textContent).toBe("Send to bravo");
    const saved = within(row("TH-1#1")).getByTitle("Saved here. Not sent to an agent yet.");
    expect(saved.textContent).toBe("not sent");
    expect(saved.querySelector("svg")).not.toBeNull();
    expect(saved.parentElement?.contains(send)).toBe(true);
    const adds = wire("comments.recipient_add").length;
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
    expect(wire("comments.entry_admit")).toEqual([
      // The send carries the membership it was decided on: the store refuses it inside its write when that changed.
      { entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-1", label: "bravo" }], expected_membership: { active: ["recipient-1"], removed: [] },
        // ... and the exact link chosen at the click (successor 4).
        expected_links: [{ link_id: "link-b", recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_bravo" } }] },
    ]);
    expect(wire("comments.recipient_add")).toHaveLength(adds);
    // The row's send left the draft's own default as it was.
    expect(picker.value).toBe(WORKER.linkId);
  });

  it("shows the target before sending: the exact assignee preselected, Save only first, presence words", async () => {
    render(<CommentThreads subject={subject} delivery={delivery({ assigneeLinkId: "link-t" })} />);

    const picker = (await screen.findByRole("combobox", { name: "Send to" })) as HTMLSelectElement;
    expect(picker.value).toBe("link-t");
    expect([...picker.options].map((option) => option.text)).toEqual(["Save only", "triage", "bravo (offline)"]);
    expect(screen.getByRole("button", { name: "Add triage to thread and send (Send first comment of a new comment thread)" })).toBeTruthy();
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

    await startThread("Check the redirect", "Send first comment of a new comment thread");
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(within(row("TH-1#1")).getByText(NOT_SENT_MARKER)).toBeTruthy();
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    // No target chosen for this comment thread: the unsent comment offers no send.
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1 to/ })).toBeNull();

    // Choosing a target offers it on the saved comment, explicitly.
    fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: "link-b" } });
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Add bravo to thread and send TH-1#1" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByTitle("bravo: Sent · m_42")).toBeTruthy());
    expect(host.send).toHaveBeenCalledWith(WORKER, expect.objectContaining({ key: expect.stringMatching(/^lens-comment:snap-/) }));
  });

  it("offers nothing to send to, quietly, when the project has no linked agent", async () => {
    render(
      <CommentThreads
        subject={subject}
        delivery={delivery({ targets: [], unavailableReason: "No agent is linked to this project yet." })}
      />,
    );
    await screen.findByRole("textbox", { name: "Start a comment thread" });
    expect(screen.queryByRole("combobox", { name: "Send to" })).toBeNull();
    expect(screen.getByText("No agent is linked to this project yet.")).toBeTruthy();
  });
});

describe("CommentThreads: the recipient control in the compact panel (file and document comments)", () => {
  const RAY: CommentDeliveryTarget = {
    linkId: "link-r",
    label: "ray",
    recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_ray" },
    state: "online",
  };
  const compact = (host: CommentDelivery) => (
    <CommentThreads subject={subject} delivery={host} presentation="discussion" marks />
  );
  async function openPicker() {
    fireEvent.click(await screen.findByRole("button", { name: /^Change recipient/ }));
    return screen.findByRole("group", { name: "Send to" });
  }
  const checkbox = (group: HTMLElement, name: string) => within(group).getByRole("checkbox", { name }) as HTMLInputElement;

  it("scratch: retries second recipient using the frozen complete admission", async () => {
    const host = delivery({ targets:[COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId,
      send: async(target) => target === WORKER ? {status:"refused", reason:"fixture offline"} : {status:"accepted", providerId:"fake", messageId:"m1"} });
    render(<Bridge>{compact(host)}</Bridge>);
    const group = await openPicker();
    fireEvent.click(checkbox(group, "bravo"));
    fireEvent.keyDown(group, {key:"Escape"});
    await startThread("fixture", "Add triage and bravo to thread and send");
    fireEvent.click(await screen.findByRole("button", {name:"Send TH-1#1 to bravo again"}));
    await waitFor(() => expect(wire("comments.entry_admit")).toHaveLength(2));
    expect(wire("comments.entry_admit").map(x => (x.recipients as unknown[]).length)).toEqual([2,2]);
  });

  it("scratch: unlinking the explicitly picked target does not substitute the manager", async () => {
    const host = delivery({ targets:[COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId });
    const {rerender} = render(compact(host));
    const group = await openPicker();
    fireEvent.click(checkbox(group, "triage"));
    fireEvent.click(checkbox(group, "bravo"));
    fireEvent.keyDown(group, {key:"Escape"});
    expect(await screen.findByRole("button", {name:"Add bravo to thread and send"})).toBeTruthy();
    const draft = screen.getByRole("textbox", {name:"Start a comment thread"});
    fireEvent.change(draft, {target:{value:"fixture for bravo"}});
    rerender(compact({...host, targets:[COORDINATOR]}));
    fireEvent.keyDown(draft, {key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual([]);
  });

  it("scratch: stops further recipients after a store refusal", async () => {
    const host = delivery({targets:[COORDINATOR, WORKER], projectManagerLinkId:COORDINATOR.linkId, send:async () => {
      backend.comments.refuse("unknown comment schema"); return {status:"accepted",providerId:"fake",messageId:"m1"};
    }});
    render(<Bridge>{compact(host)}</Bridge>);
    const group=await openPicker();
    fireEvent.click(checkbox(group,"bravo"));
    fireEvent.keyDown(group,{key:"Escape"});
    await startThread("fixture","Add triage and bravo to thread and send");
    await waitFor(() => expect(wire("comments.receipt_record").length).toBeGreaterThan(0));
    await flush(); await flush();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["triage"]);
  });

  it("scratch: a fresh thread does not inherit the previous draft override", async () => {
    const host=delivery({targets:[COORDINATOR, WORKER],projectManagerLinkId:COORDINATOR.linkId});
    render(compact(host));
    const group=await openPicker();
    fireEvent.click(checkbox(group,"triage")); fireEvent.click(checkbox(group,"bravo"));
    fireEvent.keyDown(group,{key:"Escape"});
    await startThread("comment for bravo","Add bravo to thread and send");
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole("button",{name:"New comment thread"}));
    expect(screen.getByRole("button",{name:/^Change recipient/}).getAttribute("aria-label")).toEqual("Change recipient: triage");
  });

  it("scratch: full picker shows every recipient used for reply", async () => {
    const thread=await openCommentThread({kind:"task", v:1,taskId:"a1"});
    for (const target of [COORDINATOR,WORKER]) {
      await addCommentRecipient(thread.id,{project_id:"p1", kind:target.recipient.kind, source:target.recipient.source,target_id:target.recipient.targetId});
    }
    const host=delivery({targets:[COORDINATOR,WORKER],projectManagerLinkId:COORDINATOR.linkId});
    render(<CommentThreads subject={subject} delivery={host}/>);
    const draft=await screen.findByRole("textbox",{name:"Comment on TH-1"});
    fireEvent.change(draft,{target:{value:"fixture for selected"}});
    // Adapted (explicit-choice cut, Bravo 2026-11-24): two registered recipients
    // ask for a choice per comment (no group send, no substitute manager);
    // what the selector shows is what is sent.
    const selector = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Send to" });
    await waitFor(() => expect(selector.querySelectorAll("option[value='link-b']").length).toBe(1));
    fireEvent.keyDown(draft,{key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: COORDINATOR.linkId } });
    await screen.findByRole("button", { name: /to trisha$/ });
    fireEvent.keyDown(draft,{key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["triage"]);
  });

  it("shows who it goes to (the project manager by default), listed first and marked", async () => {
    const host = delivery({ targets: [WORKER, RAY, COORDINATOR], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const control = await screen.findByRole("button", { name: /^Change recipient/ });
    expect(control.textContent).toContain("triage");
    const group = await openPicker();
    const names = within(group).getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"));
    expect(names).toEqual(["triage", "bravo", "ray"]);
    expect(checkbox(group, "triage").checked).toBe(true);
    expect(checkbox(group, "bravo").checked).toBe(false);
    expect(within(group).getByTitle("Project manager")).toBeTruthy();
  });

  it("sends to one other chosen agent instead", async () => {
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const group = await openPicker();
    fireEvent.click(checkbox(group, "triage"));
    fireEvent.click(checkbox(group, "ray"));
    fireEvent.keyDown(group, { key: "Escape" });
    expect((await screen.findByRole("button", { name: /^Change recipient/ })).textContent).toContain("ray");
    await startThread("For Ray", "Add ray to thread and send");
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(RAY);
    expect(wire("comments.entry_admit")).toHaveLength(1);
  });

  it("sends one comment to several chosen agents in one admission", async () => {
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const group = await openPicker();
    fireEvent.click(checkbox(group, "ray"));
    fireEvent.keyDown(group, { key: "Escape" });
    await startThread("For both", "Add triage and ray to thread and send");
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map((call) => call[0].label).sort()).toEqual(["ray", "triage"]);
    const admits = wire("comments.entry_admit");
    expect(admits).toHaveLength(1);
    expect((admits[0]!.recipients as unknown[]).length).toBe(2);
    const keys = host.send.mock.calls.map((call) => call[1].key);
    expect(new Set(keys).size).toBe(2);
  });

  // Adapted (explicit-choice cut, Bravo 2026-11-24): a new recipient joins only
  // through the explicit, durable "Add <name> to thread" (it sends nothing);
  // the comment then goes to the one ticked for it. Never a hidden add.
  it("an existing thread shows its recipients on the same control; adding one is explicit, then the comment goes there", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const control = await waitFor(() => {
      const button = screen.getByRole("button", { name: /^Change recipient/ });
      expect(button.textContent).toContain("bravo");
      return button;
    });
    fireEvent.click(control);
    const group = await screen.findByRole("group", { name: "Send to" });
    expect(checkbox(group, "bravo").checked).toBe(true);
    fireEvent.click(within(group).getByRole("button", { name: "Add ray to thread" }));
    await waitFor(() =>
      expect(wire("comments.recipient_add").map((args) => (args.recipient as { target_id: string }).target_id)).toContain("a_ray"));
    expect(host.send).not.toHaveBeenCalled();
    const after = await screen.findByRole("group", { name: "Send to" });
    await waitFor(() => expect(checkbox(after, "ray").disabled).toBe(false));
    fireEvent.click(checkbox(after, "ray"));
    fireEvent.keyDown(after, { key: "Escape" });
    const draft = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Ray, take this" } });
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(RAY);
  });

  it("Save only when nothing is chosen", async () => {
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const group = await openPicker();
    fireEvent.click(checkbox(group, "triage"));
    fireEvent.keyDown(group, { key: "Escape" });
    await startThread("Just a note", "Save comment");
    await flush();
    await flush();
    expect(host.send).not.toHaveBeenCalled();
  });
});

describe("CommentThreads: an explicit recipient choice is never replaced", () => {
  const compactWith = (host: CommentDelivery, port?: ReturnType<typeof createRuntimeCommentsPort>) => (
    <CommentThreads subject={subject} delivery={host} presentation="discussion" marks {...(port ? { port } : {})} />
  );
  async function choose(names: { untick?: string[]; tick?: string[] }) {
    fireEvent.click(await screen.findByRole("button", { name: /^Change recipient/ }));
    const group = await screen.findByRole("group", { name: "Send to" });
    for (const name of names.untick ?? []) fireEvent.click(within(group).getByRole("checkbox", { name }));
    for (const name of names.tick ?? []) fireEvent.click(within(group).getByRole("checkbox", { name }));
    fireEvent.keyDown(group, { key: "Escape" });
  }

  it("a first comment that failed after its thread opened keeps its explicit recipient for the retry", async () => {
    const runtime = domainCommentsRuntime();
    let failOnce = true;
    const port = createRuntimeCommentsPort({
      ...runtime,
      async append(...args: Parameters<typeof runtime.append>) {
        if (failOnce) {
          failOnce = false;
          throw new Error("disk full");
        }
        return runtime.append(...args);
      },
    });
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId });
    render(compactWith(host, port));
    await choose({ untick: ["triage"], tick: ["bravo"] });
    await startThread("For Bravo only", "Add bravo to thread and send");
    // The thread exists; its first comment did not save and its text moved to it.
    const reply = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    expect((reply as HTMLTextAreaElement).value).toBe("For Bravo only");
    // Once its (empty) membership is read, the explicit choice stands for the retry.
    await waitFor(() => expect(screen.getByRole("button", { name: /^Change recipient/ }).getAttribute("aria-label")).toBe("Change recipient: bravo"));
    fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
  });

  it("an explicit Save only also carries over to the retry (nothing is sent)", async () => {
    const runtime = domainCommentsRuntime();
    let failOnce = true;
    const port = createRuntimeCommentsPort({
      ...runtime,
      async append(...args: Parameters<typeof runtime.append>) {
        if (failOnce) {
          failOnce = false;
          throw new Error("disk full");
        }
        return runtime.append(...args);
      },
    });
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId });
    render(compactWith(host, port));
    await choose({ untick: ["triage"] });
    await startThread("A note", "Save comment");
    const reply = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
    await flush();
    await flush();
    expect(wire("comments.entry_append").length).toBeGreaterThan(0);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("when the only chosen agent is unlinked, the control stays and offers an explicit Save only", async () => {
    const host = delivery({ targets: [WORKER], projectManagerLinkId: null });
    const { rerender } = render(compactWith(host));
    await choose({ tick: ["bravo"] });
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Was for bravo" } });
    rerender(compactWith({ ...host, targets: [] }));
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await flush();
    expect(wire("comments.thread_open")).toEqual([]);
    // Still choosable: Save only, explicitly, without sending.
    fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Send to" })).getByRole("button", { name: "Save only" }));
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.thread_open")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(1));
    expect(host.send).not.toHaveBeenCalled();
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

    await startThread("Can you check the query string?", "Add triage to thread and send (Send first comment of a new comment thread)");
    await screen.findByText("Saved as TH-1#1.");
    await waitFor(() => expect(within(row("TH-1#1")).getByRole("status").textContent).toBe("Sending to triage…"));

    // Registration and admission carry the membership they were decided on (an empty thread, then its own row).
    // ... and the exact link chosen at the click (successor 4).
    const COORDINATOR_LINK = { link_id: "link-t", recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage" } };
    expect(wire("comments.recipient_add")).toEqual([{ thread_id: "thread-1", recipient: {
      project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage",
    }, expected_membership: { active: [], removed: [] }, expected_links: [COORDINATOR_LINK] }]);
    expect(wire("comments.entry_admit")).toEqual([
      { entry_id: "entry-1", recipients: [{ thread_recipient_id: "recipient-1", label: "triage" }], expected_membership: { active: ["recipient-1"], removed: [] }, expected_links: [COORDINATOR_LINK] },
    ]);
    const [target, message] = host.send.mock.calls[0];
    expect(target).toEqual(COORDINATOR);
    expect(message.key).toBe("lens-comment:snap-1");
    expect(JSON.parse(message.text)).toEqual({
      type: "message-thread",
      source: "action-board",
      payload: {
        id: "T-1/TH-1", type: "task", seq: 0, content: "Can you check the query string?",
        reply: 'python3 -I /test/lens_thread.py --home /test/data reply T-1/TH-1 "<your reply>"',
        history: "python3 -I /test/lens_thread.py --home /test/data history T-1/TH-1",
      },
    });
    expect(wire("comments.receipt_record")).toEqual([]);

    await act(async () => answer({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByTitle("triage: Sent · m_42")).toBeTruthy());
    expect(wire("comments.receipt_record")).toEqual([
      { entry_recipient_id: "snap-1", state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_42" },
    ]);
    expect(within(row("TH-1#1")).queryByText(NOT_SENT_MARKER)).toBeNull();
  });

  it("a comment's text links the tickets it names (references on the comment surface)", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const thread = await port.openThread(subject);
    await port.appendComment(thread.id, "Blocked until T-31 lands.");
    render(<CommentThreads subject={subject} port={port} />);
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    expect(within(record).getByRole("button", { name: "T-31" })).toBeTruthy();
    expect(record.textContent).toContain("Blocked until T-31 lands.");
  });

  it("names a historical receipt from its exact link and keeps its original label for replay", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const thread = await port.openThread(subject);
    const selected = await port.addRecipient(thread.id, WORKER.recipient);
    const entry = await port.appendComment(thread.id, "An older comment");
    const admission = await port.admitForDelivery(entry.id, [{ threadRecipientId: selected.id, label: WORKER.recipient.targetId }]);
    await port.recordReceipt(admission.recipients[0].snapshotId, { state: "unknown", detail: "No confirmation" });
    let accept!: (value: CommentDeliveryOutcome) => void;
    const host = delivery({ send: () => new Promise((resolve) => { accept = resolve; }) });
    const { container } = render(<CommentThreads subject={subject} delivery={host} port={port} />);
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    expect(record.textContent).not.toContain(WORKER.recipient.targetId);
    expect(within(record).getByText("bravo: Delivery unknown")).toBeTruthy();
    fireEvent.click(within(record).getByRole("button", { name: "Send TH-1#1 to bravo again" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(record.textContent).toContain("Sending to bravo");
    expect(container.textContent).not.toContain(WORKER.recipient.targetId);
    await act(async () => accept({ status: "accepted", providerId: "lens.nexus", messageId: "m_retry" }));
    await within(record).findByTitle("bravo: Sent · m_retry");
    expect(wire("comments.entry_admit").at(-1)).toEqual({
      entry_id: entry.id, recipients: [{ thread_recipient_id: selected.id, label: WORKER.recipient.targetId }],
    });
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
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");
    const failed = await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByTitle("Nexus is not connected.");
    expect(failed.textContent).toBe("Not sent");
    expect(failed.querySelector("svg")).not.toBeNull();
    expect(row("TH-1#1").textContent).not.toContain("Nexus is not connected.");
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Details" }));
    expect(within(row("TH-1#1")).getByText("Nexus is not connected.")).toBeTruthy();

    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage again" }));
    await waitFor(() => expect(within(row("TH-1#1")).getByTitle("triage: Sent · m_43")).toBeTruthy());

    expect(host.send).toHaveBeenCalledTimes(2);
    expect(host.send.mock.calls[1][1]).toEqual(host.send.mock.calls[0][1]);
    // The retry replayed the frozen admission: one snapshot.
    expect(wire("comments.entry_admit")).toHaveLength(2);
    expect(host.send.mock.calls[1][1].key).toBe("lens-comment:snap-1");
    expect(wire("comments.receipt_record").map((args) => args.state)).toEqual(["failed", "accepted_by_bus"]);
  });

  it("records an unconfirmed send as unknown, never as sent, and offers Retry", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      // A provider answer without a message id is not a receipt.
      send: async () => ({ status: "accepted" }) as unknown as CommentDeliveryOutcome,
    });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");
    await waitFor(() => expect(within(row("TH-1#1")).getByText("triage: Delivery unknown")).toBeTruthy());
    expect(within(row("TH-1#1")).getByRole("button", { name: "Send TH-1#1 to triage again" })).toBeTruthy();
    expect(wire("comments.receipt_record")[0]).toMatchObject({ state: "unknown" });
  });

  it("keeps a refused admission on its row and retries the same recipient after recovery", async () => {
    const host = delivery({ assigneeLinkId: "link-t" });
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    vi.spyOn(port, "admitForDelivery").mockRejectedValueOnce(new Error("The agent link is unavailable."));
    render(<CommentThreads subject={subject} port={port} delivery={host} />);
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");

    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    const warning = await within(entry).findByTitle(/agent link is unavailable/);
    expect(warning.textContent).toBe("Not sent");
    expect(warning.querySelector("svg")).not.toBeNull();
    expect(entry.textContent).not.toContain(warning.title);
    fireEvent.click(within(entry).getByRole("button", { name: "Details" }));
    expect(within(entry).getByText(warning.title)).toBeTruthy();
    fireEvent.click(within(entry).getByRole("button", { name: "Details" }));
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.receipt_record")).toEqual([]);

    fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: WORKER.linkId } });
    fireEvent.click(within(entry).getByRole("button", { name: "Send TH-1#1 to triage again" }));
    await within(entry).findByTitle("triage: Sent · m_42");
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
    expect(wire("comments.entry_append")).toHaveLength(1);
  });

  it("sends to the agent while the reply door is stopped", async () => {
    backend.comments.stopReplyDoor();
    const host = delivery({ assigneeLinkId: "link-t" });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");
    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(entry).findByTitle("triage: Sent · m_42");
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
  });

  it("says when the provider accepted it but the receipt could not be saved, and never shows it as sent", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      send: async () => {
        backend.comments.refuse("the disk is full");
        return { status: "accepted", providerId: "lens.nexus", messageId: "m_44" };
      },
    });
    render(<Bridge><CommentThreads subject={subject} delivery={host} /></Bridge>);
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");

    await waitFor(() => expect(within(row("TH-1#1")).getByTitle(/accepted it \(m_44\), but Lens could not save the receipt/)).toBeTruthy());
    expect(within(row("TH-1#1")).queryByText(/Accepted by the bus/)).toBeNull();
    expect(screen.getByText(STORE_READ_ONLY_TEXT)).toBeTruthy();

    backend.comments.restore();
    await act(async () => {
      await recordCommentReceipt("snap-1", { state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_44" });
    });
    await within(row("TH-1#1")).findByTitle("triage: Sent · m_44");
    expect(within(row("TH-1#1")).queryByText("Receipt unavailable")).toBeNull();
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("keeps the provider's refusal in Details when the failed receipt also cannot be saved", async () => {
    const host = delivery({
      assigneeLinkId: "link-t",
      send: async () => {
        backend.comments.refuse("the disk is full");
        return { status: "refused", reason: "The gateway is offline." };
      },
    });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");
    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    const status = await within(entry).findByTitle(/The gateway is offline/);
    expect(status.textContent).toBe("Not sent");
    expect(status.title).toContain("the disk is full");
    expect(entry.textContent).not.toMatch(/gateway|disk is full/);
    fireEvent.click(within(entry).getByRole("button", { name: "Details" }));
    expect(within(entry).getByText(status.title)).toBeTruthy();
  });

  it("sends nothing once the comment store is refused: the panel goes read-only", async () => {
    const host = delivery();
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Ping", "Send first comment of a new comment thread");
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    fireEvent.change(screen.getByRole("combobox", { name: "Send to" }), { target: { value: "link-t" } });

    backend.comments.refuse("unknown comment schema");
    fireEvent.click(within(row("TH-1#1")).getByRole("button", { name: "Add triage to thread and send TH-1#1" }));

    await screen.findByText(STORE_READ_ONLY_TEXT);
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1/ })).toBeNull();
  });

  it("shows the agent's reply in the same thread with authenticated relay provenance", async () => {
    const host = delivery({ assigneeLinkId: "link-t" });
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    await startThread("Can you check the query string?", "Add triage to thread and send (Send first comment of a new comment thread)");
    await waitFor(() => expect(within(row("TH-1#1")).getByTitle("triage: Sent · m_42")).toBeTruthy());

    act(() => {
      backend.comments.relayEntry("thread-1", { author: { type: "agent", id: "a_triage", label: "triage" }, body: "Checked: the redirect drops it." });
    });

    const reply = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
    expect(within(reply).getByText("Checked: the redirect drops it.")).toBeTruthy();
    expect(within(reply).getByText("triage")).toBeTruthy();
    expect(within(reply).getByRole("button", { name: RELAY_PROVENANCE_LABEL })).toBeTruthy();
    // A reply is never the user's and carries no delivery line or send action.
    expect(reply.getAttribute("data-author")).toBe("agent");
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
    await startThread("Ping", "Add triage to thread and send (Send first comment of a new comment thread)");
    await waitFor(() => expect(within(row("TH-1#1")).getByTitle("No.")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Close comment thread TH-1" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send TH-1#1 to triage again" })).toBeNull());
  });
});
