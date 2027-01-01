// @vitest-environment jsdom
// What a person sees and an agent gets when a new discussion is sent: the real host, port, hooks and comments column.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { Decision, Reader, Ticket } from "./__tests__/commentPages";
import type { Outgoing, Taken } from "./nexusMessages";
import { quietMessages } from "./__tests__/quietMessages";
import { hostWorld, NOTES, running, sleep, stopAll } from "./__tests__/hostWorld";

const shared = vi.hoisted(() => ({ port: null as unknown }));
vi.mock("@/ports/comments/runtimeCommentsPort", async original => ({
  ...await original<typeof import("@/ports/comments/runtimeCommentsPort")>(), useRuntimeCommentsPort: () => shared.port }));
vi.mock("@/stores/extensions/commentDelivery", () => {
  const agent = (label: string) => ({ linkId: label, label, state: "online", memberKind: "agent",
    recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:47000", targetId: label.toLowerCase() } });
  const targets = [agent("Agent"), agent("Colleague")];
  const delivery = { projectId: null, targets, rosterTargets: targets, projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: () => { throw new Error("The window sends nothing itself."); } };
  return { useProjectCommentDelivery: () => delivery };
});
vi.mock("@/stores/workbench/layout", () => ({ useLayoutPortOptional: () => null, useLayoutOnPress: () => null, useLayoutPort: () => ({ state: { regions: { main: { activeSurfaceId: null } }, surfaces: {} } }) }));
vi.mock("@/stores/session/sessions", () => ({ useSessionStore: () => ({ sessionId: null, activeSessionMeta: null, toolCalls: [] }) }));

let sent = 0;
/** What Nexus is handed. */
const send = vi.fn(async (_message: Outgoing): Promise<Taken> => ({ state: "sent", messageId: `message-${++sent}` }));
beforeEach(() => { vi.spyOn(document, "hasFocus").mockReturnValue(true); send.mockClear(); });
afterEach(() => { cleanup(); window.localStorage.clear(); stopAll(); vi.restoreAllMocks(); });

/**
 * Time passes as in a real window, which draws whenever something changed. Inside `act` nothing is drawn until the end,
 * and what a drawing does to a save that is still under way cannot be seen.
 */
async function drawn(ms: number) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try { await sleep(ms); } finally { env.IS_REACT_ACT_ENVIRONMENT = before; }
}
async function open(writeAnswer: number, shows = (file: string) => <Reader path={file} />, text = NOTES, owners: Record<string, string> = {}) {
  const { host, file, other, nexus, silence } = hostWorld({ writeAnswer, text, messages: { ...quietMessages, send } });
  await waitFor(() => expect(host.visit()).not.toBeNull(), { timeout: 8000 });
  shared.port = createRuntimeCommentsPort(host.comments) satisfies CommentsPort;
  for (const [path, label] of [[file, owners.file], [other, owners.other]]) {
    if (label) await (shared.port as CommentsPort).setFileOwner!(path!, { kind: "agent", id: label, label,
      recipient: { projectId: "p", kind: "nexus-agent", source: "http://127.0.0.1:47000", targetId: label.toLowerCase() } });
  }
  const view = render(shows(file));
  running.add(() => view.unmount());
  return { host, nexus, file, other, view, silence };
}
async function write(line: number, text: string, beforeSend = () => {}) {
  fireEvent.click(screen.getByRole("button", { name: "Comment on line " + line }));
  fireEvent.change(await screen.findByPlaceholderText("Write a comment"), { target: { value: text } });
  const press = await screen.findByRole("button", { name: /^Send/ });
  // It rests while the comment before it is being saved.
  await waitFor(() => expect(press.hasAttribute("disabled")).toBe(false), { timeout: 5000 });
  beforeSend();
  fireEvent.click(press);
}

it.each([["before", 0], ["after", 700]])("sends the first comment of a new discussion on a file, and of the next one, when the answer comes %s the change is told", async (_when, writeAnswer) => {
  const { nexus, file, view } = await open(writeAnswer);
  await write(3, "@Agent Do they add up?");
  await drawn(1500 + 3 * writeAnswer);
  expect(send).toHaveBeenCalledTimes(1);
  expect(nexus.rows("comment_entry_receipts")).toMatchObject([{ state: "accepted_by_bus" }]);
  expect(screen.queryByText(/Not sent/)).toBeNull();
  view.rerender(<Reader path={file} line={1} />);
  await write(1, "@Agent And the title?");
  await drawn(1500 + 3 * writeAnswer);
  expect(send).toHaveBeenCalledTimes(2);
}, 30_000);

it("sends the first comment of a new discussion on exact lines", async () => {
  const { nexus } = await open(700, file => <Reader path={file} exact />);
  await write(3, "@Agent Do they add up?");
  await drawn(3600);
  expect(send).toHaveBeenCalledTimes(1);
  expect(nexus.rows("comment_entry_receipts")).toMatchObject([{ state: "accepted_by_bus" }]);
}, 30_000);

it.each([["ticket", () => <Ticket />], ["decision", () => <Decision />]])("sends the first comment of a new discussion on a %s", async (kind, shows) => {
  const { nexus } = await open(700, shows);
  if (kind === "decision") fireEvent.click(await screen.findByRole("button", { name: /^Discuss/ }));
  fireEvent.change(await screen.findByRole("textbox"), { target: { value: "@Agent Do they add up?" } });
  fireEvent.click(await screen.findByRole("button", { name: /^Send/ }));
  await drawn(3600);
  expect(send).toHaveBeenCalledTimes(1);
  expect(nexus.rows("comment_entry_receipts")).toMatchObject([{ state: "accepted_by_bus" }]);
}, 30_000);

it("sends a first comment that was saved without an answer, when it is tried again after a restart", async () => {
  const { host, file, nexus, view, silence } = await open(0);
  await write(3, "@Agent Do they add up?", () => silence(true));
  await drawn(4000);
  expect(nexus.rows("comment_entries")).toHaveLength(1);
  expect(send).not.toHaveBeenCalled();
  view.unmount();
  silence(false);
  shared.port = createRuntimeCommentsPort(host.comments);
  // Lens is started anew: nothing in memory, and what was written is on the disk.
  vi.resetModules();
  const { Reader: ReaderAgain } = await import("./__tests__/commentPages");
  render(<ReaderAgain path={file} />);
  fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
  await waitFor(() => expect(screen.getAllByRole<HTMLTextAreaElement>("textbox")[0]!.value).toBe("@Agent Do they add up?"));
  fireEvent.click(await screen.findByRole("button", { name: /^Send/ }));
  await drawn(2500);
  expect(nexus.rows("comment_entries")).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
}, 30_000);

it("sends ten new discussions in a row on one file, also while the one before is still being saved or answered", async () => {
  const text = Array.from({ length: 10 }, (_, at) => `Entry number ${at + 1}`).join("\n") + "\n";
  const page = (file: string, line: number) => <Reader path={file} line={line} />;
  const { host, nexus, file, view } = await open(700, path => page(path, 1), text);
  const elsewhere = createRuntimeCommentsPort(host.comments);
  // Whoever answers while the file's discussions change is asked to try again, and does.
  const answer = (thread: string): Promise<unknown> => elsewhere.appendComment(thread, "Yes, it is.").catch(() => answer(thread));
  const answers: Promise<unknown>[] = [];
  for (let line = 1; line <= 10; line++) {
    view.rerender(page(file, line));
    await write(line, `@Agent Is number ${line} right?`);
    // Every second one is followed at once by the next. The others get an answer while the next is being written and sent.
    if (line % 2) await drawn(100);
    else {
      await drawn(2800);
      answers.push(answer(String(nexus.rows("comment_threads").at(-1)!.id)));
    }
  }
  await drawn(4000);
  await Promise.all(answers);
  expect(nexus.rows("comment_entries")).toHaveLength(15);
  expect(nexus.rows("comment_threads")).toHaveLength(10);
  expect(send.mock.calls.map(([message]) => /number \d+/.exec(message.text)?.[0]).sort()).toEqual(Array.from({ length: 10 }, (_, at) => `number ${at + 1}`).sort());
  expect(nexus.rows("comment_entry_receipts").map(({ state }) => state)).toEqual(Array(10).fill("accepted_by_bus"));
}, 60_000);

it("shows on the folded card that Nexus did not take a comment, and sends it from there under the same number", async () => {
  send.mockResolvedValueOnce({ state: "refused", reason: "Nexus is full." });
  const { nexus } = await open(0);
  await write(3, "@Agent Do they add up?");
  await drawn(2000);
  expect(nexus.rows("comment_entry_receipts")).toMatchObject([{ state: "failed" }]);
  fireEvent.click(screen.getByRole("button", { name: "All comments" }));
  fireEvent.click(screen.getByRole("button", { name: "All comments" }));
  await screen.findByText("Not sent to Agent");
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));
  await drawn(2000);
  expect(nexus.rows("comment_entry_receipts").at(-1)).toMatchObject({ state: "accepted_by_bus" });
  expect(send).toHaveBeenCalledTimes(2);
  const [[before], [after]] = send.mock.calls;
  expect(after!.number).toBe(before!.number);
  // A refused try stays refused in Nexus. This is another one.
  expect(after!.tried).toBeGreaterThan(before!.tried);
  expect(screen.queryByText(/Not sent/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Send to Agent" })).toBeNull();
}, 30_000);

it.each([["says nothing", "unknown"], ["is not there", "not_reached"]] as const)("never says that a comment was not sent, nor offers to send it again, while Nexus %s", async (_what, state) => {
  send.mockResolvedValue({ state });
  try {
    const { nexus } = await open(0);
    await write(3, "@Agent Do they add up?");
    await drawn(6500);
    expect(nexus.rows("comment_dispatch_claims")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "All comments" }));
    fireEvent.click(screen.getByRole("button", { name: "All comments" }));
    expect(screen.queryByText(/Not sent/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send to/ })).toBeNull();
    expect(new Set(send.mock.calls.map(([{ number }]) => number)).size).toBe(1);
  } finally {
    send.mockImplementation(async () => ({ state: "sent", messageId: `message-${++sent}` }));
  }
}, 30_000);

it("says on the folded card whom a comment did not reach when there is no such agent", async () => {
  await open(0);
  fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
  fireEvent.change(await screen.findByPlaceholderText("Write a comment"), { target: { value: "@Ghost Do they add up?" } });
  fireEvent.click(await screen.findByRole("button", { name: /^Save/ }));
  await drawn(2000);
  fireEvent.click(screen.getByRole("button", { name: "All comments" }));
  fireEvent.click(screen.getByRole("button", { name: "All comments" }));
  await screen.findByText("Not sent: @Ghost isn't a live agent.");
  expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
}, 30_000);

// Somebody else writes the file while a person writes a comment on it.
const composer = () => screen.getByRole<HTMLTextAreaElement>("textbox");
async function begin(text: string) {
  fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
  fireEvent.change(await screen.findByPlaceholderText("Write a comment"), { target: { value: text } });
  const press = await screen.findByRole<HTMLButtonElement>("button", { name: /^Send/ });
  await waitFor(() => expect(press.disabled).toBe(false));
  return press;
}

it.each([[true], [false]])("saves and sends a comment where its text stands now, when the text moved (seen before the press: %s)", async seen => {
  const { nexus, file } = await open(0, path => <Reader path={path} exact />);
  await begin("@Agent Do they add up?");
  writeFileSync(file, "# Notes\n\nA new line\n\nCheck the totals\n");
  if (seen) {
    fireEvent.click(screen.getByRole("button", { name: "Read again" }));
    await screen.findByText("L5");
  }
  fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
  await drawn(2000);
  expect(nexus.rows("file_comment_anchors")).toMatchObject([{ start_line: 5, end_line: 5, state: "placed" }]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByText("L5")).toBeTruthy();
  expect(screen.getByText(/Do they add up/)).toBeTruthy();
}, 30_000);

it.each([["another place"], ["the whole file"]])("says that the text is gone, and what was written goes on at %s", async next => {
  const { nexus, file } = await open(0, path => <Reader path={path} exact />);
  const press = await begin("@Agent Do they add up?");
  writeFileSync(file, "Something else\nentirely\nstands here\n");
  fireEvent.click(press);
  await screen.findByText(/^The text here changed or is gone\. Choose the place again/);
  expect(composer().value).toBe("@Agent Do they add up?");
  expect(nexus.rows("comment_threads")).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: next === "the whole file" ? "Comment on the whole file" : "Comment on line 3" }));
  await waitFor(() => expect(screen.queryByText(/^The text here changed/)).toBeNull());
  expect(composer().value).toBe("@Agent Do they add up?");
  fireEvent.click(screen.getByRole("button", { name: /^Send/ }));
  await drawn(2000);
  expect(send).toHaveBeenCalledTimes(1);
  expect(nexus.rows("comment_threads")).toHaveLength(1);
  if (next !== "the whole file") return;
  // It is about the file, so no new text takes its place away.
  writeFileSync(file, "New again\n");
  fireEvent.click(screen.getByRole("button", { name: "Read again" }));
  await drawn(1500);
  expect(nexus.rows("file_comment_anchors")).toMatchObject([{ start_line: 1, state: "placed" }]);
  expect(screen.queryByText("Outdated")).toBeNull();
  expect(screen.getByText("Whole file")).toBeTruthy();
}, 30_000);

it("keeps quote, line and comment of an open card together when lines come and go above it", async () => {
  const lines = "First entry\nSecond entry\nThird entry\n";
  const { file, nexus, view } = await open(0, path => <Reader path={path} exact line={2} />, lines);
  await write(2, "@Agent About the second");
  await drawn(1200);
  view.rerender(<Reader path={file} exact line={3} />);
  await write(3, "@Agent About the third");
  await drawn(1200);
  const card = () => document.querySelector<HTMLElement>("[data-picked]")!;
  const expectThird = (line: string) => {
    expect(card().textContent).toContain("About the third");
    expect(card().textContent).not.toContain("About the second");
    expect(card().querySelector(".lens-file-comment-panel-quote")!.textContent).toBe("Third entry");
    expect(card().querySelector(".lens-file-comment-panel-lines")!.textContent).toBe(line);
  };
  expectThird("L3");
  // A line above, then two, then none of them again.
  for (const [above, line] of [["New\n", "L4"], ["New\nNewer\n", "L5"], ["", "L3"]] as const) {
    writeFileSync(file, above + lines);
    fireEvent.click(screen.getByRole("button", { name: "Read again" }));
    await drawn(1500);
    expectThird(line);
  }
  expect(nexus.rows("comment_threads")).toHaveLength(2);
}, 30_000);

it.each([["first comment", false], ["reply", true]])("sends a %s once to the owner shown at the press when a file with another owner is shown at once", async (_what, reply) => {
  const { nexus, other, view } = await open(700, path => <Reader path={path} exact />, NOTES, { file: "Agent", other: "Colleague" });
  if (reply) {
    await write(3, "Do they add up?");
    await drawn(3500);
    send.mockClear();
  } else fireEvent.click(screen.getByRole("button", { name: "Comment on line 3" }));
  fireEvent.change((await screen.findAllByRole("textbox")).at(-1)!, { target: { value: "And now?" } });
  fireEvent.click(await screen.findByRole("button", { name: /^Send.* to Agent$/ }));
  view.rerender(<Reader path={other} exact />);
  await drawn(3500);
  expect(send.mock.calls.map(([{ agentId }]) => agentId)).toEqual(["agent"]);
  expect(nexus.rows("comment_entries").map(({ body }) => body)).toContain(reply ? "And now?" : "@Agent And now?");
}, 30_000);
