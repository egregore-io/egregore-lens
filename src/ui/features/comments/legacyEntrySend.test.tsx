// @vitest-environment jsdom
// TH-9's case (Bravo's Pin A control): a file comment saved with no project and
// no recipient, opened with no active project once its file's project is
// known. The person explicitly ticks one exact linked agent and sends THAT
// saved comment: one recipient add, one admission, one send, its receipt
// shown, and no new comment. Real comments port and runtime bindings, the
// fake backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

it("sends a saved project-less comment once to the agent explicitly chosen, and shows its receipt", async () => {
  const thread = await openCommentThread({
    kind: "file", v: 1, path: PATH, startLine: 3, endLine: 3, block: "paragraph", anchor: ANCHOR,
  });
  expect(thread.project_id).toBeNull();
  await appendComment(thread.id, { kind: "note", body: "Is the gate the right place?" });
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_7" }));
  const delivery: CommentDelivery = {
    targets: [COORDINATOR, WORKER], projectManagerLinkId: COORDINATOR.linkId, assigneeLinkId: null, unavailableReason: null, send,
  };
  render(<Bridge><CommentThreads subject={subject} delivery={delivery} presentation="discussion" marks /></Bridge>);

  // The saved comment offers the project manager; the person picks bravo instead.
  // Adapted (ruling 1, Bravo 2026-11-24): a send that adds the agent says so on the action.
  expect(await screen.findByRole("button", { name: "Add triage to thread and send TH-1#1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Change recipient/ }));
  const list = await screen.findByRole("group", { name: "Send to" });
  fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
  fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
  fireEvent.keyDown(list, { key: "Escape" });
  fireEvent.click(await screen.findByRole("button", { name: "Add bravo to thread and send TH-1#1" }));

  const row = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
  const records = await within(row).findByRole("list", { name: "Delivery records for TH-1#1" });
  await waitFor(() => expect(within(records).getByTitle("bravo: Sent · m_7").textContent).toContain("bravo"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]![0]).toBe(WORKER);
  expect(wire("comments.recipient_add").map((args) => (args.recipient as { target_id: string }).target_id)).toEqual(["a_bravo"]);
  expect(wire("comments.entry_admit")).toHaveLength(1);
  expect(wire("comments.receipt_record")).toHaveLength(1);
  // No new comment: the saved one was sent, and it offers no second send.
  expect(wire("comments.entry_append")).toHaveLength(1); // only the setup's saved comment
  expect(within(row).queryByRole("button", { name: /^Send TH-1#1 to|^Add .* to thread and send TH-1#1/ })).toBeNull();
});
