// @vitest-environment jsdom
// TH-9's case (Bravo's Pin A control), under T-981 (Owner 2026-12-10): a file comment saved
// with no project and no recipient stays a saved, unsent comment; Lens has no later send,
// retry or resend for it (delivery is Nexus's job, and only a Send hands a comment to Nexus).
// The next comment that @mentions an agent goes to that live agent once, from the live data
// at its Send, and nobody joins the thread. Real comments port and runtime bindings, the fake
// backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { appendComment, openCommentThread } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
const PATH = "/home/user/.local/state/lens/projects/p1/plans/memory.md";
const ANCHOR = "As Zep does, a dossier is sent.";
const subject: CommentSubjectInput = {
  kind: "file", path: PATH, placement: { startLine: 3, endLine: 3, block: "paragraph", anchor: ANCHOR },
};

function agent(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: `a_${name}` },
  };
}
const COORDINATOR = agent("triage");
const WORKER = agent("bravo");

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

it("a saved project-less comment offers no later send; the next comment's @worker goes to worker once", async () => {
  const thread = await openCommentThread({
    kind: "file", v: 1, path: PATH, startLine: 3, endLine: 3, block: "paragraph", anchor: ANCHOR,
  });
  expect(thread.project_id).toBeNull();
  await appendComment(thread.id, { kind: "note", body: "@bravo is the gate the right place?" });
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_7" }));
  const delivery: CommentDelivery = {
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: null, unavailableReason: null, send,
  };
  render(<Bridge><CommentThreads subject={subject} delivery={delivery} presentation="discussion" marks /></Bridge>);

  // The saved comment is shown as not sent, with no send, retry or picker on its row.
  const saved = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
  expect(within(saved).queryByRole("button", { name: /^Send TH-1#1|again|retry/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /^(Change recipient|Thread recipients)/ })).toBeNull();

  const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
  fireEvent.change(field, { target: { value: "@bravo please check" } });
  const sendWorker = await screen.findByRole("button", { name: "Send to bravo" });
  expect(sendWorker.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
  fireEvent.click(sendWorker);

  const row = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
  await within(row).findByText(/Sent to @bob/);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toBe(WORKER);
  expect(wire("comments.recipient_add")).toEqual([]);
  expect(wire("comments.entry_admit")).toEqual([]);
  expect(wire("comments.entry_address")).toHaveLength(1);
  expect(wire("comments.receipt_record")).toHaveLength(1);
  // The earlier saved comment was not sent by this.
  expect(within(saved).queryByText(/Sent to/)).toBeNull();
});
