// @vitest-environment jsdom
// (the decision on C40's click-to-send link check): if a chosen agent is relinked
// or unlinked between the click and the send, the comment still goes to every other chosen
// agent, and that one is marked not delivered. No whole-set refusal.
// (Harness from draftBinding.test.tsx.) Earlier note: (Sender S2): a draft's @mention stays bound to the identity it was written for for
// as long as the draft itself is kept. The draft text survives a panel remount in the
// runtime/port/subject-owned seat (`CommentPanelStateProvider`, C40); its mention
// bindings must live in the same seat with the same lifetime, so a relink or namesake while
// the panel is collapsed never retargets the preserved draft: after the remount it sends
// nothing until the agent is mentioned again. Through the REAL comments port and runtime
// bindings, the fake backend behind `window.lensElectron`, and a real unmount/remount of
// `CommentThreads` under one retained seat.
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
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";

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

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, WORKER], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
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

describe("a mentioned agent unlinked between the click and the send", () => {
  it("the owner still gets the comment; the unlinked agent is named with the reason, and nobody takes its place", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    const host = delivery({ ownerLinkId: COORDINATOR.linkId });
    // As the project's own delivery does: whoever is not linked any more at the send gets nothing.
    let linked = [COORDINATOR.linkId, WORKER.linkId];
    const taken: string[] = [];
    host.send.mockImplementation(async (target: CommentDeliveryTarget) => {
      if (!linked.includes(target.linkId)) return { status: "refused", reason: "This agent is no longer linked to the project." };
      taken.push(target.linkId);
      return { status: "accepted", providerId: "lens.nexus", messageId: "m_1" };
    });
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    let held = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const adapter: CommentsPort = {
      ...port,
      appendComment: async (...args: Parameters<typeof port.appendComment>) => {
        const saved = await port.appendComment(...args);
        held = true;
        await gate;
        return saved;
      },
    };
    const view = render(<Bridge><CommentThreads subject={subject} delivery={host} port={adapter} presentation="discussion" marks /></Bridge>);
    fireEvent.change(await screen.findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Hello" } });
    await mention("Comment on TH-1", "bot");
    fireEvent.click(await composerButton("Send to triage and bot"));
    await waitFor(() => expect(held).toBe(true));
    // Unlinked after the click, before the send.
    linked = [COORDINATOR.linkId];
    view.rerender(<Bridge><CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR] } as typeof host} port={adapter} presentation="discussion" marks /></Bridge>);
    await flush();
    release();
    await flush(); await flush();
    expect(await screen.findByText(/^Not sent to @?bot: .*no longer linked/)).toBeTruthy();
    expect(taken).toEqual([COORDINATOR.linkId]);
    expect(await members(thread.id)).toEqual([]);
  });
});
