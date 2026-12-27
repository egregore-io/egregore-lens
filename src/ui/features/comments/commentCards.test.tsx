// @vitest-environment jsdom
// Every discussion on a plate of its own (presentation "cards"), through the real port and a fake backend.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { appendComment, closeCommentThread, openCommentThread, type PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentPanelStateProvider } from "./commentPanelState";
import { CommentThreads } from "./CommentThreads";
import { registerCommentVoice } from "./commentVoice";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const OWNER: CommentDeliveryTarget = {
  linkId: "link-owner", label: "owner", state: "online",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_owner" },
};

function delivery(fields: Partial<CommentDelivery> = {}) {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [OWNER], projectManagerLinkId: null, ownerLinkId: OWNER.linkId, unavailableReason: null, ...fields, send };
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

const show = (props: Partial<ComponentProps<typeof CommentThreads>> = {}) => render(
  <Bridge><CommentPanelStateProvider kept>
    <CommentThreads subject={subject} delivery={delivery()} presentation="cards" {...props} />
  </CommentPanelStateProvider></Bridge>,
);

async function thread(...bodies: string[]) {
  const opened = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  for (const body of bodies) await appendComment(opened.id, { kind: "note", body });
  return opened;
}

const box = () => screen.findByRole<HTMLTextAreaElement>("textbox");
const count = (command: string) => backend.state.calls.filter((call) => call.command === command).length;

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.state.clock = Date.now();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set("a1", {
    id: "a1", ref: "T-1", title: "Plan release", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

it("shows every open discussion in full and folds the closed ones", async () => {
  await thread("One", "Two", "Three", "Four");
  await thread("Another");
  const ended = await thread("Over");
  await closeCommentThread(ended.id);
  const counts = vi.fn();
  show({ onCount: counts });
  expect(await screen.findByText("One")).toBeTruthy();
  expect(screen.getByText("Four")).toBeTruthy();
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(screen.queryByText("Over")).toBeNull();
  await waitFor(() => expect(counts).toHaveBeenLastCalledWith({ open: 2, closed: 1, begun: false }));
  fireEvent.click(screen.getByRole("button", { name: "Resolved 1" }));
  expect(await screen.findByText("Over")).toBeTruthy();
});

it("starts a new comment, beside discussions that are already there", async () => {
  await thread("One");
  const host = delivery();
  show({ delivery: host });
  await screen.findByText("One");
  const field = await box();
  expect(field.placeholder).toBe("Comment to owner, or @ someone");
  fireEvent.change(field, { target: { value: "Something else" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to owner" }));
  await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
  await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
  expect((await box()).placeholder).toBe("Comment to owner, or @ someone");
});

it("replies only where Reply was pressed, and then is back at a new comment", async () => {
  await thread("One");
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
  const field = await box();
  expect(field.placeholder).toBe("Reply to owner");
  fireEvent.change(field, { target: { value: "An answer" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to owner" }));
  await waitFor(() => expect(within(screen.getByRole("article")).getAllByRole("listitem").length).toBeGreaterThan(1));
  expect(count("comments.thread_open")).toBe(1);
  await waitFor(async () => expect((await box()).placeholder).toBe("Comment to owner, or @ someone"));
});

it("keeps a begun answer when a new comment is written instead", async () => {
  await thread("One");
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
  fireEvent.change(await box(), { target: { value: "Half an answer" } });
  fireEvent.click(screen.getByRole("button", { name: "New comment instead" }));
  expect((await box()).value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "Reply" }));
  expect((await box()).value).toBe("Half an answer");
});

it("a marker opens its discussion as the one to answer, but never over a comment being written", async () => {
  const first = await thread("One");
  await thread("Another");
  show({ initialThreadRef: first.ref });
  expect((await screen.findByRole("button", { name: "Replying here" })).closest("[data-thread-id]")?.getAttribute("data-thread-id")).toBe(first.id);
  cleanup();
  show();
  fireEvent.change(await box(), { target: { value: "My own" } });
  cleanup();
  show({ initialThreadRef: first.ref });
  await waitFor(async () => expect((await box()).value).toBe("My own"));
});

it("closes and opens again; Reply on a closed one opens it first", async () => {
  await thread("One");
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Resolve" }));
  // It was written for the owner and never sent.
  expect((await screen.findByRole("group", { name: "One comment here was not sent." })).textContent).toContain("Send and resolve");
  fireEvent.click(screen.getByRole("button", { name: "Resolve without sending" }));
  fireEvent.click(await screen.findByRole("button", { name: "Resolved 1" }));
  fireEvent.click(await screen.findByRole("button", { name: /One/ }));
  expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
  expect(await screen.findByRole("button", { name: "Replying here" })).toBeTruthy();
  expect(screen.queryByText("Resolved")).toBeNull();
});

it("says who reads it before the first comment, and when nobody does", async () => {
  show();
  expect(await screen.findByText("No comments yet. What you write goes to owner.")).toBeTruthy();
  cleanup();
  show({ delivery: delivery({ ownerLinkId: null }) });
  expect(await screen.findByText("No comments yet. What you write is only saved. Write @ to tell someone.")).toBeTruthy();
});

it("read only: the discussions without a box or actions", async () => {
  await thread("One");
  show({ readOnly: true });
  await screen.findByText("One");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
});

it("says when a comment did not get through, and offers no second send", async () => {
  const host = delivery();
  host.send.mockResolvedValueOnce({ status: "refused", reason: "not reachable" } as never);
  show({ delivery: host });
  fireEvent.change(await box(), { target: { value: "Does it work?" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to owner" }));
  expect(await screen.findByText(/Not sent to @owner: not reachable/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

it("has the microphone beside Send, empty or not, and speaks into the text", async () => {
  const stop = registerCommentVoice(function Voice({ capture }) {
    return <button type="button" aria-label="Dictate" onClick={() => {
      const at = capture();
      if (at?.before) at.replace(" again");
      else at?.preview?.("still spea");
    }} />;
  });
  try {
    show();
    const field = await box();
    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(field.placeholder).toBe("still spea");
    expect(screen.getByRole("button", { name: "Send to owner" })).toBeTruthy();
    fireEvent.change(field, { target: { value: "Spoken" } });
    field.setSelectionRange(6, 6);
    fireEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(field.value).toBe("Spoken again");
  } finally {
    stop();
  }
});

it("sends what was never sent, and then resolves", async () => {
  await thread("One", "Two");
  const host = delivery();
  show({ delivery: host });
  fireEvent.click(await screen.findByRole("button", { name: "Resolve" }));
  fireEvent.click(await screen.findByRole("button", { name: "Send and resolve" }));
  expect(await screen.findByRole("button", { name: "Resolved 1" })).toBeTruthy();
  expect(host.send).toHaveBeenCalledTimes(2);
});

it("stays open, and says why, when what was never sent cannot be sent", async () => {
  await thread("One");
  const host = delivery();
  host.send.mockResolvedValueOnce({ status: "refused", reason: "not reachable" } as never);
  show({ delivery: host });
  fireEvent.click(await screen.findByRole("button", { name: "Resolve" }));
  fireEvent.click(await screen.findByRole("button", { name: "Send and resolve" }));
  expect((await screen.findByRole("alert")).textContent).toContain("not reachable");
  expect(screen.queryByRole("button", { name: /^Resolved/ })).toBeNull();
});
