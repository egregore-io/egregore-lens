// @vitest-environment jsdom
// Who a comment goes to: the explicit-choice cut (Bob 2026-11-24). Through the
// REAL comments port and runtime bindings, with the fake backend behind
// `window.lensElectron`.
// - The automatic default is C40 as on b2dfeeb7: the thread's ONE eligible
//   recipient; with no registered recipient (membership known) the project
//   manager, then the assignee, else Save only; several registered: a choice
//   per comment. Unknown or failed membership is not "none".
// - Membership changes only by explicit, durable actions: "Add <name> to
//   thread" and "Remove <name> from thread". Neither sends. A reply never
//   subscribes its author. Choosing a subset for one comment changes nothing.
// - Suggestions (a replier, another thread here, the last agent sent to) are
//   Add chips bound to the exact linked identity: missing, ambiguous or
//   unlinked gives no chip action and no substitute.
// - An operation belongs to its owner and refusal epoch: a held admission or
//   provider answer never resumes after a refusal and recovery, or on another
//   port with the same ids; a fresh click there works.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  admitComment,
  appendComment,
  listCommentRecipients,
  openCommentThread,
  recordCommentReceipt,
  removeCommentRecipient,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string, targetId = `a_${name}`, linkId = `link-${name}`, extra: { source?: string } = {}): CommentDeliveryTarget {
  return {
    linkId, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: extra.source ?? SOURCE, targetId },
  };
}
const TRISHA = agent("trisha");
const BOB = agent("bob");
const RAY = agent("ray");
const SEVERAL = "Several agents are on this thread. Choose who this comment goes to.";

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [TRISHA, BOB, RAY], projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null, ...fields, send } as never;
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function panel(host: CommentDelivery, port?: CommentsPort) {
  return render(
    <Bridge>
      <CommentThreads subject={subject} delivery={host} presentation="discussion" marks {...(port ? { port } : {})} />
    </Bridge>,
  );
}

/** The open composer's send button, by what it visibly says. */
async function sendButton(text: string) {
  return waitFor(() => {
    const composers = [...document.querySelectorAll<HTMLElement>(".lens-comments-composer")];
    if (composers.length !== 1) throw new Error(`${composers.length} composers are open`);
    const buttons = within(composers[0]!).getAllByRole("button");
    const button = buttons.find((candidate) => candidate.textContent?.trim() === text);
    if (!button) {
      const read = buttons.map((candidate) => candidate.textContent?.trim()).filter(Boolean).join(" | ");
      throw new Error(`the composer has no button reading "${text}" (it reads: ${read})`);
    }
    return button as HTMLButtonElement;
  });
}

async function savedThread(body = "Is this gate right?") {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body });
  return thread;
}

async function reply(threadAlias: string, body: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: `Comment on ${threadAlias}` }), { target: { value: body } });
}

async function checklist() {
  fireEvent.click(await screen.findByRole("button", { name: /^Change recipient/ }));
  return screen.findByRole("group", { name: "Send to" });
}

function closePopover() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
}

async function members(threadId: string): Promise<string[]> {
  const { recipients } = await listCommentRecipients(threadId);
  return recipients.filter((row) => !row.removed_at).map((row) => row.recipient.target_id);
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set("a1", {
    id: "a1", ref: "T-1", title: "Plan release", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Bob's decisive sequence", () => {
  it("a reply never subscribes; Add and Remove change membership and never send; a subset changes nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    // 1. Bob replies: nothing is sent and membership stays [trisha].
    backend.comments.relayEntry(th.id, {
      body: "I can take it", author: { type: "agent", id: BOB.recipient.targetId, label: "bob" }, providerId: "lens.nexus",
    });
    const host = delivery();
    const first = panel(host);
    await reply("TH-1", "Who has this?");
    expect(await sendButton("Send to trisha")).toBeTruthy();
    expect(host.send).not.toHaveBeenCalled();
    expect(await members(th.id)).toEqual(["a_trisha"]);

    // 2. "Add bob to thread" sends nothing; after reload both are registered
    //    and there is no automatic group send.
    fireEvent.click(await screen.findByRole("button", { name: "Add bob to thread (replied here)" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_trisha", "a_bob"]));
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    first.unmount();
    const second = panel(host);
    await reply("TH-1", "Who has this?");
    expect(await screen.findByLabelText(SEVERAL)).toBeTruthy();
    expect((await sendButton("Send")).disabled).toBe(true);

    // 3. Choose only bob: one send, to bob only; both memberships unchanged.
    fireEvent.click(within(await checklist()).getByRole("checkbox", { name: "bob" }));
    closePopover();
    fireEvent.click(await sendButton("Send to bob"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].label).toBe("bob");
    await flush();
    expect(await members(th.id)).toEqual(["a_trisha", "a_bob"]);

    // 4. "Remove bob from thread" sends nothing; after reload trisha is again the sole default.
    fireEvent.click(within(await checklist()).getByRole("button", { name: "Remove bob from thread" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_trisha"]));
    await flush();
    expect(host.send).toHaveBeenCalledTimes(1);
    second.unmount();
    panel(host);
    await reply("TH-1", "Next");
    expect(await sendButton("Send to trisha")).toBeTruthy();
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("says Add and Remove are durable", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    panel(delivery());
    await reply("TH-1", "Hello");
    const list = await checklist();
    expect(within(list).getByRole("button", { name: "Remove trisha from thread" }).getAttribute("title"))
      .toBe("trisha will no longer receive later comments on this thread");
    expect(within(list).getByRole("button", { name: "Add bob to thread" }).getAttribute("title"))
      .toBe("bob will receive later comments on this thread");
  });
});

describe("suggestions bind to the exact linked identity", () => {
  it("a missing, ambiguous or unlinked suggestion offers no action and sends or adds nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    // A script reply whose name no linked agent has: missing.
    backend.comments.storeEntry(th.id, { kind: "reply", source: "local_script", body: "Hm", author: { type: "agent", label: "zed", id: "zed" } });
    // A relay reply whose agent id two linked agents share (another source): ambiguous.
    backend.comments.relayEntry(th.id, { body: "Seen", author: { type: "agent", id: "a_twin", label: "twin" }, providerId: "lens.nexus" });
    // Another thread on this subject whose recipient is not linked here: unlinked.
    const other = await savedThread("Other");
    await addCommentRecipient(other.id, { ...identity(RAY), target_id: "a_gone" });
    const twinA = agent("twin", "a_twin", "link-twin-a");
    const twinB = agent("twin", "a_twin", "link-twin-b", { source: "http://127.0.0.1:4200" });
    const host = delivery({ targets: [TRISHA, BOB, twinA, twinB] });
    const addsBefore = wire("comments.recipient_add").length;
    panel(host);
    fireEvent.click(await screen.findByRole("button", { name: "Reply to TH-1" }));
    await reply("TH-1", "Hello");
    await sendButton("Send to trisha");
    expect(screen.queryByRole("button", { name: /^Add zed to thread/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Add twin to thread \(/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Add a_gone to thread/ })).toBeNull();
    expect(wire("comments.recipient_add")).toHaveLength(addsBefore);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a suggestion whose agent is unlinked by the time it is pressed adds no one, never a namesake", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    backend.comments.relayEntry(th.id, { body: "Seen", author: { type: "agent", id: BOB.recipient.targetId, label: "bob" }, providerId: "lens.nexus" });
    const host = delivery();
    const addsBefore = wire("comments.recipient_add").length;
    const view = panel(host);
    await reply("TH-1", "Hello");
    const chip = await screen.findByRole("button", { name: "Add bob to thread (replied here)" });
    // Bob is unlinked; a namesake on another source is linked now.
    const namesake = agent("bob", "a_bob", "link-bob-2", { source: "http://127.0.0.1:4200" });
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={{ ...host, targets: [TRISHA, namesake] }} presentation="discussion" marks />
      </Bridge>,
    );
    fireEvent.click(chip);
    await flush();
    expect(wire("comments.recipient_add")).toHaveLength(addsBefore);
    expect(await members(th.id)).toEqual(["a_trisha"]);
  });
});

describe("unknown is never none", () => {
  it("a removed project manager and a failed membership read: no automatic send and no saved-row shortcut", async () => {
    const th = await savedThread();
    const pm = await addCommentRecipient(th.id, identity(RAY));
    await removeCommentRecipient(th.id, pm.id);
    const invoke = window.lensElectron!.invoke;
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (command, args) => {
      if (command === "comments.recipients_list") throw new Error("transient read failure");
      return invoke(command, args);
    });
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Who?");
    const button = await sendButton("Send");
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a removed project manager stays out of the default when membership is known", async () => {
    const th = await savedThread();
    const pm = await addCommentRecipient(th.id, identity(RAY));
    await removeCommentRecipient(th.id, pm.id);
    panel(delivery({ projectManagerLinkId: RAY.linkId }));
    await reply("TH-1", "Who?");
    expect(await sendButton("Save")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
  });

  it("several registered recipients require a choice: no group send, no substitute manager", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    await addCommentRecipient(th.id, identity(BOB));
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "For whom?");
    expect(await screen.findByLabelText(SEVERAL)).toBeTruthy();
    const button = await sendButton("Send");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
  });
});

describe("an operation never outlives its owner or refusal epoch", () => {
  function holdAfter(command: string) {
    const invoke = window.lensElectron!.invoke;
    let reached = false, release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (cmd, args) => {
      const result = await invoke(cmd, args);
      if (cmd === command) { reached = true; await gate; }
      return result;
    });
    return { reached: () => reached, release };
  }

  async function refuseThenRecover(threadId: string) {
    backend.comments.refuse("unknown comment schema");
    act(() => backend.comments.notify(threadId, "recipient_removed"));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull());
    backend.comments.restore();
    act(() => backend.comments.notify(threadId, "recipient_removed"));
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
  }

  it.each([1, 2])("a held admission never resumes after a refusal and recovery (%i chosen)", async (n) => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    if (n === 2) await addCommentRecipient(th.id, identity(BOB));
    const host = delivery();
    panel(host);
    await reply("TH-1", "Before refusal");
    if (n === 2) {
      const list = await checklist();
      fireEvent.click(within(list).getByRole("checkbox", { name: "trisha" }));
      fireEvent.click(within(list).getByRole("checkbox", { name: "bob" }));
      closePopover();
    }
    const hold = holdAfter("comments.entry_admit");
    fireEvent.click(await sendButton(n === 1 ? "Send to trisha" : "Send to trisha and bob"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    await refuseThenRecover(th.id);
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each([1, 2])("a held provider answer writes no receipt and sends to no one else after a refusal and recovery (%i chosen)", async (n) => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    if (n === 2) await addCommentRecipient(th.id, identity(BOB));
    const host = delivery();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.send.mockImplementation(async () => { await gate; return { status: "accepted", providerId: "lens.nexus", messageId: "m" }; });
    panel(host);
    await reply("TH-1", "Original send");
    if (n === 2) {
      const list = await checklist();
      fireEvent.click(within(list).getByRole("checkbox", { name: "trisha" }));
      fireEvent.click(within(list).getByRole("checkbox", { name: "bob" }));
      closePopover();
    }
    fireEvent.click(await sendButton(n === 1 ? "Send to trisha" : "Send to trisha and bob"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await refuseThenRecover(th.id);
    release();
    await flush(); await flush();
    expect({ sends: host.send.mock.calls.length, receipts: wire("comments.receipt_record").length }).toEqual({ sends: 1, receipts: 0 });
  });

  it("a held admission on port A never resumes on port B with the same ids; a fresh click on B works", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(TRISHA));
    const host = delivery();
    const portA = createRuntimeCommentsPort(domainCommentsRuntime());
    const view = panel(host, portA);
    await reply("TH-1", "On A");
    const hold = holdAfter("comments.entry_admit");
    fireEvent.click(await sendButton("Send to trisha"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    const portB = createRuntimeCommentsPort(domainCommentsRuntime());
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} presentation="discussion" marks port={portB} />
      </Bridge>,
    );
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    await reply("TH-1", "On B");
    fireEvent.click(await sendButton("Send to trisha"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
  });
});

describe("the zero-membership default is said to be durable", () => {
  it("a thread with no recipient goes to the project manager, and the button says the manager stays on it", async () => {
    await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "First ask");
    const button = await sendButton("Send to ray");
    expect(button.getAttribute("title") ?? "").toContain("ray will receive later comments on this thread");
  });
});

// Kept for the receipt plumbing used above.
void admitComment;
void recordCommentReceipt;
