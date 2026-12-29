// @vitest-environment jsdom
// Ticket discussions over the store kept in Nexus: the real ticket panel, port,
// commands and transport on a stand-in that keeps the store's guards.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import manifest from "../../../plugins/lens.action-board/lens-plugin.json";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { createFakeActionItemsBackend, domainActionItemsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { installLensRuntime, LensRuntimeProvider, lensRuntimeVisitFor } from "@/runtime/LensRuntimeProvider";
import type { LensRuntimeContract } from "@/runtime";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { writeSelectedActionId } from "@/ui/extensions/action-board/actionBoardStore";
import { ActionBoardDetailSurface } from "@/ui/extensions/action-board/ActionBoardSurface";
import { CommentThreads, sendComment } from "@/ui/features/comments";
import { focusMessage } from "@/ui/features/comments/messageFocus";
import { useToasts } from "@/stores/toasts";
import { useCommentThreads } from "@/ui/features/comments/useCommentThreads";
import { useProjectCommentThreads, useProjectDecisionDiscussions } from "@/ui/features/comments/useTaskDiscussionRows";
import { guardedStore, refusal } from "./__tests__/guardedStore";
import { lensClient, link } from "./__tests__/lensClient";

const backend = createFakeActionItemsBackend();
let store: ReturnType<typeof guardedStore>;

function ticket(id: string, ref: string, title: string): PersistedActionItem {
  return { ...EMPTY_DRAFT, id, ref, title, project: "Project One", egregoreProjectId: "p1",
    createdAt: 1, updatedAt: 1, metadata: {} } as PersistedActionItem;
}

const client = (identity: string, visit?: () => number | null) => lensClient(store, identity, { visit });

const subject = { kind: "task", taskId: "a1" } as const;
const batches = () => store.calls.filter(call => call.method === "batch");
const formerStore = () => backend.state.calls.filter(call => call.command.startsWith("comments."));

function finish(id: string, status: string) {
  backend.table.set(id, { ...backend.table.get(id)!, status: status as PersistedActionItem["status"], updatedAt: Date.now() });
  window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id } }));
}

beforeEach(() => {
  store = guardedStore();
  backend.reset();
  window.localStorage.clear();
  backend.install();
  backend.table.set("a1", ticket("a1", "T-1", "Plan release"));
  backend.table.set("b1", ticket("b1", "T-2", "Write notes"));
});

afterEach(() => {
  cleanup();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("the ticket panel", () => {
  let desktop: ReturnType<typeof client>;
  const phone = () => client("device:phone");

  function Bridge({ children }: { children: ReactNode }) {
    useGlobalAguiBridge();
    return <>{children}</>;
  }
  const panel = () => screen.getByRole("region", { name: /^(Task|Ticket) comments$/ });
  const shown = (text: string) => within(panel()).findByText(text, { selector: ".lens-comments-card-text, .lens-comments-card-text *" });
  const box = (name: string) => within(panel()).findByRole("textbox", { name }) as Promise<HTMLTextAreaElement>;
  /** The box writes into a discussion once that one is answered. */
  async function inThread() {
    if (!within(panel()).queryByRole("textbox", { name: "Comment on TH-1" }))
      fireEvent.click(await within(panel()).findByRole("button", { name: "Reply" }));
    return box("Comment on TH-1");
  }
  function write(target: HTMLTextAreaElement, text: string) {
    fireEvent.change(target, { target: { value: text } });
    fireEvent.keyDown(target, { key: "Enter", ctrlKey: true });
  }

  const show = () => render(<Bridge><ActionBoardDetailSurface
    {...({ contract: { actions: { close: vi.fn() } } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0])} /></Bridge>);

  async function open() {
    let runtime!: LensRuntimeContract;
    desktop = client("system:lens", () => lensRuntimeVisitFor(runtime));
    runtime = createTestRuntime({
      actionItems: domainActionItemsRuntime(), comments: desktop.comments,
      projects: { list: async () => ({ projects: [{ id: "p1", name: "Project One" }] }) } as unknown as LensRuntimeContract["projects"],
    });
    installLensRuntime(runtime);
    writeSelectedActionId("a1");
    show();
    await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
  }

  it("starts a discussion in Nexus only and shows what another client writes there", async () => {
    await open();
    write(await box("New comment"), "Check the totals");
    const card = (await shown("Check the totals")).closest("li");
    expect(card?.getAttribute("aria-label")).toMatch(/^Comment by you, .*\d/);
    expect(store.rows("comment_threads")).toMatchObject([{ subject_kind: "task", subject_key: "a1", project_id: "p1", state: "open" }]);
    expect(store.rows("comment_entries")).toMatchObject([{ body: "Check the totals", author_type: "user", source: "local_user" }]);

    const other = phone();
    const { threads } = await other.port.listThreads(subject);
    expect(threads[0].entries.map(entry => entry.body)).toEqual(["Check the totals"]);
    await act(async () => { await other.port.appendComment(threads[0].thread.id, "The totals are right"); });
    expect((await shown("The totals are right")).closest("li")?.getAttribute("aria-label")).toMatch(/^Comment by .+, .*\d/);
    expect(formerStore()).toEqual([]);
  });

  it("closes and reopens the same discussion for both clients", async () => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    await other.port.appendComment(thread.id, "Ready to close");
    await open();
    await shown("Ready to close");
    fireEvent.click(within(panel()).getByRole("button", { name: /^(Close|Resolve)/ }));
    await waitFor(async () => expect((await other.port.listThreads(subject)).threads[0].thread.state).toBe("closed"));
    await act(async () => { await other.port.reopenThread(thread.id); });
    await inThread();
    expect(store.rows("comment_threads")).toMatchObject([{ state: "open", closed_at: null }]);
  });

  it.each([
    ["the change log lost older rows", () => store.forget()],
    ["the daemon started again", () => store.restart()],
  ])("reads the page again after a gap: %s", async (_name, gap) => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    await other.port.appendComment(thread.id, "Before the gap");
    await open();
    await shown("Before the gap");
    await waitFor(() => expect(store.calls.some(call => call.method === "changes")).toBe(true));
    await act(async () => {
      await other.port.appendComment(thread.id, "During the gap");
      gap();
    });
    await shown("During the gap");
    await act(async () => { await other.port.appendComment(thread.id, "After the gap"); });
    await shown("After the gap");
  });

  it("keeps the draft and says why when the store refuses the comment", async () => {
    const other = phone();
    await other.port.appendComment((await other.port.openThread(subject)).id, "First");
    await open();
    await shown("First");
    const target = await inThread();
    store.next("batch", { before: () => { throw refusal("forbidden", "paired device lacks write scope"); } });
    write(target, "Do not lose this");
    await within(panel()).findByText(/Not saved/);
    expect(within(panel()).getByText(/Nexus did not allow this here/)).toBeTruthy();
    expect(target.value).toBe("Do not lose this");
    expect(store.rows("comment_entries")).toHaveLength(1);
    fireEvent.keyDown(target, { key: "Enter", ctrlKey: true });
    await shown("Do not lose this");
    expect((await inThread()).value).toBe("");
  });

  it("recovers a phone append by the original request even after a later entry and a new visit", async () => {
    const { comments, port } = phone();
    const first = await port.openThread(subject);
    const second = await port.openThread(subject);
    const input = { requestId: crypto.randomUUID(), body: "Keep exactly once", kind: "note" as const };
    store.next("batch", { after: () => { throw new Error("answer lost"); } });
    store.next("receipt", { before: () => { throw new Error("offline"); } });
    await expect(comments.append(first.id, input)).rejects.toThrow();
    await comments.append(first.id, { kind: "note", body: "Later" });
    const other = phone();
    await other.port.listThreads(subject);
    const next = other.comments;
    const saved = await next.append(first.id, input);
    expect(saved).toMatchObject({ body: input.body, thread_id: first.id, number: 1 });
    await expect(next.append(first.id, { ...input, body: "Changed" })).rejects.toThrow();
    await expect(next.append(first.id, { ...input, kind: "ask" })).rejects.toThrow();
    await expect(next.append(first.id, { ...input, author: { id: "other", label: "User" } })).rejects.toThrow();
    await expect(next.append(first.id, { ...input, parent_address: saved.address })).rejects.toThrow();
    await expect(next.append(second.id, input)).rejects.toThrow();
    await expect(next.append(first.id, { ...input, requestId: "wrong" })).rejects.toThrow();
    expect(store.rows("comment_entries")).toHaveLength(2);
  });

  it("collapses simultaneous retries of one phone append without collapsing two deliberate presses", async () => {
    const { comments, port } = phone();
    const thread = await port.openThread(subject);
    const input = { requestId: crypto.randomUUID(), body: "Hello", kind: "note" as const };
    const other = phone();
    await other.port.listThreads(subject);
    const replies = await Promise.all([comments.append(thread.id, input), other.comments.append(thread.id, input)]);
    expect(replies[1].id).toBe(replies[0].id);
    await comments.append(thread.id, { ...input, requestId: crypto.randomUUID() });
    expect(store.rows("comment_entries")).toHaveLength(2);
  });

  it("does not send a comment twice when the answer to it is lost", async () => {
    const other = phone();
    await other.port.appendComment((await other.port.openThread(subject)).id, "First");
    await open();
    await shown("First");
    const before = batches().length;
    store.next("batch", { after: () => { throw new Error("connection lost"); } });
    write(await inThread(), "Confirmed");
    // Its receipt is there, so it was saved.
    await waitFor(async () => expect((await inThread()).value).toBe(""));
    expect(within(panel()).queryByText(/Not saved/)).toBeNull();
    expect(batches()).toHaveLength(before + 1);

    store.next("batch", { after: () => { throw new Error("connection lost"); } });
    store.next("receipt", { before: () => { throw new Error("connection lost"); } });
    write(await inThread(), "Sent once");
    await within(panel()).findByText(/Not saved/);
    expect(batches()).toHaveLength(before + 2);
    // The watch shows the comment that did arrive.
    await shown("Sent once");
    expect((await inThread()).value).toBe("Sent once");
  });

  it("starts one discussion, and closes and reopens it, when the answers are lost", async () => {
    const lost = () => store.next("batch", { after: () => { throw new Error("connection lost"); } });
    await open();
    lost();
    write(await box("New comment"), "Only once");
    await shown("Only once");
    expect([store.rows("comment_threads").length, store.rows("comment_entries").length]).toEqual([1, 1]);
    for (const [name, state] of [[/^(Close|Resolve)/, "closed"], [/^Reopen/, "open"]] as const) {
      lost();
      // A resolved discussion is folded away: its line opens it.
      if (state === "open") {
        fireEvent.click(await within(panel()).findByRole("button", { name: "Resolved 1" }));
        fireEvent.click(within(panel()).getByRole("button", { name: /Only once/ }));
      }
      fireEvent.click(await within(panel()).findByRole("button", { name }));
      await waitFor(() => expect(store.rows("comment_threads")).toMatchObject([{ state }]));
    }
    await inThread();
    expect(within(panel()).queryByText(/Could not|Not saved/)).toBeNull();
  });

  it("keeps a comment that fails after the ticket was closed, with what it answers, and says so", async () => {
    const other = phone();
    await other.port.appendComment((await other.port.openThread(subject)).id, "Question");
    await open();
    await shown("Question");
    fireEvent.click(within(panel()).getByRole("button", { name: "Reply to your comment" }));
    let refuse!: () => void;
    const held = new Promise<void>((resolve) => { refuse = resolve; });
    store.next("batch", { before: async () => { await held; throw refusal("forbidden", "no"); } });
    write(await inThread(), "Do not lose me");
    cleanup();
    const toasts = renderHook(() => useToasts());
    await act(async () => { refuse(); });
    await waitFor(() => expect(toasts.result.current.at(-1)?.message).toMatch(/^Your comment on T-1 was not saved\. The text is still there\./));
    show();
    await screen.findByRole("region", { name: /^(Task|Ticket) comments$/ });
    expect((await inThread()).value).toBe("Do not lose me");
    expect(within(panel()).getByText("Answering your comment")).toBeTruthy();
    write(await inThread(), "Do not lose me");
    await shown("Do not lose me");
    expect((await inThread()).value).toBe("");
    expect(store.rows("comment_entries").at(-1)).toMatchObject({ body: "Do not lose me", address: "TH-1:001:001" });
  });

  it("stops writing when the ticket is finished and allows it again when it is reopened", async () => {
    await open();
    await box("New comment");
    act(() => finish("a1", "done"));
    await within(panel()).findByText(/T-1 is done: reopen it to start a discussion/);
    await expect(phone().port.openThread(subject)).rejects.toThrow("T-1 is done: reopen it to start a discussion");
    act(() => finish("a1", "todo"));
    await box("New comment");
    expect(store.rows("comment_threads")).toEqual([]);
  });

  it("TH-693 previews and sends a reply to the author plus the leading mention", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(subject);
    store.storeEntry(thread.id, { kind: "reply", body: "What next?", source: "relay", relay: { provider_id: "bus", message_id: "m-1" },
      author: { type: "agent", id: "a_reviewer", label: "reviewer" } });
    const targets = ["owner", "reviewer", "Designer"].map(label => ({
      label, linkId: label, state: "online" as const,
      recipient: { projectId: "p1", kind: link.kind, source: link.source, targetId: "a_" + label },
    }));
    const send = vi.fn<CommentDelivery["send"]>();
    const addressEntry = vi.spyOn(port, "addressEntry").mockRejectedValue(new Error("stopped at address"));
    render(<CommentThreads port={port} subject={subject} presentation="cards"
      delivery={{ targets, projectManagerLinkId: null, ownerLinkId: "owner", unavailableReason: null, send }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Reply to reviewer" }));
    const field = await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.change(field, { target: { value: "@Designer please" } });
    expect(screen.getByText("to @reviewer and @Designer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to reviewer and Designer" }));
    await waitFor(() => expect(addressEntry).toHaveBeenCalledOnce());
    expect(addressEntry.mock.calls[0][1].map(item => item.label)).toEqual(["reviewer", "Designer"]);
    expect(store.rows("comment_entries").at(-1)).toMatchObject({ body: "@Designer please", address: "TH-1:001:001" });
  });

  it("answers one message, below it and in words, and shows its address nowhere", async () => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    for (const body of ["Question one", "Question two"]) await other.port.appendComment(thread.id, body);
    store.storeEntry(thread.id, { kind: "reply", body: "From an agent", source: "relay", relay: { provider_id: "bus", message_id: "m-1" },
      author: { type: "agent", id: "a_peer", label: "Peer" } });
    await open();
    await shown("From an agent");
    const row = (text: string) => within(panel()).getByText(text, { selector: ".lens-comments-card-text *" }).closest("li")!;
    const reply = async (to: string, text: string) => {
      fireEvent.click(within(row(to)).getByRole("button", { name: /^Reply to / }));
      write(await inThread(), text);
      await shown(text);
    };
    fireEvent.click(within(row("From an agent")).getByRole("button", { name: "Reply to Peer" }));
    expect(within(panel()).getByText("Answering Peer")).toBeTruthy();
    fireEvent.click(within(panel()).getByRole("button", { name: "Do not answer one message" }));
    expect(within(panel()).queryByText("Answering Peer")).toBeNull();
    await reply("From an agent", "To the agent");
    // That was for one comment. The next stands by itself again.
    expect(within(panel()).queryByText(/^Answering/)).toBeNull();
    await reply("Question one", "To the first");
    write(await inThread(), "By itself");
    await shown("By itself");

    expect(store.rows("comment_entries").map(({ body, address }) => [body, address])).toEqual([
      ["Question one", "TH-1:001"], ["Question two", "TH-1:002"], ["From an agent", "TH-1:003"],
      ["To the agent", "TH-1:003:001"], ["To the first", "TH-1:001:001"], ["By itself", "TH-1:004"],
    ]);
    const texts = ["Question one", "To the first", "Question two", "From an agent", "To the agent", "By itself"];
    expect([...panel().querySelectorAll("li[data-entry-id]")].map(node => texts.find(text => node.textContent!.includes(text)))).toEqual(texts);
    expect(row("To the agent").textContent).toContain("answers Peer");
    expect(row("To the first").textContent).toContain("answers you");
    expect(row("By itself").textContent).not.toContain("answers");
    expect(panel().outerHTML).not.toMatch(/TH-1:0|TH-1#/);
    expect(row("To the agent").getAttribute("aria-label")).toMatch(/^Comment by you, .*\d/);
    expect(row("From an agent").getAttribute("aria-label")).toMatch(/^Comment by Peer, .*\d/);
  });

  it("keeps the text and what it answers when the store refuses it", async () => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    await other.port.appendComment(thread.id, "Question");
    await open();
    await shown("Question");
    fireEvent.click(within(panel()).getByRole("button", { name: "Reply to your comment" }));
    store.next("batch", { before: () => { throw refusal("forbidden", "no"); } });
    write(await inThread(), "Mine");
    await within(panel()).findByText(/Not saved/);
    expect(within(panel()).getByText("Answering your comment")).toBeTruthy();
    write(await inThread(), "Mine");
    await shown("Mine");
    expect(store.rows("comment_entries").at(-1)).toMatchObject({ address: "TH-1:001:001" });
  });

  it("pages back to the message that a marker names, and shows it", async () => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    const messages: { id: string }[] = [];
    for (let i = 1; i <= 60; i++) messages.push(await other.port.appendComment(thread.id, "Message " + i));
    const into = vi.fn();
    Element.prototype.scrollIntoView = into;
    await open();
    await shown("Message 60");
    expect(within(panel()).queryByText("Message 2")).toBeNull();
    act(() => focusMessage(thread.id, messages[1].id));
    await shown("Message 2");
    await waitFor(() => expect((document.activeElement as HTMLElement).dataset.entryId).toBe(messages[1].id));
    expect(into.mock.contexts[0]).toBe(document.activeElement);
    // One that is not there ends the search, and the panel stays as it is.
    act(() => focusMessage(thread.id, "gone"));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect((document.activeElement as HTMLElement).dataset.entryId).toBe(messages[1].id);
  });

  it("follows the discussion again after a plugin registered", async () => {
    const other = phone();
    const thread = await other.port.openThread(subject);
    await other.port.appendComment(thread.id, "Before");
    await open();
    await shown("Before");
    act(() => desktop.register(() => {}));
    await act(async () => { await other.port.appendComment(thread.id, "After"); });
    await shown("After");
  });
});

describe("the comments port", () => {
  it("saves both comments when two clients write at the same moment", async () => {
    const [one, two] = [client("system:lens"), client("device:phone")];
    const thread = await one.port.openThread(subject);
    await two.port.listThreads(subject);
    store.next("batch", { before: () => two.port.appendComment(thread.id, "From the phone") });
    await one.port.appendComment(thread.id, "From the desk");
    const page = await one.port.listEntries(thread.id);
    expect(page.entries.map(entry => [entry.number, entry.body])).toEqual([[1, "From the phone"], [2, "From the desk"]]);
  });

  it("gives two tickets their own discussion number when both start at once", async () => {
    const [one, two] = [client("system:lens"), client("device:phone")];
    await one.port.openThread(subject);
    let other: Promise<{ alias: string }> | undefined;
    store.next("batch", { before: () => (other = two.port.openThread({ kind: "task", taskId: "b1" })) });
    const thread = await one.port.openThread(subject);
    expect([(await other)?.alias, thread.alias]).toEqual(["TH-2", "TH-3"]);
  });

  it("does not report a saved comment as lost because the ticket got a new title", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(subject);
    store.next("batch", { after: () => {
      backend.table.set("a1", { ...backend.table.get("a1")!, title: "New title", updatedAt: 99 });
    } });
    expect((await port.appendComment(thread.id, "Saved")).body).toBe("Saved");
  });

  it("sends a comment once per recipient and keeps the answer with it", async () => {
    const { port } = client("system:lens");
    const thread = await port.openThread(subject);
    const entry = await port.appendComment(thread.id, "Please check");
    const send = vi.fn(async (_target: unknown, _message: { text: string; key: string }) =>
      ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" }));
    const target = { recipient: { projectId: "p1", kind: link.kind, source: link.source, targetId: link.target_id }, label: "Checker" };
    const outcomes = await sendComment({
      port, entryId: entry.id, delivery: { send } as unknown as CommentDelivery,
      addressing: { recipients: [{ target, role: "owner" }], unreachable: [] } as unknown as Parameters<typeof sendComment>[0]["addressing"],
    });
    expect(outcomes).toMatchObject([{ label: "Checker", ok: true }]);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1].key).toMatch(/^lens-comment:/);
    expect(send.mock.calls[0][1].text).toMatch(/, on T-1 .*\(TH-1\):\n"Please check"\nAnswer with: /);
    const [stored] = (await port.listEntries(thread.id)).entries;
    expect(stored.delivery).toMatchObject([{ state: "accepted_by_bus", messageId: "m-1", recipientLabel: "Checker" }]);
  });

  it("pages older comments and older discussions", async () => {
    const { port } = client("system:lens");
    const first = await port.openThread(subject);
    for (let i = 1; i <= 5; i++) await port.appendComment(first.id, "Comment " + i);
    await port.appendComment((await port.openThread(subject)).id, "Another");
    const page = await port.listThreads(subject, { threadLimit: 1 });
    expect(page.threads.map(item => item.thread.alias)).toEqual(["TH-2"]);
    const older = await port.listThreads(subject, { threadLimit: 1, entryLimit: 2, olderThan: page.olderThreads! });
    expect(older.threads[0].entries.map(entry => entry.body)).toEqual(["Comment 4", "Comment 5"]);
    const rest = await port.listEntries(first.id, { olderThan: older.threads[0].olderEntries! });
    expect(rest.entries.map(entry => entry.body)).toEqual(["Comment 1", "Comment 2", "Comment 3"]);
  });

  it("takes the next number by itself when another client took this one", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    await desk.port.openThread(subject);
    const answers: unknown[] = [];
    store.next("batch", { before: () => phone.port.openThread({ kind: "task", taskId: "b1" }), refused: error => answers.push(error) });
    const before = batches().length;
    expect((await desk.port.openThread(subject)).alias).toBe("TH-3");
    expect(answers).toMatchObject([{ data: { kind: "ref_counter_conflict" } }]);
    // The refused one, the other client's and the second attempt.
    expect(batches()).toHaveLength(before + 3);
  });

  it.each([
    ["a new discussion", (port: ReturnType<typeof client>["port"]) => port.openThread(subject)],
    ["a comment", async (port: ReturnType<typeof client>["port"], id: string) => port.appendComment(id, "No")],
  ])("never repeats %s that this client may not write, and does not call it a clash", async (_what, write) => {
    const { port } = client("system:lens");
    const thread = await port.openThread(subject);
    const before = batches().length;
    store.next("batch", { before: () => { throw refusal("forbidden", "paired device lacks write scope"); } });
    await expect(write(port, thread.id)).rejects.toMatchObject({ code: "unavailable", message: "Nexus did not allow this here." });
    expect(batches()).toHaveLength(before + 1);
  });

  it("finds a discussion by its reference, and one message in it, though this client never opened it", async () => {
    const [desk, phone] = [client("system:lens"), client("device:phone")];
    const thread = await desk.port.openThread(subject);
    const message = await desk.port.appendComment(thread.id, "Here");
    const address = String(store.rows("comment_entries")[0].address);
    const { lookup } = phone.comments;
    expect(await lookup!("TH-1")).toMatchObject({ thread: { id: thread.id, subject_ref: "T-1" }, entry: null });
    expect(await lookup!("T-1/" + address)).toMatchObject({ thread: { id: thread.id }, entry: { id: message.id } });
    // Its comments can be read now, by the ID that was found.
    expect((await phone.port.listEntries(thread.id)).entries.map(entry => entry.body)).toEqual(["Here"]);
    for (const wrong of ["TH-9", "TH-9:001", "TH-1:0ff", "T-2/TH-1"]) {
      await expect(lookup!(wrong)).rejects.toMatchObject({ kind: "not_found", message: "Discussion not found" });
    }
  });

  const boardReads = () => backend.state.calls.filter(call => call.command === "board.items_list");

  it("sums up many tickets with one read of the Board, a deleted ticket left out", async () => {
    const { port } = client("system:lens");
    for (const taskId of ["a1", "b1"]) await port.appendComment((await port.openThread({ kind: "task", taskId })).id, "On " + taskId);
    backend.table.delete("b1");
    const before = boardReads().length;
    const rows = await port.listTaskSummaries(["a1", "b1", "gone"]);
    expect(rows).toMatchObject([{ taskId: "a1", count: 1, latest: { preview: "On a1" } }]);
    expect(boardReads()).toHaveLength(before + 1);
  });

  it("fails when the Board cannot be read, and does not say that there are no discussions", async () => {
    const { port } = client("system:lens");
    await port.appendComment((await port.openThread(subject)).id, "Ping");
    backend.state.failList = new Error("The Lens backend is not available");
    await expect(port.listTaskSummaries(["a1"])).rejects.toThrow(/not available/);
  });

  it("tells the lists of one visit about every change through one watch, and stops with the last of them", async () => {
    let visit = 1;
    const [desk, phone] = [client("system:lens", () => visit), client("device:phone")];
    const lists = [vi.fn(), vi.fn()];
    const stops = lists.map(list => desk.port.subscribe(list));
    const watches = () => store.calls.filter(call => call.method === "changes" && call.params.subject === undefined);
    await waitFor(() => expect(watches()).toHaveLength(2));
    lists.forEach(list => list.mockClear());
    await phone.port.openThread(subject);
    for (const list of lists) await waitFor(() => expect(list).toHaveBeenCalledWith({ threadId: null, subjectKind: null, subjectKey: null, change: null }));
    // One question is open at a time, for both.
    await waitFor(() => expect(watches()).toHaveLength(3));
    stops.forEach(stop => stop());
    lists.forEach(list => list.mockClear());
    await phone.port.openThread(subject);
    visit = 2;
    const next = vi.fn();
    const stop = desk.port.subscribe(next);
    await waitFor(() => expect(next).toHaveBeenCalled());
    lists.forEach(list => expect(list).not.toHaveBeenCalled());
    stop();
  });

  it.each([["before there was a connection", null], ["on a connection that was replaced", 1]] as const)(
    "wakes every list and panel that was opened %s", async (_when, first) => {
      let visit: number | null = first;
      const [desk, phone] = [client("system:lens", () => visit), client("device:phone")];
      const decision = backend.seedDecision({ project_id: "p1", title: "Pick a pier" });
      const runtime = createTestRuntime({ comments: desk.comments });
      const rows = renderHook(() => ({
        tickets: useProjectCommentThreads("p1", [{ id: "a1" }]), decisions: useProjectDecisionDiscussions("p1"),
        panel: useCommentThreads(desk.port, subject),
      }), { wrapper: ({ children }: { children: ReactNode }) => <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider> });
      // What the marks of a PDF and of a review listen to.
      const marks = vi.fn();
      const stop = desk.port.subscribe(marks);
      await act(async () => {});
      visit = 2;
      marks.mockClear();
      act(() => desk.visited());
      expect(marks).toHaveBeenCalledWith({ threadId: null, subjectKind: null, subjectKey: null, change: null });
      await waitFor(() => expect(rows.result.current).toMatchObject({ tickets: { threads: [] }, decisions: { rows: [] }, panel: { state: { threads: [] } } }));
      // Not only read again once: what changes from now on arrives too.
      marks.mockClear();
      await act(async () => {
        await phone.port.appendComment((await phone.port.openThread(subject)).id, "On the ticket");
        await phone.port.appendComment((await phone.port.openThread({ kind: "decision", decisionId: decision.id })).id, "On the decision");
      });
      await waitFor(() => expect(rows.result.current).toMatchObject({
        tickets: { threads: [{ taskId: "a1", count: 1 }] }, decisions: { rows: [{ decisionId: decision.id, count: 1 }] },
        panel: { state: { threads: [{ entries: [{ body: "On the ticket" }] }] } },
      }));
      await waitFor(() => expect(marks).toHaveBeenCalled());
      stop();
      rows.unmount();
      const asked = store.calls.length;
      visit = 3;
      desk.visited();
      await phone.port.openThread(subject);
      expect(store.calls.slice(asked).filter(call => call.caller === "system:lens")).toEqual([]);
    });

  it("refuses what the shared store does not offer and never asks the former store", async () => {
    const { port } = client("system:lens");
    await expect(port.listThreads({ kind: "decision", decisionId: "d1" })).rejects.toMatchObject({ code: "not_found" });
    expect(store.calls).toEqual([]);
    // The discussions of a project's files come from the shared store, also when there are none.
    expect(await port.listProjectSurfaceThreads("p1")).toEqual([]);
    expect(store.calls.map(({ method }) => method)).toEqual(["read"]);
    expect(formerStore()).toEqual([]);
  });

  it("does not reach a discussion by its ID before one of its pages was read", async () => {
    const thread = await client("system:lens").port.openThread(subject);
    const { port } = client("device:phone");
    await expect(port.listEntries(thread.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses everything when the Board is not there, and when the runtime was replaced", async () => {
    let visit: number | null = 1;
    const lens = client("system:lens", () => visit);
    await lens.port.appendComment((await lens.port.openThread(subject)).id, "Before");
    lens.register(() => { lens.board.manifest = undefined; });
    await expect(lens.port.listThreads(subject)).rejects.toMatchObject({ code: "unavailable" });
    lens.register(() => { lens.board.manifest = { ...manifest }; });
    expect((await lens.port.listThreads(subject)).threads).toHaveLength(1);
    visit = null;
    await expect(lens.port.listThreads(subject)).rejects.toThrow();
  });

  it("asks for the one ticket, never for the whole board", async () => {
    const { port } = client("system:lens");
    await port.openThread(subject);
    await port.listThreads(subject);
    expect(backend.state.calls.map(call => call.command)).not.toContain("board.items_list");
    await expect(port.listThreads({ kind: "task", taskId: "gone" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("moved transfers a renamed page's shared comment threads and ownership to the new path", async () => {
    const desk = client("system:lens");
    const oldPath = "/home/lens/projects/p1/pages/old-plan.md";
    const newPath = "/home/lens/projects/p1/pages/new-plan.md";
    const assigned = {
      kind: "agent" as const,
      id: "Editor",
      label: "Editor",
      recipient: { projectId: "p1", kind: "nexus-agent", source: "http://gateway", targetId: "agent-1" },
    };
    desk.machine.write(oldPath, "# Old Plan\n\nBody.\n");
    const placement = { startLine: 3, endLine: 3, block: "paragraph" as const, anchor: "Body." };
    const { file: seen } = await desk.port.listThreads({ kind: "file", path: oldPath, placement });
    const thread = await desk.port.openThread({ kind: "file", path: oldPath, placement, seen });
    await desk.port.appendComment(thread.id, "Keep this thread after page rename.");
    await desk.port.setFileOwner!(oldPath, assigned);

    // Simulate Python renaming the page on disk, then sharedDiscussions.cjs invoking host.moved.
    desk.machine.rename(oldPath, newPath);
    expect(await desk.moved(oldPath, newPath)).toBe(true);

    const after = await desk.port.listThreads({ kind: "file", path: newPath, placement });
    expect(after.threads).toHaveLength(1);
    expect(after.threads[0]!.thread.id).toBe(thread.id);
    expect(await desk.port.getFileOwner!(newPath)).toMatchObject({ owner: assigned, source: "record" });
    const [ownedPage] = await desk.owned([{
      path: newPath, project_id: "p1", page_owner: "Author", page_owner_source: "page_author", contributors: ["Author"],
    }]);
    expect(ownedPage?.page_owner).toBe("Editor");
  });
});
