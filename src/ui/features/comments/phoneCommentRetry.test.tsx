// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";

beforeEach(() => document.documentElement.setAttribute("data-lens-mobile", ""));
afterEach(() => { cleanup(); document.documentElement.removeAttribute("data-lens-mobile"); });

const thread = { id: "t1", alias: "TH-1", state: "open", title: null, subjectAlias: "T-1", entryCount: 1, createdAt: 1, closedAt: null };
const entry = { id: "e1", alias: "TH-1#1", number: 1, threadId: "t1", author: { kind: "user", label: "User" }, provenance: "local", body: "First", createdAt: 1, delivery: [] };

it.each([true, false])("keeps a disconnected phone comment and its request ID for manual retry (first=%s)", async first => {
  const open = vi.fn<NonNullable<CommentsPort["openWithEntry"]>>().mockRejectedValue(new Error("Offline"));
  const append = vi.fn<CommentsPort["appendComment"]>().mockRejectedValue(new Error("Offline"));
  const port = {
    subjectKey: () => "ticket",
    listThreads: async () => ({ threads: first ? [] : [{ thread, entries: [entry], olderEntries: null }], olderThreads: null }),
    listRecipients: async () => [], subscribe: () => () => undefined, openWithEntry: open, appendComment: append,
  } as unknown as CommentsPort;
  const mount = () => render(<CommentThreads subject={{ kind: "task", taskId: "ticket" }} port={port} />);
  const box = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: first ? "Start a comment thread" : "Comment on TH-1" });
  const submit = () => fireEvent.click(screen.getByRole("button", { name: first ? "Send first comment of a new comment thread" : "Send comment on TH-1" }));
  const request = (i: number) => first ? open.mock.calls[i]?.[2] : append.mock.calls[i]?.[3];
  const view = mount();
  fireEvent.change(await box(), { target: { value: "Keep my text" } });
  submit();
  await screen.findAllByText(first ? /Could not start a comment thread/ : /Not saved/);
  expect((await box()).value).toBe("Keep my text");
  expect(request(0)).toMatch(/^[a-f0-9]{32}$/);
  view.unmount();
  mount();
  expect((await box()).value).toBe("Keep my text");
  expect(first ? open : append).toHaveBeenCalledTimes(1);
  submit();
  await screen.findAllByText(first ? /Could not start a comment thread/ : /Not saved/);
  expect(request(1)).toBe(request(0));
  fireEvent.change(await box(), { target: { value: "Edited text" } });
  submit();
  await waitFor(() => expect(first ? open : append).toHaveBeenCalledTimes(3));
  expect(request(2)).not.toBe(request(0));
});
