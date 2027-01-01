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
import { fileOwnerRecipient, type CommentSubjectInput } from "@/ports/comments/CommentsPort";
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
  label: "bot",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_bot" },
  state: "offline",
};

type Send = (target: CommentDeliveryTarget, message: { text: string; key: string }) => Promise<CommentDeliveryOutcome>;

function delivery(fields: Partial<CommentDelivery> & { send?: Send } = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(fields.send ?? (async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" })));
  return { targets: [COORDINATOR, WORKER], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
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

/**
 * who a comment goes to is chosen by @mention (the recipient picker is retired).
 * Type `before` and "@query" into the field, the caret at the end, and pick the first
 * match with Enter, as a person does.
 */
async function mentionIn(field: HTMLElement, before: string, query: string) {
  const area = field as HTMLTextAreaElement;
  const value = `${before}@${query}`;
  fireEvent.change(area, { target: { value } });
  area.setSelectionRange(value.length, value.length);
  fireEvent.keyDown(area, { key: "Enter" });
  await flush();
}

/**
 *: the owner's chip LEADS the field while writing (absent when there is no
 * owner, or while the text itself mentions the owner).
 */
function leading(field: HTMLElement): (string | null)[] {
  const holder = field.closest(".lens-comments-mention-field");
  return [...(holder?.querySelectorAll<HTMLElement>(
    ".lens-comments-mention-ink .lens-comments-mention-lead .lens-comments-mention-chip[data-owner='true']",
  ) ?? [])].map((chip) => chip.getAttribute("data-mention"));
}

async function startThread(body: string, sendName: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), { target: { value: body } });
  fireEvent.click(sendName.startsWith("Save") ? screen.getByRole("button", { name: sendName }) : plainSend(sendName));
}

//: no sticky membership. A mention sends this comment to the agent and never
// makes them a standing recipient of the thread, so no Send says anyone joins it.
const JOIN_WORDS = /later comments|joins/i;
function checkPlain(button: HTMLElement): HTMLElement {
  expect(button.getAttribute("title") ?? "").not.toMatch(JOIN_WORDS);
  return button;
}
function plainSend(name: string | RegExp): HTMLElement {
  return checkPlain(screen.getByRole("button", { name }));
}
async function findPlainSend(name: string | RegExp): Promise<HTMLElement> {
  return checkPlain(await screen.findByRole("button", { name }));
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
  it("a projectless file thread goes to its file owner plus its own mentions, owner first, one Nexus send each", async () => {
    const direct = { providerId: "lens.nexus", gatewayUrl: COORDINATOR.recipient.source, agentId: "a_box", node: "peer" };
    const owner: CommentDeliveryTarget = {
      linkId: "owner-box", label: "box@peer", recipient: fileOwnerRecipient(direct), direct, state: "online",
    };
    const workerDirect = { providerId: "lens.nexus", gatewayUrl: COORDINATOR.recipient.source, agentId: "a_bot", node: null };
    const rosterWorker: CommentDeliveryTarget = {
      linkId: "direct-bot", label: "bot", recipient: fileOwnerRecipient(workerDirect), direct: workerDirect, unlinked: true, state: "online",
    };
    const projectless: CommentSubjectInput = {
      kind: "file", path: "/standalone/note.md",
      placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Editable text" },
    };
    const store = createRuntimeCommentsPort(domainCommentsRuntime());
    const addRecipient = vi.fn(store.addRecipient);
    const addressEntry = vi.fn(store.addressEntry);
    const host = delivery({ targets: [owner], rosterTargets: [rosterWorker], fileOwnerOnly: true, ownerLinkId: owner.linkId, ownerId: "a_box" });
    render(<CommentThreads subject={projectless} delivery={host} port={{ ...store, addRecipient, addressEntry }} />);
    await startThread("@bot @box@peer please edit this paragraph", "Send first comment of a new comment thread to box@peer and bot");
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @box@peer @bot/);
    expect(addressEntry).toHaveBeenCalledTimes(1);
    expect(addressEntry.mock.calls[0]![1].map((item) => [item.label, item.agentId])).toEqual([["box@peer", "a_box"], ["bot", "a_bot"]]);
    expect(addRecipient).not.toHaveBeenCalled();
    expect(host.send.mock.calls.map(([target]) => target.linkId)).toEqual(["owner-box", "direct-bot"]);
    for (const [, message] of host.send.mock.calls) {
      expect(Object.keys(message).sort()).toEqual(["key", "text"]);
      expect(JSON.parse(message.text)).toMatchObject({ type: "message-thread", payload: { content: "@bot @box@peer please edit this paragraph" } });
    }
  });

  it("a file's owner changed since the last comment: the next Send goes to the owner as it is now; nothing is re-sent", async () => {
    const owner = (agentId: string, label: string, node: string | null): CommentDeliveryTarget => {
      const direct = { providerId: "lens.nexus", gatewayUrl: COORDINATOR.recipient.source, agentId, node };
      return { linkId: label, label, direct, recipient: fileOwnerRecipient(direct), state: "online" };
    };
    const original = owner("a_shared", "box@peer", "peer");
    const next = owner("a_next", "box", null);
    const projectless: CommentSubjectInput = {
      kind: "file", path: "/standalone/retry.md",
      placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Editable text" },
    };
    const host = delivery({ fileOwnerOnly: true, targets: [original], ownerLinkId: original.linkId, ownerId: "a_shared" });
    host.send.mockResolvedValueOnce({ status: "unknown", reason: "Reply lost" });
    const renderOwner = (target: CommentDeliveryTarget, ownerId: string) => <CommentThreads subject={projectless}
      delivery={{ ...host, targets: [target], ownerLinkId: target.linkId, ownerId }} />;
    const { rerender } = render(renderOwner(original, "a_shared"));
    await startThread("First note", "Send first comment of a new comment thread to box@peer");
    const first = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    // A lost reply leaves delivery unconfirmed. Only a refusal proves it failed.
    await within(first).findByText("On its way to @box@peer. Lens is asking Nexus.");
    expect(within(first).queryByText(/Not sent to|Sent to @box@peer/)).toBeNull();
    expect(within(first).queryByRole("button", { name: /again|retry/i })).toBeNull();

    rerender(renderOwner(next, "a_next"));
    expect(host.send).toHaveBeenCalledTimes(1);
    const input = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    // Rule 3 + 5: replying to the thread addressed to old owner box@peer warns instead of
    // silently redirecting to the new owner; a leading @mention explicitly sends to box.
    expect(screen.queryByRole("button", { name: "Send comment on TH-1 to box" })).toBeNull();
    fireEvent.change(input, { target: { value: "@box New note" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1 to box" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls[1][0]).toEqual(next);
  });

  it("shows the selected agent's name from its own project link without exposing its raw id", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const elsewhere = {
      ...WORKER, linkId: "elsewhere", label: "Other agent", recipient: { ...WORKER.recipient, source: "other" },
    };
    const { container } = render(<CommentThreads subject={subject} delivery={delivery({ targets: [elsewhere, WORKER] })} />);
    const recipients = await screen.findByRole("group", { name: "Selected recipients" });
    const chip = recipients.querySelector<HTMLElement>(".lens-chip")!;
    expect(chip).toBeTruthy();
    expect(chip.textContent).toBe(WORKER.label);
    expect(chip.getAttribute("title")).toBe(WORKER.label);
    expect(screen.queryByTitle(WORKER.recipient.targetId)).toBeNull();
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

  //: who it goes to is the owner (a task's assignee) plus its mentions; the
  // draft waits, editable, until the delivery (and so its owner) is known.
  it("keeps a new draft editable until its owner is known", async () => {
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

    rerender(<CommentThreads subject={subject} delivery={{ ...host, loading: false, targets: [COORDINATOR], ownerLinkId: COORDINATOR.linkId }} />);
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
  });

  it("allows an explicit Save only while waiting for the project's targets", async () => {
    const host = delivery({ targets: [], loading: true });
    render(<CommentThreads subject={subject} delivery={host} />);
    // no recipient picker; while who it goes to is not known, the composer's own Save only stays.
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.change(draft, { target: { value: "For my notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Save only" }));
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(host.send).not.toHaveBeenCalled();
  });

  // a thread's registered row (reviewer's) is no default, and the send does not
  // wait for the thread's rows: the comment goes to the owner plus its mentions at once.
  it("does not wait for the thread's rows: the owner gets it while they are still being read, never the row's agent", async () => {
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
    const host = delivery({ ownerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} port={port} />);
    const draft = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Check the thread" } });
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls.map(([target]) => target)).toEqual([COORDINATOR]);
    await act(async () => finish());
  });

  //: the owner (the task's assignee) leads; the linked PM is no default, and
  // without an owner nobody is.
  it("leads with the owner (the assignee), never the linked PM, and has no default without an owner", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: WORKER.linkId });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    // The owner's chip leads inside the field.
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Check the release" } });
    await waitFor(() => expect(leading(draft)).toEqual(["bot"]));

    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [WORKER] }} />);
    expect(leading(draft)).toEqual(["bot"]);
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, WORKER], ownerLinkId: null }} />);
    expect(leading(draft)).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });

  //: a thread's registered rows are no default (no sticky membership), and the
  // project manager is never one in their place: with no owner and no mention, Save only.
  it("never defaults to the thread's registered rows, even with the same agent ID linked on two gateways, nor to the PM in their place", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: "archived-gateway", target_id: WORKER.recipient.targetId,
    });
    const otherWorker = { ...WORKER, linkId: "another-bot", recipient: { ...WORKER.recipient, source: "other-gateway" } };
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, targets: [COORDINATOR, otherWorker, WORKER] });
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    const draft = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Which one?" } });
    // No "choose" prompt either: nobody is asked to pick among the thread's rows.
    await flush();
    expect(screen.queryByText(/Several agents are on this thread/)).toBeNull();
    expect(leading(draft)).toEqual([]);
    const restoredWorker = { ...otherWorker, recipient: { ...WORKER.recipient, source: "archived-gateway" } };
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, restoredWorker, WORKER] }} />);
    expect(leading(draft)).toEqual([]);
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, otherWorker] }} />);
    expect(leading(draft)).toEqual([]);
    // Nothing goes anywhere until the person mentions someone: the comment is only saved.
    fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
    await flush();
    await flush();
    expect(wire("comments.entry_append")).toHaveLength(1);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });

  //: the project manager is no default (only the owner is); a comment goes to
  // whom it mentions, and the field's chips are who it goes to.
  it("sends to the mentioned agent only; the PM, who is not the owner, does not get it", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<CommentThreads subject={subject} delivery={host} />);
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "For Bot" } });
    await flush();
    expect(leading(draft)).toEqual([]);
    await mentionIn(draft, "For ", "bo");
    expect(leading(draft)).toEqual([]);
    fireEvent.click(plainSend("Send first comment of a new comment thread to bot"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["bot"]);
  });

  // no resend in Lens. A comment saved without a send stays a saved,
  // unsent comment: its row offers no later send, whoever the owner is now.
  it("a saved, unsent comment offers no later send on its row", async () => {
    await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: WORKER.linkId });
    const { rerender } = render(<CommentThreads subject={subject} delivery={null} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "For later" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    rerender(<CommentThreads subject={subject} delivery={host} />);
    const draft = screen.getByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Next" } });
    await waitFor(() => expect(leading(draft)).toEqual(["bot"]));
    const saved = within(row("TH-1#1")).getByTitle("Saved here. Not sent to an agent yet.");
    expect(saved.textContent).toBe("not sent");
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1/ })).toBeNull();
    expect(host.send).not.toHaveBeenCalled();
  });

  //: the exact assignee (the owner) is shown before sending as the chip
  // leading the field, and on Send.
  it("shows the target before sending: the exact assignee as the leading owner chip and on Send", async () => {
    render(<CommentThreads subject={subject} delivery={delivery({ ownerLinkId: "link-t" })} />);

    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Check this" } });
    await waitFor(() => expect(leading(draft)).toEqual(["triage"]));
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(plainSend("Send first comment of a new comment thread to triage")).toBeTruthy();
  });

  it("never picks a target silently: without an exact assignee, Send saves only", async () => {
    const host = delivery();
    render(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} />
      </Bridge>,
    );
    // No owner, so no chip leads the field.
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    fireEvent.change(draft, { target: { value: "Check the redirect" } });
    expect(leading(draft)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread" }));
    await screen.findByText("Saved as TH-1#1. Not sent to an agent yet.");
    expect(within(row("TH-1#1")).getByText(NOT_SENT_MARKER)).toBeTruthy();
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    // No target chosen for this comment thread: the unsent comment offers no send.
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1 to/ })).toBeNull();

    //: a mention in the next comment chooses that comment's target, explicitly;
    // it never carries over to the saved one (which still offers no send).
    const reply = screen.getByRole("textbox", { name: "Comment on TH-1" });
    await mentionIn(reply, "", "bo");
    expect(within(row("TH-1#1")).queryByRole("button", { name: /^Send TH-1#1 to/ })).toBeNull();
    expect(host.send).not.toHaveBeenCalled();
    fireEvent.change(reply, { target: { value: "@bot please check the redirect" } });
    fireEvent.click(plainSend("Send comment on TH-1 to bot"));
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#2" })).findByText(/Sent to @bot/);
    expect(host.send).toHaveBeenCalledWith(WORKER, expect.objectContaining({ key: expect.stringMatching(/^lens-comment:\S+$/) }));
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
  // the compact recipient control ("Change recipient", its checklist) is retired;
  // who it goes to is the default (trailing chip in the field) plus the @mentioned agents.
  const newDraft = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });

  it("a refused second recipient shows Nexus's words in the compact panel; there is no Retry and one address write", async () => {
    const host = delivery({ targets:[COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId,
      send: async(target) => target === WORKER ? {status:"refused", reason:"fixture offline"} : {status:"accepted", providerId:"fake", messageId:"m1"} });
    render(<Bridge>{compact(host)}</Bridge>);
    const draft = await newDraft();
    await mentionIn(draft, "fixture ", "tri");
    await mentionIn(draft, "fixture @triage ", "bo");
    fireEvent.click(plainSend("Send to triage and bot"));
    await screen.findByText("Not sent to @bot: fixture offline");
    expect(screen.queryByRole("button", { name: /again|retry/i })).toBeNull();
    expect(wire("comments.entry_address")).toHaveLength(1);
    expect((wire("comments.entry_address")[0]!.recipients as unknown[]).length).toBe(2);
    expect(host.send).toHaveBeenCalledTimes(2);
  });

  it("scratch: unlinking the explicitly picked target does not substitute the manager", async () => {
    const host = delivery({ targets:[COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId });
    const {rerender} = render(compact(host));
    const draft = await newDraft();
    await mentionIn(draft, "fixture for ", "bo");
    // The project manager is no default: the Send names reviewer alone.
    expect(await findPlainSend("Send to bot")).toBeTruthy();
    rerender(compact({...host, targets:[COORDINATOR]}));
    //: who it goes to is read from the text each time. "@reviewer" names no linked
    // agent now, so the composer says it only saves; the manager is never put in his place.
    expect(await screen.findByRole("button", { name: "Save comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
    fireEvent.keyDown(draft, {key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual([]);
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(wire("comments.entry_admit")).toEqual([]);
  });

  it("stops after a store refusal and retries only the receipt when the store reopens", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const host = delivery({
        targets: [COORDINATOR, WORKER],
        projectManagerLinkId: COORDINATOR.linkId,
        send: async () => {
          backend.comments.refuse("unknown comment schema");
          return { status: "accepted", providerId: "fake", messageId: "m1" };
        },
      });
      render(<Bridge>{compact(host)}</Bridge>);
      const draft = await newDraft();
      await mentionIn(draft, "fixture ", "tri");
      await mentionIn(draft, "fixture @triage ", "bo");
      fireEvent.click(plainSend("Send to triage and bot"));
      await waitFor(() => expect(wire("comments.receipt_record")).toHaveLength(1));
      await flush();
      expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["triage"]);

      backend.comments.restore();
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      const [original, retry] = wire("comments.receipt_record");
      expect(original).toMatchObject({ state: "accepted_by_bus" });
      expect(retry).toEqual(original);
      expect(wire("comments.receipt_record")).toHaveLength(2);
      expect(host.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scratch: a fresh thread does not inherit the previous draft override", async () => {
    const host=delivery({targets:[COORDINATOR, WORKER],projectManagerLinkId:COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId});
    render(compact(host));
    await mentionIn(await newDraft(), "comment for ", "bo");
    fireEvent.click(plainSend("Send to triage and bot"));
    await waitFor(() => expect(host.send.mock.calls.map(([target]) => target.label)).toContain("bot"));
    fireEvent.click(await screen.findByRole("button",{name:"New comment thread"}));
    // The new thread's draft starts from the owner again (manager), not the earlier mention.
    const fresh = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "First comment of a new comment thread" });
    expect(fresh.value).toBe("");
    fireEvent.change(fresh, { target: { value: "next" } });
    await waitFor(() => expect(leading(fresh)).toEqual(["triage"]));
    expect(plainSend("Send to triage")).toBeTruthy();
  });

  it("scratch: the full panel sends a reply only to the registered recipient mentioned", async () => {
    const thread=await openCommentThread({kind:"task", v:1,taskId:"a1"});
    for (const target of [COORDINATOR,WORKER]) {
      await addCommentRecipient(thread.id,{project_id:"p1", kind:target.recipient.kind, source:target.recipient.source,target_id:target.recipient.targetId});
    }
    const host=delivery({targets:[COORDINATOR,WORKER],projectManagerLinkId:COORDINATOR.linkId});
    render(<CommentThreads subject={subject} delivery={host}/>);
    const draft=await screen.findByRole("textbox",{name:"Comment on TH-1"});
    fireEvent.change(draft,{target:{value:"fixture for selected"}});
    //: the thread's registered rows are no group send and no default, nor is
    // the manager; a comment that mentions nobody (and has no owner) is only saved. What
    // a comment mentions is what is sent, through the agent's existing row.
    await flush();
    expect(screen.queryByText(/Several agents are on this thread/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.keyDown(draft,{key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    const adds = wire("comments.recipient_add").length;
    await mentionIn(draft, "fixture for selected ", "tri");
    await screen.findByRole("button", { name: /to triage$/ });
    fireEvent.keyDown(draft,{key:"Enter",ctrlKey:true});
    await flush(); await flush();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["triage"]);
    expect(wire("comments.recipient_add")).toHaveLength(adds);
  });

  //: the project manager is no default (no chip leads for them), but the
  // @ list still has them first and marked.
  it("shows who it goes to (nobody by default: the PM is no default); the @ list has the PM first and marked", async () => {
    const host = delivery({ targets: [WORKER, RAY, COORDINATOR], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const draft = await newDraft();
    fireEvent.change(draft, { target: { value: "Who takes this?" } });
    await flush();
    expect(leading(draft)).toEqual([]);
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    const value = "Who takes this? @";
    fireEvent.change(draft, { target: { value } });
    draft.setSelectionRange(value.length, value.length);
    const list = await screen.findByRole("listbox", { name: "Mention an agent" });
    const names = within(list).getAllByRole("option").map((option) => option.querySelector(".lens-comments-mention-name")?.textContent);
    expect(names).toEqual(["triage", "bot", "ray"]);
    expect(within(list).getByTitle("Project manager")).toBeTruthy();
    expect(host.send).not.toHaveBeenCalled();
  });

  // choosing another agent INSTEAD of the default was the retired picker's;
  // with no default, the mentioned agent is the only one it goes to.
  it("sends to the one mentioned agent when there is no default", async () => {
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: null });
    render(compact(host));
    const draft = await newDraft();
    fireEvent.change(draft, { target: { value: "For Ray" } });
    expect(leading(draft)).toEqual([]);
    await mentionIn(draft, "For ", "ra");
    fireEvent.click(await findPlainSend("Send to ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(RAY);
    expect(wire("comments.entry_address")).toHaveLength(1);
  });

  it("sends one comment to several mentioned agents: one address write, one send each", async () => {
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId });
    render(compact(host));
    const draft = await newDraft();
    await mentionIn(draft, "For both ", "tri");
    await mentionIn(draft, "For both @triage ", "ra");
    fireEvent.click(plainSend("Send to triage and ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map((call) => call[0].label).sort()).toEqual(["ray", "triage"]);
    const admits = wire("comments.entry_address");
    expect(admits).toHaveLength(1);
    expect((admits[0]!.recipients as unknown[]).length).toBe(2);
    const keys = host.send.mock.calls.map((call) => call[1].key);
    expect(new Set(keys).size).toBe(2);
  });

  //: the owner (here also on the thread) gets every comment; an @mention of an
  // agent not on the thread sends this comment to them too (their row is only the store's
  // admission key), and the Send names them. Never a hidden send, never a standing join.
  it("the owner is the default; a mention sends this comment to another as well, and the Send names them", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await addCommentRecipient(thread.id, {
      project_id: "p1", kind: WORKER.recipient.kind, source: WORKER.recipient.source, target_id: WORKER.recipient.targetId,
    });
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: WORKER.linkId });
    render(compact(host));
    const draft = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    fireEvent.change(draft, { target: { value: "Ray, take this" } });
    await waitFor(() => expect(leading(draft)).toEqual(["bot"]));
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    const adds = wire("comments.recipient_add").length;
    await mentionIn(draft, "Ray, take this ", "ra");
    expect(wire("comments.recipient_add")).toHaveLength(adds);
    expect(host.send).not.toHaveBeenCalled();
    fireEvent.click(await findPlainSend("Send to bot and ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.label).sort()).toEqual(["bot", "ray"]);
    // Nobody joins the thread by being sent a comment.
    expect(wire("comments.recipient_add")).toHaveLength(adds);
  });

  it("Save only when nothing is chosen", async () => {
    // nothing chosen = no default and no @mention (unticking the default was the retired picker's).
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: null });
    render(compact(host));
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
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
  // the explicit choice is an @mention (the recipient control is retired).
  const inField = (field: HTMLElement) => [...(field.closest(".lens-comments-mention-field")
    ?.querySelectorAll<HTMLElement>(".lens-comments-mention-ink .lens-comments-mention-chip") ?? [])]
    .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);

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
    // No default (no manager): without the carried choice the retry would only save.
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: null });
    render(compactWith(host, port));
    await mentionIn(await screen.findByRole("textbox", { name: "Start a comment thread" }), "For Bot only ", "bo");
    fireEvent.click(plainSend("Send to bot"));
    // The thread exists; its first comment did not save and its text moved to it.
    const reply = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    expect((reply as HTMLTextAreaElement).value).toBe("For Bot only @bot ");
    expect(inField(reply)).toEqual([["bot", null]]);
    // Once its (empty) membership is read, the explicit choice stands for the retry.
    await findPlainSend("Send to bot");
    fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0][0]).toEqual(WORKER);
  });

  // an explicit Save only while a default exists was the retired picker's;
  // with no default, Save carries over to the retry (nothing is sent).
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
    const host = delivery({ targets: [COORDINATOR, WORKER], projectManagerLinkId: null });
    render(compactWith(host, port));
    expect(screen.queryByRole("button", { name: /^Change recipient/ })).toBeNull();
    await startThread("A note", "Save comment");
    const reply = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
    await flush();
    await flush();
    expect(wire("comments.entry_append").length).toBeGreaterThan(0);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("when the only mentioned agent is unlinked, nothing is sent and the composer offers an explicit Save only", async () => {
    const host = delivery({ targets: [WORKER], projectManagerLinkId: null });
    const { rerender } = render(compactWith(host));
    const draft = await screen.findByRole("textbox", { name: "Start a comment thread" });
    await mentionIn(draft, "Was for ", "bo");
    await findPlainSend("Send to bot");
    rerender(compactWith({ ...host, targets: [] }));
    await flush();
    //: the route is read from the text; with "@reviewer" unlinked it names nobody,
    // so the composer's own action is an explicit Save only, and nothing has opened yet.
    expect(wire("comments.thread_open")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(1));
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });
});

// "this is just supposed to be a parser: check how many are
// mentioned, send them all in nexus". Send saves the comment, then resolves its owner (exact
// id) and every @mention from the host's delivery AT THE CLICK, and hands it to Nexus once per
// recipient. Each recipient's line is only Nexus's own answer; there is no Retry.
describe("CommentThreads: sending to an agent", () => {
  const COORDINATOR_OWNER = { ownerLinkId: "link-t", ownerId: "a_triage" };

  it("saves, then sends the owner and each mentioned agent ONE Nexus send of the comment's envelope, owner first", async () => {
    let answer: (outcome: CommentDeliveryOutcome) => void = () => undefined;
    const host = delivery({
      ...COORDINATOR_OWNER,
      send: (target) =>
        target.label === "triage"
          ? new Promise<CommentDeliveryOutcome>((resolve) => (answer = resolve))
          : Promise.resolve({ status: "accepted", providerId: "lens.nexus", messageId: "m_bot" }),
    });
    render(<Bridge><CommentThreads subject={subject} delivery={host} /></Bridge>);

    await startThread("@bot can you check the query string? @triage", "Send first comment of a new comment thread to triage and bot");
    await screen.findByText("Saved as TH-1#1.");
    await waitFor(() => expect(within(row("TH-1#1")).getByRole("status").textContent).toBe("Sending to triage, bot…"));
    // One store write records who it goes to; no membership, admission or link proof.
    expect(wire("comments.entry_address")).toEqual([{
      entry_id: "entry-1",
      recipients: [
        { recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_triage" }, label: "triage" },
        { recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "a_bot" }, label: "bot" },
      ],
    }]);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(wire("comments.recipient_add")).toEqual([]);

    await act(async () => answer({ status: "accepted", providerId: "lens.nexus", messageId: "m_42" }));
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @triage @bot/);
    expect(host.send).toHaveBeenCalledTimes(2);
    expect(host.send.mock.calls.map(([target]) => target)).toEqual([COORDINATOR, WORKER]);
    for (const [, message] of host.send.mock.calls) {
      // The comment's text in its message-thread envelope; nothing else is attached.
      expect(Object.keys(message).sort()).toEqual(["key", "text"]);
      expect(message.key).toMatch(/^lens-comment:\S+$/);
      expect(JSON.parse(message.text)).toMatchObject({
        type: "message-thread",
        source: "action-board",
        payload: { id: "T-1/TH-1", type: "task", content: "@bot can you check the query string? @triage" },
      });
    }
    expect(wire("comments.receipt_record").map(({ state }) => state).sort()).toEqual(["accepted_by_bus", "accepted_by_bus"]);
    expect(within(row("TH-1#1")).queryByText(NOT_SENT_MARKER)).toBeNull();
  });

  it("the owner's @name leads the saved text when the comment does not mention them", async () => {
    const host = delivery(COORDINATOR_OWNER);
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Can you check the query string?", "Send first comment of a new comment thread to triage");
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @triage/);
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(host.send.mock.calls[0][1].text).payload.content).toBe("@triage Can you check the query string?");
  });

  it("shows Nexus's error for that recipient, still sends the others, and offers no Retry; nothing is sent again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const host = delivery({
        ...COORDINATOR_OWNER,
        send: async (target) =>
          target.label === "bot"
            ? { status: "refused", reason: "agent not found" }
            : { status: "accepted", providerId: "lens.nexus", messageId: "m_t" },
      });
      const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
      await startThread("ping @bot", "Send first comment of a new comment thread to triage and bot");
      const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
      await within(record).findByText("Not sent to @bot: agent not found");
      expect(within(record).getByText(/Sent to @triage/)).toBeTruthy();
      expect(within(record).queryByRole("button", { name: /retry|again|retarget|clear/i })).toBeNull();
      expect(record.textContent).not.toMatch(/Retry|Retarget|stuck/);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      rerender(<CommentThreads subject={subject} delivery={{ ...host }} />);
      await flush();
      expect(host.send).toHaveBeenCalledTimes(2);
      expect(wire("comments.entry_address")).toHaveLength(1);
      expect(wire("comments.receipt_record").find(({ state }) => state === "failed")).toMatchObject({ detail: "agent not found" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("an @name with no live agent says it isn't a live agent; the others are still sent", async () => {
    const host = delivery(COORDINATOR_OWNER);
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("please look, @ghost and @bot", "Send first comment of a new comment thread to triage and bot");
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(record).findByText("Not sent to @ghost: @ghost isn't a live agent.");
    expect(within(record).getByText(/Sent to @triage @bot/)).toBeTruthy();
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["triage", "bot"]);
  });

  it("never falls back to a name: an owner id that is not live gets nothing and the panel says so", async () => {
    // The task's owner is a_manager_old; the live agent named manager is another agent.
    const host = delivery({ ownerLinkId: null, ownerId: "a_triage_old" });
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("please look", "Send first comment of a new comment thread");
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    // Never the raw id inline (coordinator 12-10): "Unknown agent", the id only on hover.
    const line = await within(record).findByText("Not sent to Unknown agent: The owner Unknown agent isn't a live agent, so it was not sent to them.");
    expect(line.closest("[title]")?.getAttribute("title")).toBe("a_triage_old");
    expect(record.textContent).not.toContain("a_triage_old");
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_address")).toEqual([]);
  });

  it("resolves at Send from the host's CURRENT delivery: a worker replaced after typing gets it; a gone worker gets nothing", async () => {
    const host = delivery({});
    const { rerender } = render(<CommentThreads subject={subject} delivery={host} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Start a comment thread" }), { target: { value: "@bot hi" } });
    await screen.findByRole("button", { name: "Send first comment of a new comment thread to bot" });
    // Typed against the old reviewer; another agent is reviewer when Send is pressed.
    const NEW_WORKER: CommentDeliveryTarget = {
      ...WORKER, linkId: "link-b2", state: "online", recipient: { ...WORKER.recipient, targetId: "a_bot_2" },
    };
    const renamed = { ...host, targets: [COORDINATOR, { ...WORKER, label: "robert" }, NEW_WORKER] };
    rerender(<CommentThreads subject={subject} delivery={renamed} />);
    fireEvent.click(screen.getByRole("button", { name: "Send first comment of a new comment thread to bot" }));
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @bot/);
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(host.send.mock.calls[0][0]).toEqual(NEW_WORKER);

    // Reviewer is gone by the next Send: nothing goes, and it says so.
    rerender(<CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR] }} />);
    const reply = screen.getByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(reply, { target: { value: "@bot again" } });
    fireEvent.click(screen.getByRole("button", { name: "Send comment on TH-1" }));
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#2" })).findByText(
      "Not sent to @bot: @bot isn't a live agent.",
    );
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("after a reload, the stored record says Sent to for accepted ones and Nexus's recorded error for failed ones, with no button", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const thread = await port.openThread(subject);
    const entry = await port.appendComment(thread.id, "@bot An older comment");
    const addressed = await port.addressEntry(entry.id, [
      { recipient: COORDINATOR.recipient, label: "triage" },
      { recipient: WORKER.recipient, label: "bot" },
    ]);
    // A receipt goes back with the key its send was given, where the store gives one.
    const [accepted, failed] = addressed.recipients.map(({ snapshotId, dispatchKey }) => ({ snapshotId, key: dispatchKey === undefined ? {} : { dispatchKey } }));
    await port.recordReceipt(accepted.snapshotId, { ...accepted.key, state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" });
    await port.recordReceipt(failed.snapshotId, { ...failed.key, state: "failed", detail: "agent not found" });
    const host = delivery(COORDINATOR_OWNER);
    render(<CommentThreads subject={subject} delivery={host} port={port} />);
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(record).findByText(/Sent to triage/);
    expect(within(record).getByText("Not sent to bot: agent not found")).toBeTruthy();
    expect(within(record).queryByRole("button", { name: /^Send |again|retry/i })).toBeNull();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a comment's text links the tickets it names (references on the comment surface)", async () => {
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const thread = await port.openThread(subject);
    await port.appendComment(thread.id, "Blocked until T-31 lands.");
    render(<CommentThreads subject={subject} port={port} />);
    const record = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    expect(await within(record).findByRole("button", { name: "T-31" })).toBeTruthy();
    expect(record.textContent).toContain("Blocked until T-31 lands.");
  });

  it("sends to the agent while the reply door is stopped", async () => {
    backend.comments.stopReplyDoor();
    const host = delivery(COORDINATOR_OWNER);
    render(<CommentThreads subject={subject} delivery={host} />);
    await startThread("Ping", "Send first comment of a new comment thread to triage");
    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(entry).findByText(/Sent to @triage/);
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(host.send.mock.calls[0][0]).toEqual(COORDINATOR);
  });

  it("an accepted send whose receipt could not be saved is still Nexus's accepted answer (data only)", async () => {
    const host = delivery({
      ...COORDINATOR_OWNER,
      send: async () => {
        backend.comments.refuse("the disk is full");
        return { status: "accepted", providerId: "lens.nexus", messageId: "m_44" };
      },
    });
    render(<Bridge><CommentThreads subject={subject} delivery={host} /></Bridge>);
    await startThread("Ping", "Send first comment of a new comment thread to triage");
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @triage/);
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("sends nothing once the comment store is refused: the panel goes read-only", async () => {
    const host = delivery(COORDINATOR_OWNER);
    render(<Bridge><CommentThreads subject={subject} delivery={host} /></Bridge>);
    const box = await screen.findByRole("textbox", { name: "Start a comment thread" });
    await act(async () => { fireEvent.change(box, { target: { value: "Ping" } }); });
    backend.comments.refuse("unknown comment schema");
    fireEvent.click(plainSend("Send first comment of a new comment thread to triage"));
    await screen.findByText(STORE_READ_ONLY_TEXT);
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_address")).toEqual([]);
  });

  it("shows the agent's reply in the same thread with authenticated relay provenance", async () => {
    const host = delivery(COORDINATOR_OWNER);
    render(<Bridge><CommentThreads subject={subject} delivery={host} /></Bridge>);
    await startThread("Can you check the query string?", "Send first comment of a new comment thread to triage");
    await within(await screen.findByRole("listitem", { name: "Comment TH-1#1" })).findByText(/Sent to @triage/);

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
});
