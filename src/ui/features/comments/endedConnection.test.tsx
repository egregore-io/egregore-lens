// @vitest-environment jsdom
// What stays on the screen when the right to the discussions ends: the real panel
// and port over the bridge's commands, as the main process answers them.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { sharedComments, type DiscussionsBridge } from "@/runtime/implementations/sharedComments";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
});
afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  delete window.lensElectron;
  vi.restoreAllMocks();
});

it("keeps the discussion and the unsent text, says that the connection changed, and goes on afterwards", async () => {
  backend.table.set("ticket", { id: "ticket", ref: "T-1", title: "Plan", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {} } as unknown as PersistedActionItem);
  const thread = await domain.openCommentThread({ kind: "task", v: 1, taskId: "ticket" });
  await domain.appendComment(thread.id, { kind: "note", body: "Said before" });
  const former = domainCommentsRuntime();
  let ended: { kind: string; message: string } | null = null;
  const watchers = new Set<() => void>();
  const operations = Object.keys(former).filter((name) => typeof former[name as keyof typeof former] === "function" && !name.startsWith("subscribe"));
  const bridge: DiscussionsBridge = {
    operations,
    call: async (operation: string, args: unknown[]) => ended ? { ok: false, ...ended }
      : { ok: true, value: await (former as unknown as Record<string, (...args: unknown[]) => unknown>)[operation](...args) },
    watch: (_subject: unknown, changed: () => void) => { watchers.add(changed); return () => { watchers.delete(changed); }; },
    boardChanged() {},
  } as unknown as DiscussionsBridge;
  const port = createRuntimeCommentsPort(sharedComments(former, bridge));
  render(<CommentThreads subject={{ kind: "task", taskId: "ticket", alias: "T-1", title: "Plan" }} port={port} presentation="discussion" />);
  await waitFor(() => expect(screen.getAllByText("Said before").length).toBeGreaterThan(0));
  const box = await screen.findByRole("textbox", { name: /Comment on TH-1/ }) as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: "Half a thought" } });

  const tell = () => act(async () => { watchers.forEach((changed) => changed()); await new Promise((resolve) => setTimeout(resolve, 20)); });
  ended = { kind: "source_changed", message: "The connection to Nexus changed." };
  await tell();
  await waitFor(() => expect(document.body.textContent).toMatch(/connection to Nexus changed/i));
  expect(screen.getAllByText("Said before").length).toBeGreaterThan(0);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: /Comment on TH-1/ }).value).toBe("Half a thought");

  ended = null;
  await tell();
  await waitFor(() => expect(document.body.textContent).not.toMatch(/connection to Nexus changed/i));
  expect((await screen.findByRole("textbox", { name: /Comment on TH-1/ }) as HTMLTextAreaElement).value).toBe("Half a thought");
});
