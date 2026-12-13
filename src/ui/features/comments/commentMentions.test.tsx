// @vitest-environment jsdom
// @mentions in a ticket's comment thread (v27; A-137 to A-140, C-123, C-124;
// ruling 4 of 2026-12-02). Through the REAL comments port and runtime
// bindings, with the fake backend behind `window.lensElectron`. Typing @
// opens the list; a picked name becomes a chip INSIDE the field and joins who
// the comment goes to (T-981: no recipient picker, no chip row above the field);
// a save notifies no one; a mention sends THAT comment to the agent plus the owner
// and never makes anyone a standing recipient (Owner's rule of 2026-12-10).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  listCommentEntries,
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
import {
  insertMention,
  isMentioned,
  mentionQueryAt,
  mentionedIn,
  withOwnerLead,
} from "./CommentMentions";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
  };
}
const COORDINATOR = agent("triage");
const WORKER = agent("bravo");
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

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

async function savedThread(...members: CommentDeliveryTarget[]) {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
  for (const member of members) await addCommentRecipient(thread.id, identity(member));
  return thread;
}

function card(host: CommentDelivery | null) {
  return render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
}

/** Type into the field, the caret at the end (as typing leaves it). */
function type(field: HTMLTextAreaElement, value: string) {
  fireEvent.change(field, { target: { value } });
  field.setSelectionRange(value.length, value.length);
}

async function nextFrame() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

/** T-981: the agent chips drawn INSIDE the field (its mirror layer), in order: [name, owner?]. */
function inField(field: HTMLElement): Array<[string | null, string | null]> {
  const holder = field.closest(".lens-comments-mention-field");
  expect(holder, "the field sits in the mention field holder").not.toBeNull();
  return [...holder!.querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
    .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);
}

/** T-981: the comment composer has no recipient picker; @mentions replace it. */
function expectNoPicker() {
  expect(screen.queryByRole("button", { name: /^(Change recipient|Thread recipients)/ })).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
}

function optionNames(): string[] {
  return within(screen.getByRole("listbox", { name: "Mention an agent" }))
    .getAllByRole("option")
    .map((option) => option.textContent ?? "");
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

describe("mention text helpers", () => {
  it("finds the @query at the caret, inserts a mention, and leads with the owner only when not mentioned", () => {
    expect(mentionQueryAt("Ask @tri", 8)).toEqual({ start: 4, query: "tri" });
    expect(mentionQueryAt("(@tri)", 5)).toEqual({ start: 1, query: "tri" });
    expect(mentionQueryAt('"@ray', 5)).toEqual({ start: 1, query: "ray" });
    expect(mentionQueryAt("mail@host", 9)).toBeNull();
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(insertMention("Ask @tri now", 4, 8, "triage")).toEqual({ text: "Ask @triage now", caret: 12 });
    const candidates = [COORDINATOR, WORKER].map((t) => ({ key: t.linkId, label: t.label, seed: t.recipient.targetId, pm: false, projectId: "p1" }));
    expect(mentionedIn("cc @bravo and @triageX", candidates).map((c) => c.label)).toEqual(["bravo"]);
    expect(withOwnerLead("cc @bravo please", { label: "bravo" })).toBe("cc @bravo please");
    expect(withOwnerLead("cc please", { label: "bravo" })).toBe("@bravo cc please");
    expect(mentionedIn("cc @bravo@agent-box", candidates)).toEqual([]);
    expect(withOwnerLead("cc @bravo@agent-box please", { label: "bravo" })).toBe("@bravo cc @bravo@agent-box please");
  });

  it("distinguishes a sentence-ending local mention from the prefix of a qualified dotted name", () => {
    const candidates = [WORKER, agent("bravo.ops")].map((t) => ({
      key: t.linkId, label: t.label, seed: t.recipient.targetId, pm: false, projectId: "p1",
    }));
    expect(isMentioned("ping @bravo.", "bravo")).toBe(true);
    expect(mentionedIn("ping @bravo.", candidates).map((candidate) => candidate.label)).toEqual(["bravo"]);
    expect(withOwnerLead("ping @bravo.", { label: "bravo" })).toBe("ping @bravo.");
    const qualified = "ping @bravo.ops@agent-box";
    expect(isMentioned(qualified, "bravo")).toBe(false);
    expect(mentionedIn(qualified, candidates)).toEqual([]);
    expect(withOwnerLead(qualified, { label: "bravo" })).toBe(`@bravo ${qualified}`);
    expect(withOwnerLead(`${qualified} and @bravo.`, { label: "bravo" })).toBe(`${qualified} and @bravo.`);
  });
});

describe("@ in a ticket comment (acceptance: typing @ opens the list; a pick becomes a chip and joins Send to)", () => {
  it("typing @ opens the list, the project manager first and marked; typing filters; Enter picks", async () => {
    const th = await savedThread(COORDINATOR, WORKER);
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // Two agents on the thread, no owner: neither is a default; the @ list chooses.
    type(field, "Can you check @");
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(optionNames()[0]).toContain("ray");
    expect(within(screen.getByRole("listbox")).getByRole("img", { name: "Project manager" })).toBeTruthy();
    // Nobody is listed as joining the thread (Owner 12-10: a mention never adds a standing recipient).
    expect(optionNames().find((name) => name.startsWith("ray"))).not.toContain("joins this thread");
    type(field, "Can you check @bo");
    expect(optionNames()).toEqual(["bravo"]);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("Can you check @bravo ");
    expect(screen.queryByRole("listbox")).toBeNull();
    // T-981: the pick is bravo's chip inside the field (no chip row above it); it notifies, so
    // no "not notified" line is shown under the field.
    expect(inField(field)).toEqual([["bravo", null]]);
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    expect(document.querySelector(".lens-comments-mention-hint")).toBeNull();
    // Joined Send to: the send goes to bravo, through his thread row.
    const send = screen.getByRole("button", { name: "Send to bravo" });
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(WORKER.linkId);
    expect(th.id).toBeTruthy();
  });

  // T-981 slice 3 bug, as Owner's rule of 12-10 settles it: the project manager is no default
  // (only the owner is); the field's chips are who it goes to. Mention both to send to both.
  it("on a new thread a pick is who it goes to (the PM is no default); mentioning both sends to both", async () => {
    card(delivery({ projectManagerLinkId: RAY.linkId }));
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    type(field, "@tr");
    fireEvent.keyDown(field, { key: "Tab" });
    expect(field.value).toBe("@triage ");
    // Slice 4: the ordinary Send, with no join hover (nobody joins).
    expect(screen.getByRole("button", { name: "Send to triage" }).getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    type(field, "@triage @ra");
    fireEvent.keyDown(field, { key: "Tab" });
    expect(screen.getByRole("button", { name: /^Send to (trisha and ray|ray and trisha)$/ }).getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
  });

  it("the @ button opens the list; Escape closes only the list", async () => {
    await savedThread(COORDINATOR);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    fireEvent.click(screen.getByRole("button", { name: "Mention an agent" }));
    expect(field.value).toBe("@");
    expect(screen.getByRole("listbox", { name: "Mention an agent" })).toBeTruthy();
    const escape = fireEvent.keyDown(field, { key: "Escape" });
    expect(escape).toBe(false);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field.value).toBe("@");
  });

  it("deleting the @name takes its chip out of the field and its agent out of who it goes to (the chip is in the field, no ×)", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    expect(inField(field)).toEqual([["bravo", null]]);
    expect(screen.queryByRole("button", { name: "Remove mention of bravo" })).toBeNull();
    type(field, "ping ");
    expect(field.value).toBe("ping ");
    expect(inField(field)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
  });
});

describe("a mention never notifies on its own (ruling 4)", () => {
  it("removing mention text with the keyboard removes its mention-only recipient", async () => {
    await savedThread(COORDINATOR, WORKER);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    type(field, "No ping needed");
    expect(inField(field)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
  });
  it("qualifying a picked local mention drops the mention-only local recipient", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    type(field, "ping @bravo@agent-box");
    expect(inField(field)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
  });

  it("sends a qualified dotted mention only to the independently selected recipient and preserves its text", async () => {
    const thread = await savedThread(COORDINATOR, WORKER);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("ping @bravo ");
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();

    type(field, "ping @bravo.ops@agent-box");
    // The qualified peer handle is not bravo: no chip for it, and bravo's pick is gone.
    expect(inField(field)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
    await nextFrame();
    // T-981: who else it goes to is chosen by mentioning them (there is no picker).
    expectNoPicker();
    type(field, "ping @bravo.ops@agent-box @tr");
    fireEvent.keyDown(field, { key: "Enter" });
    const body = "ping @bravo.ops@agent-box @triage ";
    expect(field.value).toBe(body);
    expect(inField(field)).toEqual([["triage", null]]);
    fireEvent.click(screen.getByRole("button", { name: "Send to triage" }));

    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await flush();
    expect(host.send.mock.calls.map(([target]) => target.linkId)).toEqual([COORDINATOR.linkId]);
    const stored = (await listCommentEntries(thread.id)).entries.find((entry) => entry.body.startsWith("ping @bravo.ops"));
    expect(stored?.body).toBe(body);
    expect(stored?.recipients.map((snapshot) => snapshot.recipient)).toEqual([identity(COORDINATOR)]);
  });

  it("a local mention still in the text keeps its agent when another mention is changed to a qualified peer (no hand ticks)", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // Ticking by hand is retired with the picker.
    expectNoPicker();
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    type(field, "ping @bravo and @bravo.ops@agent-box");
    expect(inField(field)).toEqual([["bravo", null]]);
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
  });

  it("editing a mention out drops only that mention's recipient, not one another mention added after it", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    // The pick puts the caret back in the field on the next frame; mention triage after it.
    await nextFrame();
    type(field, "ping @bravo @tr");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: /^Send to (bob and trisha|trisha and bob)$/ })).toBeTruthy();
    // Backspace bravo's mention away: triage's stays.
    type(field, "ping @triage ");
    expect(screen.getByRole("button", { name: "Send to triage" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send to .*bob/ })).toBeNull();
  });

  it("Save only, with no owner and no agent mentioned, keeps the text (a peer handle included) and notifies no one (no picker Save only)", async () => {
    await savedThread(COORDINATOR, WORKER);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // The picker's Save only option is retired; with no owner and no mention the comment only saves
    // (Owner 12-10: the thread's agents are no default, so there is no "choose" note either).
    expectNoPicker();
    type(field, "noting @bravo.ops@agent-box");
    expect(inField(field)).toEqual([]);
    expect(screen.queryByText(/Several agents are on this thread/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(await screen.findByText(/noting @bob\.ops@agent-box/)).toBeTruthy();
    await flush();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("someone not on the thread gets the comment that mentions them, with no join hover; the thread's agent is no default (fourth stage; Operator 12-10)", async () => {
    await savedThread(COORDINATOR);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "fyi @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    // T-981: ray's chip is in the field; it notifies, so no "not notified" line under it.
    expect(inField(field)).toEqual([["ray", null]]);
    expect(document.querySelector(".lens-comments-mention-hint")).toBeNull();
    // Slice 4: the ordinary Send, to ray only (triage's row is no default, there is no owner).
    const send = screen.getByRole("button", { name: "Send to ray" });
    expect(send.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await flush();
    expect(host.send.mock.calls.map(([target]) => target.linkId)).toEqual([RAY.linkId]);
  });
});
