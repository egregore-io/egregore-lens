// @vitest-environment jsdom
// Who gets a comment is decided at the press, and nothing that happens to the panel while it is being saved changes it.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

const target = (name: string): CommentDeliveryTarget => ({ linkId: name, label: name, state: "online", memberKind: "agent",
  recipient: { projectId: "p", kind: "agent", source: "lens.nexus", targetId: name } }) as unknown as CommentDeliveryTarget;
const subjects: Record<string, [CommentSubjectInput, CommentSubjectInput]> = {
  file: [1, 2].map(n => ({ kind: "file", path: `/work/${n}.md`, placement: { startLine: 1, endLine: 1, block: "paragraph", anchor: "Words" } })) as [CommentSubjectInput, CommentSubjectInput],
  ticket: [{ kind: "task", taskId: "one" }, { kind: "task", taskId: "two" }],
  decision: [{ kind: "decision", decisionId: "one" }, { kind: "decision", decisionId: "two" }],
};
const thread = { id: "first", alias: "TH-1", state: "open", title: null, subjectAlias: null, projectId: "p", entryCount: 1, createdAt: 1, closedAt: null };
const entry = { id: "entry", alias: "TH-1#1", number: 1, threadId: "first", author: { kind: "user", label: "User" }, provenance: "local", body: "Earlier", createdAt: 1, delivery: [] };

/** A panel on the first subject whose owner is "Mine"; its save waits until it is let go. */
function panel(kind: string, reply: boolean, gone = false) {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const entries: object[] = reply ? [entry] : [];
  const save = vi.fn(async () => { await held; entries.push({ ...entry, id: "saved", number: 2 }); return reply ? { ...entry, id: "saved" } : { thread, entry: { ...entry, id: "saved" } }; });
  const keyOf = (subject: CommentSubjectInput) => JSON.stringify(Object.values(subject)[1]);
  const port = { subjectKey: keyOf, subscribe: () => () => undefined, listRecipients: async () => [], listEntries: vi.fn(),
    listThreads: async (subject: CommentSubjectInput) => ({ olderThreads: null,
      threads: entries.length && keyOf(subject) === keyOf(subjects[kind]![0]) ? [{ thread, entries: [...entries], olderEntries: null }] : [] }),
    openWithEntry: save, appendComment: save, openThread: vi.fn(), closeThread: vi.fn(), reopenThread: vi.fn(), addRecipient: vi.fn(), removeRecipient: vi.fn(),
    addressEntry: vi.fn(async (_id: string, to: { recipient: object }[]) => ({ recipients: to.map(({ recipient }) => ({ recipient, snapshotId: "s", message: "m" })) })),
    recordReceipt: vi.fn(async () => undefined) } as unknown as CommentsPort;
  const send = vi.fn(async (_to: CommentDeliveryTarget) => gone ? { status: "refused" as const, reason: "This agent is no longer available." }
    : { status: "accepted" as const, providerId: "lens.nexus", messageId: "message" });
  const owned = (owner: string) => ({ projectId: "p", targets: [target("Mine"), target("Theirs")], rosterTargets: [], projectManagerLinkId: null, ownerLinkId: owner,
    ownerId: owner, unavailableReason: null, loading: false, send }) as unknown as CommentDelivery;
  const show = (which: 0 | 1, owner: string) => <CommentThreads subject={subjects[kind]![which]} port={port} delivery={owned(owner)} />;
  return { save, send, release, show };
}

const places = ["file", "ticket", "decision"].flatMap(kind => [[kind, "first comment", false], [kind, "reply", true]] as const);
const events = ["another subject with another owner is shown", "the panel is closed", "the owner is changed"] as const;
it.each(places.flatMap(([kind, what, reply]) => events.map(event => [kind, what, event, reply] as const)))(
  "on a %s, a %s goes once to the owner shown at the press when %s meanwhile", async (kind, _what, event, reply) => {
    const { save, send, release, show } = panel(kind, reply);
    const view = render(show(0, "Mine"));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Do they add up?" } });
    fireEvent.click(await screen.findByRole("button", { name: /^Send.* to Mine/ }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    if (event === events[0]) view.rerender(show(1, "Theirs"));
    else if (event === events[1]) view.unmount();
    else view.rerender(show(0, "Theirs"));
    release();
    await waitFor(() => expect(send).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(send.mock.calls.map(([to]) => to.label)).toEqual(["Mine"]);
  });

it("says that the owner shown at the press cannot be reached any more, and takes nobody else", async () => {
  const { send, release, show } = panel("ticket", false, true);
  const view = render(show(0, "Mine"));
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Do they add up?" } });
  fireEvent.click(await screen.findByRole("button", { name: /^Send.* to Mine/ }));
  view.rerender(show(0, "Theirs"));
  release();
  await screen.findAllByText(/Not sent to @Mine: This agent is no longer available/);
  expect(send.mock.calls.map(([to]) => to.label)).toEqual(["Mine"]);
});
