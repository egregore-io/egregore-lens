// @vitest-environment jsdom
// @mentions in a ticket's comment thread (v27; A-137 to A-140, C-123, C-124;
// ruling 4 of 2026-12-02). Through the REAL comments port and runtime
// bindings, with the fake backend behind `window.lensElectron`. Typing @
// opens the list; a picked name becomes a chip and joins Send to; Save only
// notifies no one and says so; a linked agent not on the thread joins it on
// Send (T-968, TH-364).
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
  MENTION_SAVE_ONLY,
  insertMention,
  isMentioned,
  mentionQueryAt,
  mentionedIn,
  withoutMention,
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
  return { targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null, ...fields, send } as never;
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

/** Tick an agent by hand in the open Send to checklist, once who the thread goes to is read. */
async function tick(name: string) {
  const box = await screen.findByRole<HTMLInputElement>("checkbox", { name });
  await waitFor(() => expect(box.disabled).toBe(false));
  fireEvent.click(box);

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
  it("finds the @query at the caret, inserts and removes a mention", () => {
    expect(mentionQueryAt("Ask @tri", 8)).toEqual({ start: 4, query: "tri" });
    expect(mentionQueryAt("mail@host", 9)).toBeNull();
    expect(mentionQueryAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(insertMention("Ask @tri now", 4, 8, "triage")).toEqual({ text: "Ask @triage now", caret: 12 });
    const candidates = [COORDINATOR, WORKER].map((t) => ({ key: t.linkId, label: t.label, seed: t.recipient.targetId, pm: false, projectId: "p1" }));
    expect(mentionedIn("cc @bravo and @triageX", candidates).map((c) => c.label)).toEqual(["bravo"]);
    expect(withoutMention("cc @bravo please", "bravo")).toBe("cc please");
    expect(mentionedIn("cc @bravo@agent-box", candidates)).toEqual([]);
    expect(withoutMention("cc @bravo@agent-box please", "bravo")).toBe("cc @bravo@agent-box please");
  });

  it("distinguishes a sentence-ending local mention from the prefix of a qualified dotted name", () => {
    const candidates = [WORKER, agent("bravo.ops")].map((t) => ({
      key: t.linkId, label: t.label, seed: t.recipient.targetId, pm: false, projectId: "p1",
    }));
    expect(isMentioned("ping @bravo.", "bravo")).toBe(true);
    expect(mentionedIn("ping @bravo.", candidates).map((candidate) => candidate.label)).toEqual(["bravo"]);
    expect(withoutMention("ping @bravo.", "bravo")).toBe("ping .");
    const qualified = "ping @bravo.ops@agent-box";
    expect(isMentioned(qualified, "bravo")).toBe(false);
    expect(mentionedIn(qualified, candidates)).toEqual([]);
    expect(withoutMention(qualified, "bravo")).toBe(qualified);
    expect(withoutMention(`${qualified} and @bravo.`, "bravo")).toBe(`${qualified} and .`);
  });
});

describe("@ in a ticket comment (acceptance: typing @ opens the list; a pick becomes a chip and joins Send to)", () => {
  it("typing @ opens the list, the project manager first and marked; typing filters; Enter picks", async () => {
    const th = await savedThread(COORDINATOR, WORKER);
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // Two recipients on the thread: who this goes to needs a choice.
    type(field, "Can you check @");
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(optionNames()[0]).toContain("ray");
    expect(within(screen.getByRole("listbox")).getByRole("img", { name: "Project manager" })).toBeTruthy();
    // Someone not on the thread is listed as joining it (T-968, TH-364).
    expect(optionNames().find((name) => name.startsWith("ray"))).toContain("joins this thread");
    type(field, "Can you check @bo");
    expect(optionNames()).toEqual(["bravo"]);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("Can you check @bravo ");
    expect(screen.queryByRole("listbox")).toBeNull();
    const chips = screen.getByRole("group", { name: "Mentions" });
    expect(within(chips).getByText("@bravo")).toBeTruthy();
    expect(within(chips).getByText("will be notified")).toBeTruthy();
    // Joined Send to: the send goes to bravo, through his thread row.
    const send = screen.getByRole("button", { name: "Send to bravo" });
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(WORKER.linkId);
    expect(th.id).toBeTruthy();
  });

  it("on a new thread a pick joins the default recipient on Send", async () => {
    card(delivery({ projectManagerLinkId: RAY.linkId }));
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    type(field, "@tr");
    fireEvent.keyDown(field, { key: "Tab" });
    expect(field.value).toBe("@triage ");
    expect(screen.getByRole("button", { name: "Add ray and triage to thread and send" })).toBeTruthy();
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

  it("removing a chip takes the name out of the text and out of Send to", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove mention of bravo" }));
    expect(field.value).toBe("ping ");
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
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
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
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
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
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

    const body = "ping @bravo.ops@agent-box";
    type(field, body);
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
    await nextFrame();
    fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
    await tick("triage");
    fireEvent.click(screen.getByRole("button", { name: "Send to triage" }));

    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await flush();
    expect(host.send.mock.calls.map(([target]) => target.linkId)).toEqual([COORDINATOR.linkId]);
    const stored = (await listCommentEntries(thread.id)).entries.find((entry) => entry.body === body);
    expect(stored?.body).toBe(body);
    expect(stored?.recipients.map((snapshot) => snapshot.recipient)).toEqual([identity(COORDINATOR)]);
  });

  it("a recipient ticked by hand stays in Send to when its mention is changed to a qualified peer", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    // Bravo by hand first; the mention then adds nobody new.
    fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
    await tick("bravo");
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    type(field, "ping @bravo.ops@agent-box");
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
  });

  it("editing a mention out drops only the mention's recipient, not one ticked by hand after it", async () => {
    await savedThread(COORDINATOR, WORKER);
    card(delivery());
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ping @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Send to bravo" })).toBeTruthy();
    // The pick puts the caret back in the field on the next frame; open Send to after it, as a person would.
    await nextFrame();
    fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
    await tick("triage");
    expect(screen.getByRole("button", { name: /^Send to (bob and trisha|trisha and bob)$/ })).toBeTruthy();
    // Backspace the mention away.
    type(field, "ping @b");
    expect(screen.getByRole("button", { name: "Send to triage" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send to .*bob/ })).toBeNull();
  });

  it("Save only keeps the mention, notifies no one, and says so", async () => {
    await savedThread(COORDINATOR, WORKER);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "noting @bo");
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Save only" }));
    const chips = screen.getByRole("group", { name: "Mentions" });
    expect(within(chips).getByText(MENTION_SAVE_ONLY)).toBeTruthy();
    expect(within(chips).getByText("@bravo").closest("[data-notified]")!.getAttribute("data-notified")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Save comment" }));
    expect(await screen.findByText(/noting @bob/)).toBeTruthy();
    await flush();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("someone not on the thread joins it when the comment is sent, and the button says so (regression, replaces ruling 4's not-added case)", async () => {
    await savedThread(COORDINATOR);
    const host = delivery();
    card(host);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "fyi @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    const chips = screen.getByRole("group", { name: "Mentions" });
    expect(within(chips).getByText("will be notified")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Add ray to thread and send to (trisha and ray|ray and trisha)/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
  });
});
