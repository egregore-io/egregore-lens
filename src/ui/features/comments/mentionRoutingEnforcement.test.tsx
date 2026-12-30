// @vitest-environment jsdom
// Sender's SOURCE HOLD on 202efd784 (records/s3s4-202efd784-review-sender.md),
// H1-H3, reproduced through the supported comment panel (CommentThreads with the REAL
// comments port and runtime bindings, the fake backend behind `window.lensElectron`), with
// the text typed one key at a time as a person types it: each key is a keydown, the field's
// value changing by that one character at the caret, and a keyup. Picking from the @ list
// is Enter, as a person picks. (No user-event library is installed; `typeKeys` is the same
// event sequence, through the real field.)
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  listCommentRecipients,
  openCommentThread,
  removeCommentRecipient,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, fileOwnerRecipient } from "@/ports/comments/CommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentThreads } from "./CommentThreads";
import { notSentComment, withReplyParents } from "./sendFileComments";

const backend = createFakeActionItemsBackend();
const SOURCE = "http://127.0.0.1:4100";
const PROJECTLESS = { kind: "task" as const, taskId: "t-noproj", alias: "T-54", title: "Projectless task" };
const PROJECT = { kind: "task" as const, taskId: "t-proj", alias: "T-1", title: "Project task" };

function linked(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
  };
}

function direct(name: string): CommentDeliveryTarget {
  const target = { providerId: "lens.nexus", gatewayUrl: SOURCE, agentId: `a_${name}`, node: null };
  const recipient = directAgentRecipient(target);
  return {
    linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
    label: name, state: "online", direct: target, unlinked: true, recipient,
  };
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

function sender() {
  return vi.fn<CommentDelivery["send"]>(async (target) => ({
    status: "accepted", providerId: "lens.nexus", messageId: `m_${target.label}`,
  }));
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

/** Type `text` at the caret one key at a time, as a person types. */
async function typeKeys(field: HTMLTextAreaElement, text: string) {
  for (const key of text) {
    const at = field.selectionStart ?? field.value.length;
    const next = field.value.slice(0, at) + key + field.value.slice(field.selectionEnd ?? at);
    fireEvent.keyDown(field, { key });
    fireEvent.change(field, { target: { value: next } });
    field.setSelectionRange(at + 1, at + 1);
    fireEvent.keyUp(field, { key });
    await flush();
  }
}

/** Backspace `count` times at the caret. */
async function backspace(field: HTMLTextAreaElement, count: number) {
  for (let i = 0; i < count; i += 1) {
    const at = field.selectionStart ?? field.value.length;
    fireEvent.keyDown(field, { key: "Backspace" });
    fireEvent.change(field, { target: { value: field.value.slice(0, at - 1) + field.value.slice(at) } });
    field.setSelectionRange(at - 1, at - 1);
    fireEvent.keyUp(field, { key: "Backspace" });
    await flush();
  }
}

async function pressEnter(field: HTMLTextAreaElement) {
  fireEvent.keyDown(field, { key: "Enter" });
  await flush();
}

function chips(field: HTMLElement): string[] {
  return [...field.closest(".lens-comments-mention-field")!
    .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
    .map((chip) => `${chip.getAttribute("data-mention")}${chip.getAttribute("data-owner") ? " (owner)" : ""}`);
}

async function rows(threadId: string) {
  return (await listCommentRecipients(threadId)).recipients.filter((row) => row.removed_at === null);
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  backend.table.set("t-proj", {
    id: "t-proj", title: "Project task", status: "in_progress", egregoreProjectId: "p1", ref: "T-1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
  backend.table.set("t-noproj", {
    id: "t-noproj", title: "Projectless task", status: "in_progress", egregoreProjectId: "", ref: "T-54", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  vi.restoreAllMocks();
});

describe("H1 (Operator 12-10): a comment goes to whom it @mentions plus the owner; other defaults only if mentioned", () => {
  // Owner semantics in code: a task's owner is its assignee (the Action Board's "Owner"
  // field, `TaskOwnerControl`); a projectless task resolves it from the live roster
  // (`matchProjectlessAssignee`). The asker is not the owner.
  it.each([
    ["the asker (not the owner)", "asker", "typed", ["bot"]],
    ["the asker (not the owner)", "asker", "picked", ["bot"]],
    ["the assignee (the owner)", "owner", "typed", ["anna", "bot"]],
    ["the assignee (the owner)", "owner", "picked", ["anna", "bot"]],
  ] as const)("projectless, A is %s (%s); @B %s: recipients are %j", async (_who, role, how, expected) => {
    const ANNA = direct("anna");
    const WORKER = direct("bot");
    const send = sender();
    const delivery = {
      targets: [], rosterTargets: [ANNA, WORKER], projectManagerLinkId: null, ownerLinkId: role === "owner" ? ANNA.linkId : null,
      // The asker as hosts passed it before (the retired asker default): no default now.
      ...(role === "asker" ? { askerLinkId: ANNA.linkId } : {}),
      unavailableReason: null, send,
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECTLESS} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "please check ");
    expect(chips(input)).toEqual(role === "owner" ? ["anna (owner)"] : []);
    if (how === "typed") await typeKeys(input, "@bot ");
    else {
      await typeKeys(input, "@bo");
      await pressEnter(input);
    }
    // The owner leads, then this comment's mentions.
    expect(chips(input)).toEqual(role === "owner" ? ["anna (owner)", "bot"] : ["bot"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(expected);
  });
});

describe("H2: one tokenizer: wherever a chip is shown, the send goes to that agent (plus the owner)", () => {
  const COORDINATOR = linked("triage");
  const RAY = linked("ray");

  it.each([
    ["(@ray)", "please ask (@ray) about it"],
    ["@RAY", "please ask @RAY about it"],
  ])("%s shows ray's chip and routes to ray, not the default", async (_token, text) => {
    const send = sender();
    const delivery: CommentDelivery = {
      targets: [COORDINATOR, RAY], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send,
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECT} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, text);
    expect(chips(input)).toEqual(["triage (owner)", "ray"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["triage", "ray"]);
  });

  it("no chip shown (an email, a qualified name): nothing changes, the default gets it", async () => {
    const send = sender();
    const delivery: CommentDelivery = {
      targets: [COORDINATOR, RAY], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send,
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECT} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "mail ray@example.com or @ray.ops@box");
    expect(chips(input)).toEqual(["triage (owner)"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["triage"]);
  });
});

describe("H3 (Operator 12-10, no sticky membership): after a remove and re-add, routing is this comment's mentions plus the owner", () => {
  it("A on the thread, @B typed; A removed and re-added elsewhere; delete @B, mention A: Send is enabled and goes only to A (resolved at Send; no row is used or added)", async () => {
    const ANNA = linked("anna");
    const WORKER = linked("bot");
    const send = sender();
    const delivery: CommentDelivery = {
      targets: [ANNA, WORKER], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send,
    } as CommentDelivery;
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    const first = await addCommentRecipient(thread.id, identity(ANNA));
    render(<Bridge><CommentThreads subject={PROJECT} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    // No owner here: only this comment's mentions get it (A's row is no default).
    await typeKeys(input, "fyi @bo");
    await pressEnter(input);
    expect(chips(input)).toEqual(["bot"]);
    // Another pane removes A and adds A back: a new recipient row.
    await act(async () => {
      await removeCommentRecipient(thread.id, first.id);
      await addCommentRecipient(thread.id, identity(ANNA));
    });
    await flush();
    const fresh = (await rows(thread.id)).find((row) => row.recipient.target_id === "a_anna")!;
    expect(fresh.id).not.toBe(first.id);
    // Delete the @B mention (Backspace), then mention A explicitly.
    await backspace(input, "bot ".length + 1);
    expect(input.value).toBe("fyi ");
    await typeKeys(input, "@an");
    await pressEnter(input);
    expect(chips(input)).toEqual(["anna"]);
    // The composer's Send ("Send" / "Send to <names>"), not a saved row's "Send TH-1#1 to …".
    const sendButton = screen.getByRole("button", { name: /^Send( to [^#]*)?$/ }) as HTMLButtonElement;
    // Renewed: the explicit mention gives a fresh choice, so Send is available.
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => expect(send).toHaveBeenCalled());
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["anna"]);
    // The send registered nothing: A has one live row, the one the other pane added.
    expect((await rows(thread.id)).filter((row) => row.recipient.target_id === "a_anna").map((row) => row.id)).toEqual([fresh.id]);
  });
});

describe("Operator's rule (12-10) on threads: the owner leads; no sticky membership; each comment is routed by itself", () => {
  const COORDINATOR = linked("triage");
  const RAY = linked("ray");
  const BUILDER = linked("navigator");

  function deliveryOf(send: CommentDelivery["send"], extra: Partial<CommentDelivery> = {}): CommentDelivery {
    return {
      targets: [COORDINATOR, RAY, BUILDER], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send, ...extra,
    } as CommentDelivery;
  }

  it("the owner chip is the FIRST thing in the field while writing, then the mentions; the Send names only this comment's recipients, with no join hover", async () => {
    const send = sender();
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "I need this to change @ray ");
    const ink = input.closest(".lens-comments-mention-field")!.querySelector(".lens-comments-mention-ink")!;
    const first = ink.querySelector(".lens-comments-mention-chip")!;
    expect(first.getAttribute("data-owner")).toBe("true");
    expect(first.getAttribute("data-mention")).toBe("triage");
    // Nothing is drawn before the owner's chip: it leads the text.
    expect((ink.textContent ?? "").startsWith(first.textContent ?? "\u0000")).toBe(true);
    expect(chips(input)).toEqual(["triage (owner)", "ray"]);
    const button = screen.getByRole("button", { name: /^Send/ });
    expect(button.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    expect(document.body.textContent ?? "").not.toMatch(/joins this thread|will receive later comments/i);
  });

  it("keeps addressing the previous human comment's recipients when no agent has written yet", async () => {
    const send = sender();
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    await typeKeys(input, "please look @ray");
    fireEvent.click(screen.getByRole("button", { name: /^Send( to [^#]*)?$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["triage", "ray"]);
    send.mockClear();
    await typeKeys(input, "and one more thing");
    expect(input.placeholder).toBe("Reply to triage and ray");
    fireEvent.click(screen.getByRole("button", { name: /^Send( to [^#]*)?$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["triage", "ray"]);
  });

  it("ticket owned by A, thread answered by B: reply without mention goes only to B and the box says so", async () => {
    const send = sender();
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Question for the thread" });
    const rayReply = backend.comments.relayEntry(thread.id, {
      body: "I checked this.",
      author: { type: "agent", id: "a_ray", label: "ray" },
    });
    const storedRay = backend.comments.threads.get(thread.id)!.entries.find((item) => item.id === rayReply.id)!;
    storedRay.address = "TH-1:002";
    const { rerender } = render(
      <Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>,
    );
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();

    // Empty box names ray (B), not triage (owner A).
    expect(input.placeholder).toBe("Reply to ray");

    // Plain reply without a mention goes ONLY to ray (B), not triage (owner A).
    await typeKeys(input, "sounds good");
    expect(chips(input)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^Send to ray$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["ray"]);
    send.mockClear();

    // Leading mention replaces ray (B) with navigator.
    await typeKeys(input, "@navigator check this");
    fireEvent.click(screen.getByRole("button", { name: /^Send to navigator$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["navigator"]);
    send.mockClear();

    // If ray (B) is away/unavailable, say so before sending and never quietly fall back to owner A.
    const gone = { ...linked("ray"), state: "unavailable" as const };
    rerender(
      <Bridge>
        <CommentThreads
          subject={PROJECT}
          delivery={{ ...deliveryOf(send), targets: [linked("triage"), gone, linked("navigator")] }}
          presentation="card"
        />
      </Bridge>,
    );
    await flush();
    expect(document.querySelector(".lens-comments-hint")?.textContent ?? "").toMatch(/Cannot reach ray for this reply/i);
    expect(screen.queryByRole("button", { name: /Send to triage/i })).toBeNull();
  });

  it("persists the intended reply parent so retry/reload after refusal stays addressed to B, not owner A", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "refused" as const,
      reason: "temporary refusal",
    }));
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Question for the thread" });
    const rayReply = backend.comments.relayEntry(thread.id, {
      body: "I checked this.",
      author: { type: "agent", id: "a_ray", label: "ray" },
    });
    const storedRay = backend.comments.threads.get(thread.id)!.entries.find((item) => item.id === rayReply.id)!;
    storedRay.address = "TH-1:002";
    const host = deliveryOf(send);
    render(<Bridge><CommentThreads subject={PROJECT} delivery={host} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    expect(input.placeholder).toBe("Reply to ray");

    await typeKeys(input, "sounds good");
    fireEvent.click(screen.getByRole("button", { name: /^Send to ray$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await flush();

    // Reload saved entries via the real runtime port and verify withReplyParents + notSentComment
    // keep the reply aimed at ray (B), never falling back to triage (owner A).
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const page = await port.listEntries(thread.id, { limit: 50 });
    const saved = page.entries.find((item) => item.body === "sounds good")!;
    expect(saved).toBeTruthy();
    const [enriched] = await withReplyParents(port, [{ thread: { ...thread, state: "open", entryCount: page.entries.length, closedAt: null, closedReason: null, createdAt: 1, updatedAt: 1, subject: { kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" } } as never, entry: saved }]);
    expect(notSentComment(enriched!, host, ["triage"])?.to).toEqual(["ray"]);
  });

  it("defers human fallback while older unread entries exist so an unread agent reply is never bypassed", async () => {
    const send = sender();
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const rayReply = backend.comments.relayEntry(thread.id, {
      body: "Earlier agent reply",
      author: { type: "agent", id: "a_ray", label: "ray" },
    });
    backend.comments.threads.get(thread.id)!.entries.find((item) => item.id === rayReply.id)!.address = "TH-1:001";
    // Add 20 human entries addressed to navigator so ray falls off the initial 20-entry page.
    for (let i = 0; i < 20; i += 1) {
      const note = await appendComment(thread.id, { kind: "note", body: `Human note ${i + 1}` });
      backend.comments.admit(note.id, [{ target: "a_navigator", state: "accepted_by_bus" }]);
      const storedNote = backend.comments.threads.get(thread.id)!.entries.find((item) => item.id === note.id)!;
      storedNote.recipients[0]!.recipient.source = SOURCE;
    }
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    expect(input.placeholder).not.toBe("Reply to navigator");
    expect(document.querySelector(".lens-comments-hint")?.textContent ?? "").toMatch(/Load earlier comments/i);
  });

  it("preserves reply parent on a leading-mention override in a required-owner decision across reload", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "refused" as const,
      reason: "temporary refusal",
    }));
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const rayReply = backend.comments.relayEntry(thread.id, {
      body: "Agent note",
      author: { type: "agent", id: "a_ray", label: "ray" },
    });
    backend.comments.threads.get(thread.id)!.entries.find((item) => item.id === rayReply.id)!.address = "TH-1:001";
    const host = deliveryOf(send);
    render(<Bridge><CommentThreads subject={PROJECT} delivery={host} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    await typeKeys(input, "@navigator check");
    fireEvent.click(screen.getByRole("button", { name: /^Send to navigator$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await flush();

    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const page = await port.listEntries(thread.id, { limit: 50 });
    const saved = page.entries.find((item) => item.body === "@navigator check")!;
    expect(saved.address).toBe("TH-1:001:001");
    const [enriched] = await withReplyParents(port, [{ thread: { ...thread, state: "open", entryCount: page.entries.length, closedAt: null, closedReason: null, createdAt: 1, updatedAt: 1, subject: { kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" } } as never, entry: saved }]);
    expect(notSentComment(enriched!, host, ["triage"], "required")?.to).toEqual(["navigator"]);
  });

  it("a reply that mentions @builder goes to builder plus the owner; the thread's earlier @ray does not route it", async () => {
    const send = sender();
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "@ray is this gate right?" });
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    await flush();
    await typeKeys(input, "can you take this @navigator");
    expect(chips(input)).toEqual(["triage (owner)", "navigator"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send( to [^#]*)?$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["triage", "navigator"]);
  });

  it("a standalone comment that starts with a name goes only to the names in it, and the field says so while typing", async () => {
    const send = sender();
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Who takes this?" });
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/i });
    const says = () => document.querySelector(".lens-comments-hint")?.textContent ?? null;
    const write = (value: string) => fireEvent.change(input, { target: { value } });
    await flush();
    expect(says()).toBeNull();
    write("please look");
    expect(says()).toBe("to @triage");
    write("please look @ray");
    expect(says()).toBe("to @triage and @ray");
    write("@navigator can you take this with @ray");
    expect(says()).toBe("to @navigator and @ray");
    expect(chips(input)).toEqual(["navigator", "ray"]);
    write("@navigator can you take this with @ghost");
    expect(says()).toBe("to @navigator · @ghost isn't a live agent.");
    fireEvent.click(screen.getByRole("button", { name: /^Send( to [^#]*)?$/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["navigator"]);
  });

  it("the project manager is no default: with no owner and no mention, nobody is sent to", async () => {
    const send = sender();
    render(<Bridge><CommentThreads subject={PROJECT} delivery={deliveryOf(send, { ownerLinkId: null, projectManagerLinkId: COORDINATOR.linkId } as Partial<CommentDelivery>)} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "just a note");
    expect(chips(input)).toEqual([]);
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
  });
});

describe("Real-app bug 2: a projectless file thread (file-owner delivery) has the same composer", () => {
  it("mentions, in-field chips with the file owner leading, and the route is owner plus mentions", async () => {
    const INTEGRATOR = direct("Observer");
    const WORKER = direct("bot");
    const send = sender();
    const delivery = {
      fileOwnerOnly: true, targets: [INTEGRATOR], rosterTargets: [INTEGRATOR, WORKER], projectManagerLinkId: null, ownerLinkId: INTEGRATOR.linkId,
      unavailableReason: null, send,
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECTLESS} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    await typeKeys(input, "make this a grid ");
    expect(chips(input)).toEqual(["Observer (owner)"]);
    await typeKeys(input, "@bo");
    await pressEnter(input);
    expect(chips(input)).toEqual(["Observer (owner)", "bot"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["Observer", "bot"]);
  });
});

// (real-app C, the isolated app on 44e25bae4): a projectless FILE's targets are
// built with the file-owner identity (crossProjectCommentDelivery: `fileOwnerRecipient`). The
// store admits several direct recipients as direct-agent identities, and the send then found
// no target for either admitted row: nothing reached the provider, both were recorded failed
// ("no longer linked"), and the file bar offered "retarget". The send must reach the owner and
// every mention, owner-led.
describe("Real-app C: owner plus mention on a projectless file reach both", () => {
  function fileOwnerTarget(name: string): CommentDeliveryTarget {
    const endpoint = { providerId: "lens.nexus", gatewayUrl: SOURCE, agentId: `a_${name}`, node: null };
    const recipient = fileOwnerRecipient(endpoint);
    return {
      linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
      label: name, state: "online", direct: endpoint, unlinked: true, recipient,
    };
  }
  it("@worker with owner ray: both are sent, owner first, and the saved text leads with @ray", async () => {
    const RAY = fileOwnerTarget("ray");
    const WORKER = fileOwnerTarget("bot");
    const send = sender();
    const delivery = {
      fileOwnerOnly: true, targets: [RAY], rosterTargets: [WORKER], projectManagerLinkId: null, ownerLinkId: RAY.linkId,
      unavailableReason: null, send,
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECTLESS} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "loose file check ");
    await typeKeys(input, "@bo");
    await pressEnter(input);
    expect(chips(input)).toEqual(["ray (owner)", "bot"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await flush();
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["ray", "bot"]);
    expect(send.mock.calls[0]![1].text).toContain("@ray loose file check");
    expect(screen.queryByText(/no longer linked/)).toBeNull();
  });
});

describe("Real-app bug 3: the mirror is drawn at exactly the field's scroll offset", () => {
  it("scrolled to the bottom (field 170): the mirror is drawn at 170 even when its own scroll range is 1 px short", async () => {
    const COORDINATOR = linked("triage");
    const delivery = {
      targets: [COORDINATOR], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send: sender(),
    } as CommentDelivery;
    render(<Bridge><CommentThreads subject={PROJECT} delivery={delivery} presentation="card" /></Bridge>);
    const input = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    await typeKeys(input, "@triage a long note");
    const layer = input.closest(".lens-comments-mention-field")!.querySelector<HTMLElement>(".lens-comments-mention-ink")!;
    // As in the real app at the bottom: the field scrolls to 170, the mirror's own range ends at 169.
    let layerTop = 0;
    Object.defineProperty(layer, "scrollTop", { configurable: true, get: () => layerTop, set: (v: number) => { layerTop = Math.min(v, 169); } });
    Object.defineProperty(input, "scrollTop", { configurable: true, get: () => 170 });
    fireEvent.scroll(input);
    const content = layer.firstElementChild as HTMLElement | null;
    const shift = /translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(content?.style.transform ?? "");
    const drawnAt = layer.scrollTop - (shift ? Number(shift[2]) : 0);
    expect(drawnAt).toBe(170);
  });
});
