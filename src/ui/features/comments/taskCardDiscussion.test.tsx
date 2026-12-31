// @vitest-environment jsdom
// A task card's discussion (presentation "card", the task card mock-up,
// screen 05) and the recipient shown once. Through the REAL comments port
// and runtime bindings, with the fake backend behind `window.lensElectron`.
// Who a comment goes to and what is sent are the panel's rules (the
// owner plus whom the comment mentions): these tests check how they are drawn.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  listCommentRecipients,
  openCommentThread,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

/**
 * (no sticky membership): the Send names this comment's recipients and never says
 * anyone joins the thread (the retired "Add <name> to thread and send" label and its hover).
 */
function plainSend<T extends HTMLElement>(send: T, names: string): T {
  expect(send.getAttribute("title") ?? "").not.toMatch(new RegExp(`${names} will receive|later comments|joins`, "i"));
  return send;
}

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string, targetId = `a_${name}`, linkId = `link-${name}`, extra: { source?: string } = {}): CommentDeliveryTarget {
  return {
    linkId, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: extra.source ?? SOURCE, targetId },
  };
}
const COORDINATOR = agent("triage");
const WORKER = agent("bot");
const RAY = agent("ray");

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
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

async function savedThread(body = "Is this gate right?") {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body });
  return thread;
}

async function reply(threadAlias: string, body: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: `Comment on ${threadAlias}` }), { target: { value: body } });
}

async function members(threadId: string): Promise<string[]> {
  const { recipients } = await listCommentRecipients(threadId);
  return recipients.filter((row) => !row.removed_at).map((row) => row.recipient.target_id);
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.state.clock = Date.UTC(2026, 11, 3, 12, 0, 0);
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

it("keeps real authors, kinds and timestamps in the ticket discussion", async () => {
  const thread = await savedThread("PASS is only text here");
  render(<Bridge><CommentThreads subject={subject} presentation="card" onOwnPage label="Ticket comments" /></Bridge>);
  const entry = await screen.findByRole("listitem", { name: /^Comment / });
  expect(within(entry).getByText("Comment")).toBeTruthy();
  expect(within(entry).getByText("You")).toBeTruthy();
  expect(entry.querySelector("time")?.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(screen.queryByText("Review note")).toBeNull();
  expect(screen.getByRole("textbox", { name: `Comment on ${thread.ref}` })).toBeTruthy();
});

function card(host: CommentDelivery | null) {
  return render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
}

/** the agent chips drawn INSIDE the field (its mirror layer), in order: [name, owner?]. */
function inField(field: HTMLElement): Array<[string | null, string | null]> {
  const holder = field.closest(".lens-comments-mention-field");
  expect(holder, "the field sits in the mention field holder").not.toBeNull();
  return [...holder!.querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
    .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);
}

/** the comment composer has no recipient picker or suggestion chips; @mentions replace them. */
function expectNoPicker() {
  expect(screen.queryByRole("button", { name: /^(Change recipient|Thread recipients)/ })).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Add .* to thread \(/ })).toBeNull();
}

function replyRow(): HTMLElement {
  const rows = document.querySelectorAll<HTMLElement>(".lens-comments-reply-row");
  if (rows.length !== 1) throw new Error(`${rows.length} reply rows`);
  return rows[0]!;
}

describe("the recipient is shown once (Operator: \"coordinator\" twice)", () => {
  // A records agent opened the thread with no recipient and replied through
  // the script door; the project manager is that same agent. The reply's
  // author used to be offered as an "Add to thread" chip beside the
  // recipient control that already names it. (the PM is no default; here the
  // project manager is also the task's owner, so every comment goes to them.)
  it.each(["discussion", "card"] as const)("%s: the project manager who replied is named once, and the send sends once", async (presentation) => {
    const th = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    backend.comments.storeEntry(th.id, { kind: "reply", source: "local_script", body: "Assigned to Bot", author: { type: "agent", label: "triage", id: "a_triage" } });
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId });
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation={presentation} /></Bridge>);
    await reply("TH-1", "Who has this?");
    const send = plainSend(await screen.findByRole("button", { name: "Send to triage" }), "triage");
    expect(screen.queryByRole("button", { name: /^Add triage to thread \(suggested/ })).toBeNull();
    // who it goes to is named once, in the reply placeholder and on Send — no owner chip inside a reply.
    expectNoPicker();
    expect(inField(screen.getByRole("textbox", { name: "Comment on TH-1" }))).toEqual([]);
    expect(screen.getByRole("textbox", { name: "Comment on TH-1" }).getAttribute("placeholder")).toBe("Reply to triage");
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    // A send adds nobody to the thread.
    expect(await members(th.id)).toEqual([]);
  });

  it("an agent who replied, while the comment goes to someone else, is one @ away (suggestion chips retired with the picker)", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    backend.comments.storeEntry(th.id, { kind: "reply", source: "local_script", body: "Seen", author: { type: "agent", label: "bot", id: "a_bot" } });
    card(delivery({ ownerLinkId: COORDINATOR.linkId }));
    await reply("TH-1", "Draft");
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    expect(await screen.findByText("Seen")).toBeTruthy();
    expectNoPicker();
    // Rule 2: bot replied last, so the reply defaults to bot (not owner triage), with no owner chip.
    expect(inField(field)).toEqual([]);
    expect(field.placeholder).toBe("Reply to bot");
    fireEvent.change(field, { target: { value: "Draft @b" } });
    field.setSelectionRange(8, 8);
    fireEvent.change(field, { target: { value: "Draft @b" } });
    const option = within(await screen.findByRole("listbox", { name: "Mention an agent" })).getByRole("option");
    expect(option.textContent).toContain("bot");
    expect(option.textContent).not.toContain("joins this thread");
  });
});

describe("a task card's discussion", () => {
  it("opens the addressed ticket thread with its loaded history expanded", async () => {
    const thread = await savedThread("First entry");
    for (const body of ["Second entry", "Third entry"]) {
      await appendComment(thread.id, { kind: "note", body });
    }
    render(<Bridge><CommentThreads subject={subject} delivery={delivery()} presentation="card"
      initialThreadRef="TH-1" /></Bridge>);
    expect(await screen.findByText("First entry")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("shows the latest two comments in full, the earlier ones one click away", async () => {
    const th = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    for (let n = 1; n <= 9; n += 1) await appendComment(th.id, { kind: "note", body: `Comment ${n}` });
    card(delivery());
    await screen.findByText("Comment 9");
    const thread = screen.getByRole("article", { name: "Comment thread TH-1" });
    expect(within(thread).getAllByRole("listitem").map((entry) => entry.getAttribute("aria-label"))).toEqual(["Comment TH-1#8", "Comment TH-1#9"]);
    expect(within(thread).getByText("Discussion")).toBeTruthy();
    fireEvent.click(within(thread).getByRole("button", { name: "Show 7 earlier comments" }));
    await waitFor(() => expect(within(thread).getAllByRole("listitem")).toHaveLength(9));
  });

  it("names the user's own comments You, with the comment's id as the time's hover text", async () => {
    await savedThread("Is this gate right?");
    card(delivery());
    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    expect(within(entry).getByText("You")).toBeTruthy();
    expect(entry.querySelector("time")!.getAttribute("title")).toMatch(/· TH-1#1$/);
  });

  it("replies in one row: the field, who it goes to and Send", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    const host = delivery({ ownerLinkId: COORDINATOR.linkId });
    card(host);
    await reply("TH-1", "Next step?");
    const row = within(replyRow());
    const field = row.getByRole("textbox", { name: "Comment on TH-1" });
    expect(field.getAttribute("placeholder")).toBe("Reply to triage");
    // who it goes to is the owner manager's chip leading inside the field, in the row.
    expectNoPicker();
    expect(inField(field)).toEqual([["triage", "true"]]);
    expect(replyRow().contains(field.closest(".lens-comments-mention-field"))).toBe(true);
    const send = row.getByRole("button", { name: "Send to triage" });
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(await members(th.id)).toEqual(["a_triage"]);
  });

  // Slice 4 (Operator 12-09) superseded ruling 1's labelled add-and-send: the action is the thread's
  // Send (icon only, named for who it goes to);: nobody joins, so no join hover.
  it("the action is the plain Send, with no hover saying the agent joins the thread (Operator 12-10; fourth stage, was ruling 1)", async () => {
    await savedThread();
    card(delivery({ ownerLinkId: RAY.linkId }));
    await reply("TH-1", "First ask");
    const send = plainSend(within(replyRow()).getByRole("button", { name: "Send to ray" }), "ray");
    expect(send.textContent).toBe("");
    expect(send.getAttribute("data-adds")).toBeNull();
  });

  it("with no thread, starts one from the same row, addressed to the owner (the PM is no default, Operator 12-10)", async () => {
    const host = delivery({ projectManagerLinkId: WORKER.linkId, ownerLinkId: RAY.linkId });
    card(host);
    const field = await screen.findByRole("textbox", { name: "Start a comment thread" });
    expect(replyRow().contains(field)).toBe(true);
    expect(field.getAttribute("placeholder")).toBe("Comment or ask ray about this");
    expect(document.querySelector(".lens-comments-card-head")).toBeNull();
    fireEvent.change(field, { target: { value: "Please look" } });
    fireEvent.click(plainSend(within(replyRow()).getByRole("button", { name: "Send to ray" }), "ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(RAY.linkId);
  });

  it("with no delivery host, saves here only and says so", async () => {
    await savedThread();
    card(null);
    await reply("TH-1", "Kept here");
    const save = within(replyRow()).getByRole("button", { name: "Save comment" });
    expect(save.textContent).toBe("Save");
    const appends = wire("comments.entry_append").length;
    fireEvent.click(save);
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(appends + 1));
  });

  it("lists the task's other threads, each one click away", async () => {
    await savedThread("First topic");
    const second = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(second.id, { kind: "note", body: "Second topic" });
    card(delivery());
    const other = await screen.findByRole("button", { name: /^Show comment thread TH-/ });
    const shown = screen.getByRole("article", { name: /^Comment thread TH-/ }).getAttribute("aria-label");
    fireEvent.click(other);
    await waitFor(() => expect(screen.getByRole("article", { name: /^Comment thread TH-/ }).getAttribute("aria-label")).not.toBe(shown));
  });
});

describe("each agent is named once", () => {
  it.each(["discussion", "card"] as const)("%s: on a thread with no recipient, the owner is one chip in the field and each agent one option in the @ list", async (presentation) => {
    const th = await savedThread();
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId });
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation={presentation} /></Bridge>);
    await reply("TH-1", "Who has this?");
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // The picker, its ticks and its own Add are retired: nothing to tick or add from here.
    expectNoPicker();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Add (triage|bot|ray) to thread$/ })).toBeNull();
    expect(inField(field)).toEqual([["triage", "true"]]);
    fireEvent.change(field, { target: { value: "Who has this? @" } });
    field.setSelectionRange(15, 15);
    fireEvent.change(field, { target: { value: "Who has this? @" } });
    const options = within(await screen.findByRole("listbox", { name: "Mention an agent" })).getAllByRole("option");
    const names = options.map((option) => option.querySelector(".lens-comments-mention-name")?.textContent);
    expect(names.sort()).toEqual(["bot", "ray", "triage"]);
    // Writing a mention adds nobody and sends nothing by itself.
    await flush();
    expect(await members(th.id)).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
  });
});

describe("a comment's inline code", () => {
  it.each(["discussion", "card", "full"] as const)("%s: backticked text shows as code without its backticks, and references inside link", async (presentation) => {
    await savedThread("Done: `T-1 r4 Research Scout` (`f483b093`) and `vte 0.11.1` in `Cargo.lock`, see T-1.");
    render(<Bridge><CommentThreads subject={subject} delivery={delivery()} presentation={presentation} /></Bridge>);
    if (presentation === "discussion") fireEvent.click(await screen.findByText(/Done:/, { selector: "summary *" }));
    const entry = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    const text = entry.querySelector(".lens-comments-card-text, .lens-comments-body")!;
    await waitFor(() => expect(text.querySelectorAll("code").length).toBeGreaterThan(0), { timeout: 3000 });
    expect([...text.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["T-1 r4 Research Scout", "f483b093", "vte 0.11.1", "Cargo.lock"]);
    expect(text.textContent).toBe("Done: T-1 r4 Research Scout (f483b093) and vte 0.11.1 in Cargo.lock, see T-1.");
    expect([...text.querySelectorAll("button.lens-ref-link")].map((link) => link.textContent)).toEqual(["T-1", "T-1"]);
    expect(text.querySelector("code button.lens-ref-link")?.textContent).toBe("T-1");
  });
});
