// @vitest-environment jsdom
// T-981 (Owner 2026-12-10) replaces the r2 draft binding (Timber S2): a draft's @mention is NOT
// bound to the identity it was written for. The draft text still survives a panel remount in
// the runtime/port/subject-owned seat (`CommentPanelStateProvider`, C40 T-572), and at Send
// every @name is resolved again from live data: "@bravo" goes to whichever agent is bravo when
// Send is pressed. Through the REAL comments port and runtime bindings, the fake backend
// behind `window.lensElectron`, and a real unmount/remount of `CommentThreads` under one
// retained seat.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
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
import { CommentPanelStateProvider } from "./commentPanelState";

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
const WORKER = agent("bravo");

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, WORKER], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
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

/** A collapsible host: the seat is above the row, the panel mounts only while it is open. */
function Host({ open, host }: { open: boolean; host: CommentDelivery }) {
  return (
    <Bridge>
      <CommentPanelStateProvider>
        {open ? <CommentThreads subject={subject} delivery={host} presentation="discussion" marks /> : <p>collapsed</p>}
      </CommentPanelStateProvider>
    </Bridge>
  );
}

async function composerButton(text: string) {
  return waitFor(() => {
    const composers = [...document.querySelectorAll<HTMLElement>(".lens-comments-composer")];
    if (composers.length !== 1) throw new Error(`${composers.length} composers are open`);
    const button = within(composers[0]!).getAllByRole("button").find((candidate) => candidate.textContent?.trim() === text);
    if (!button) throw new Error(`the composer has no button reading "${text}"`);
    return button as HTMLButtonElement;
  });
}

async function mention(field: string, name: string) {
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: field });
  const value = `${box.value} @${name.slice(0, 2)}`;
  fireEvent.change(box, { target: { value } });
  box.setSelectionRange(value.length, value.length);
  await screen.findByRole("listbox", { name: "Mention an agent" });
  fireEvent.keyDown(box, { key: "Enter" });
  await flush();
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

describe("a preserved draft is resolved at Send, across a remount (replaces the binding)", () => {
  it("a namesake relinked while the panel was collapsed is the worker the preserved draft goes to; nothing warns or blocks", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    const host = delivery();
    const view = render(<Host open host={host} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Hello" } });
    await mention("Comment on TH-1", "bravo");
    await composerButton("Send to bravo");

    // The row collapses (the panel unmounts; the seat keeps the draft), bravo is relinked to a
    // namesake on another Gateway, and the row opens again.
    view.rerender(<Host open={false} host={host} />);
    await flush();
    expect(document.querySelector(".lens-comments-composer")).toBeNull();
    const namesake = agent("bravo", "a_bravo_2", "link-bravo-2", { source: "http://127.0.0.1:4200" });
    const relinked = { ...host, targets: [COORDINATOR, namesake] } as typeof host;
    view.rerender(<Host open host={relinked} />);
    await flush();

    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    expect(box.value).toBe("Hello @bravo ");
    expect(screen.queryByRole("img", { name: /different link/ })).toBeNull();
    fireEvent.click(await composerButton("Send to bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).linkId)).toEqual(["link-bravo-2"]);
    // Sending adds nobody to the thread.
    expect(wire("comments.recipient_add")).toEqual([]);
    expect(await members(thread.id)).toEqual([]);
  });

  it("with the same identity after the remount, the preserved mention still sends to worker", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    const host = delivery();
    const view = render(<Host open host={host} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Hello" } });
    await mention("Comment on TH-1", "bravo");
    view.rerender(<Host open={false} host={host} />);
    await flush();
    view.rerender(<Host open host={host} />);
    fireEvent.click(await composerButton("Send to bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).linkId)).toEqual([WORKER.linkId]);
    expect(await members(thread.id)).toEqual([]);
  });

  it("worker gone while the panel was collapsed: the preserved draft is saved and says @worker isn't a live agent", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    const host = delivery();
    const view = render(<Host open host={host} />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Hello" } });
    await mention("Comment on TH-1", "bravo");
    view.rerender(<Host open={false} host={host} />);
    await flush();
    view.rerender(<Host open host={{ ...host, targets: [COORDINATOR] } as typeof host} />);
    fireEvent.click(await composerButton("Save"));
    await screen.findByText("Not sent to @bravo: @bravo isn't a live agent.");
    expect(host.send).not.toHaveBeenCalled();
    expect(await members(thread.id)).toEqual([]);
  });
});
