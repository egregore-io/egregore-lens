// @vitest-environment jsdom
// A comment and its answer as they pass through Nexus: every surface shows the words and the
// place by name, never the JSON, the command or an ID.
import { projectToolForLocalCache } from "./chatCacheProjection";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ToolCallChip } from "@/lib/types";
import { ToolCallGroupRow } from "@/ui/features/chat/rows/ToolCallGroupRow";
import { describeFile, howToAnswer, writeCommentMessage } from "@/threads/commentMessage";
import { entryMessage } from "@/threads/storage/envelope";
import type { CommentThread } from "@/runtime/types/comments";
import { ActionBoardCommentCard } from "./ActionBoardCommentCard";
import { readRelayedComment } from "./actionBoardRelay";
import { commentStep, stepOutcome } from "./commentStep";
import { elementOpener } from "./elementDiscussion";
import { recentDmMessages } from "./dmPreview";
import { inboxItemsFromRows, type InboxItem } from "./laneInbox";
import { LaneInbox, useLaneInboxState } from "./LaneInboxPanel";
import { formatFileDiscussionBadge, isFileDiscussion, parseTaskDiscussion, readableMessage, readableTurn } from "./messageThread";

const { openChatFileInRail } = vi.hoisted(() => ({ openChatFileInRail: vi.fn(() => true) }));
vi.mock("@/ui/workbench/routing/openChatFile", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/workbench/routing/openChatFile")>(), openChatFileInRail,
}));

function Inbox({ item, onOpen }: { item: InboxItem; onOpen: () => void }) {
  const { state, setState } = useLaneInboxState();
  const nothing = () => {};
  return (
    <LaneInbox owner="scout" items={[item]} state={state} setState={setState} onOpen={onOpen}
      reads={{ since: 0, anchor: null, read: new Set<string>(), dismissed: new Set<string>() }}
      onRead={nothing} onDismiss={nothing} onReply={nothing} onOpenLane={nothing} />
  );
}

const HUMAN = `h_${"ab".repeat(16)}`;
const THREAD = "c".repeat(32);
const FILE = `file_${"f".repeat(32)}`;
const ENTRY = "d".repeat(32);
const PATH = String.raw`C:\Users\Ada Reed\Documents\plan.md`;
const EARLIER = String.raw`C:\Users\Ada Reed\AppData\Lens\discussions\TH-7.txt`;
const NEVER = /[{}]|threadId|h_ab|Ada Reed|:5|second paragraph|shorter|Reply here|More:|thread history/;
const IDS = /h_[0-9a-f]{8}|a_[0-9a-f]{8}|c{12}|d{12}|threadId|entryId|address|TH-7|message-thread|payload|--stdin|lens-cmd|nexus dm/;

const thread = {
  id: THREAD, ref: "TH-7", subject_kind: "file", subject_key: FILE, subject_ref: null, project_id: "p",
  subject: { kind: "file", v: 1, fileId: FILE, path: PATH, startLine: 5, endLine: 7, quote: "The whole of the second paragraph" },
} as unknown as CommentThread;
/** Exactly what Lens sends to an agent. */
async function sent(words = "Make this **shorter**, please") {
  const store = { read: async () => ({ truncated: false, revision: 3, seq: 1, elapsedMs: 0, bootEpoch: "b", rows: [] }) };
  return entryMessage(store as never, { subject: "s", revision: 3, thread }, { address: "TH-7:002", body: words, number: 2 },
    { author: "Ada", describe: describeFile }).then(writeCommentMessage);
}
/** What an earlier Lens sent, as it still stands in a conversation. */
const former = (more: object = {}) => JSON.stringify({ type: "message-thread", source: "file-reader", payload: {
  id: "TH-7", type: "file", seq: 1, address: "TH-7:002", threadId: THREAD, entryId: ENTRY, at: PATH + ":5-7", content: "Make this **shorter**, please",
  quote: "The whole of the second paragraph", history: "Earlier messages, if you need more: " + EARLIER,
  reply: `@'\n<your reply>\n'@ | nexus.cmd dm ${HUMAN} --stdin`, ...more } });
const header = JSON.stringify({ type: "message-thread", source: "file-reader",
  payload: { id: "TH-7", type: "file", address: "TH-7:002", threadId: THREAD, entryId: ENTRY } });
const answer = `${header}\nDone, it is **half as long** now.\n\nAnything else?`;

beforeEach(() => { installLensRuntime(createTestRuntime()); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("reading the messages", () => {
  it("says of a person's comment only that it was made and where, now and as it was sent before", async () => {
    for (const body of [await sent(), former(), former({ newThing: { a: 1 } })]) {
      expect(parseTaskDiscussion(body)).toEqual({ fileKind: "file", threadRef: "TH-7", content: "Commented on plan.md", quiet: true, filePath: PATH, fileName: "plan.md" });
      expect(readableMessage(body)).toBe("Commented on plan.md");
      expect(readableMessage(body.replace(/\s+/g, " "))).toBe("Commented on plan.md");
      for (let end = PATH.length + 30; end < body.length; end += 7) expect(readableMessage(body.slice(0, end))).not.toMatch(NEVER);
    }
    // The answer names no file. The comment that passed here says which one it is.
    expect(parseTaskDiscussion(answer)).toMatchObject({ answer: true, fileName: "plan.md", content: expect.stringContaining("half as long") });
  });

  it("names what a plugin shows by its title, remembers it for the answer, and offers nothing that does not open", async () => {
    const body = 'Ada, on "A sketch", lens://project/p/sketch/a (TH-31):\n"Larger"\n' + howToAnswer("TH-31:001") + ". More: lens thread history TH-31";
    expect(parseTaskDiscussion(body)).toEqual({ fileKind: "element", threadRef: "TH-31", content: "Commented on A sketch", quiet: true,
      fileName: "A sketch", link: "lens://project/p/sketch/a" });
    const answered = parseTaskDiscussion("TH-31:001 Done")!;
    expect(answered).toMatchObject({ answer: true, content: "Done", fileKind: "element", fileName: "A sketch" });
    expect(readableMessage("TH-31:001 Done")).toBe("Done (on A sketch)");
    expect(elementOpener(answered)).toBeUndefined();
    parseTaskDiscussion(body.replace("sketch/a (", "commit/abcdef1 ("));
    expect(elementOpener(parseTaskDiscussion("TH-31:001 Done")!)).toBeTypeOf("function");
  });

  it("reads an answer that begins with the comment's address, and leaves other text alone", async () => {
    parseTaskDiscussion(await sent());
    for (const first of ["TH-7:002 ", "TH-7:002\n\n", "**TH-7:002**: ", "[TH-7:002] "]) {
      expect(parseTaskDiscussion(first + "Done, **all** of it.")).toMatchObject({ answer: true, content: "Done, **all** of it.", fileName: "plan.md" });
    }
    parseTaskDiscussion('Ada, on T-12 "Ship it", To do (TH-9):\n"When?"\nReply here. More: lens projects ticket show T-12');
    expect(parseTaskDiscussion("TH-9:001 On Monday.")).toEqual({ taskRef: "T-12", threadRef: "TH-9", content: "On Monday.", answer: true });
    expect(readableMessage(`${header} Done, it is half`)).toBe("Done, it is half (on plan.md)");
    for (let end = 45; end < answer.length; end += 5) expect(readableMessage(answer.slice(0, end))).not.toMatch(/[{}]|threadId/);
    for (const plain of ["Hello {there}", '{"type":"other"}', "", '{"a":1}\nTH-7', "See TH-7:002 there", "Ada, on it (TH-7)"]) expect(readableMessage(plain)).toBe(plain);
  });

  it("shows the words below a first line that an agent wrote wrongly", () => {
    expect(readableMessage(`${header.slice(0, -1)}\nDone.`)).toBe("Done. (on plan.md)");
    expect(readableMessage(header)).toBe("(no text) (on plan.md)");
  });

  it("reads the comments in what an agent was handed, whole or cut off", async () => {
    for (const body of [await sent("Not </nexus> yet"), former({ content: "Not </nexus> yet" })]) {
      const block = `<nexus from="Ada" kind="human" scope="dm" id="m_1">${body}</nexus>`;
      for (let end = 200; end < block.length; end += 9) expect(readableTurn(block.slice(0, end))).not.toMatch(NEVER);
    }
    const block = `<nexus from="Ada" kind="human" scope="dm" id="m_1">${await sent()}</nexus>`;
    expect(readableTurn(`<nexus-batch n="2">${block}\n<nexus from="bot" id="m_2">plain</nexus></nexus-batch>`))
      .toBe('Ada: Commented on plan.md\n<nexus from="bot" id="m_2">plain</nexus>');
    expect(readableTurn("Hello")).toBe("Hello");
  });

  it("names a file whose place nothing has said", () => {
    const message = parseTaskDiscussion(answer.replaceAll("TH-7", "TH-99"))!;
    expect(isFileDiscussion(message) && formatFileDiscussionBadge(message)).toMatchObject({ label: "a file", openLabel: "Open the comment" });
  });
});

describe("the agent's steps", () => {
  beforeEach(async () => { parseTaskDiscussion(await sent()); });
  const TEXT = "Done, it is **half as long** now.\n\nAnything else?";
  const escaped = header.replaceAll('"', '\\"');

  it.each<[string, string, Record<string, unknown>]>([
    ["Bash", "here-document", { command: `nexus dm ${HUMAN} --stdin <<'EOF'\n${header}\n${TEXT}\nEOF` }],
    ["PowerShell", "here-string", { command: `@'\r\n${header}\r\n${TEXT.replaceAll("\n", "\r\n")}\r\n'@ | nexus.cmd dm ${HUMAN} --stdin` }],
    ["shell", "list of words", { command: ["bash", "-lc", `cat <<EOF | nexus dm ${HUMAN} --stdin\n${header}\n${TEXT}\nEOF`] }],
    ["bash", "printf", { command: `printf '%s\\n%s\\n' '${header}' '${TEXT}' | nexus dm ${HUMAN} --stdin` }],
    ["exec_command", "escaped quotes", { cmd: `echo "${escaped}\\nDone, it is **half as long** now.\\n\\nAnything else?" | nexus dm ${HUMAN} --stdin` }],
    ["run_command", "input beside the command", { CommandLine: `nexus dm ${HUMAN} --stdin`, Input: `${header}\n${TEXT}` }],
    ["mcp__nexus-bus__dm", "tool of the bus", { to: HUMAN, message: `${header}\n${TEXT}` }],
  ])("%s with a %s reads as an answer", (name, _how, params) => {
    expect(commentStep(name, params, "sent")).toEqual({ title: "Answered your comment on plan.md", text: TEXT });
  });

  it("reads the command that Lens once told an agent on Windows to use, and the message it sends", () => {
    const text = "Réponse 日本\n\nOK\n'literal' \"quotes\" $HOME";
    const step = { title: "Answered your comment on plan.md", text };
    const filled = `@'\n${header}\n${text}\n'@ | nexus.cmd dm ${HUMAN} --stdin`;
    expect(commentStep("PowerShell", { command: filled }, "sent")).toEqual(step);
    expect(commentStep("PowerShell", { command: filled.replaceAll("\n", "\r\n") }, "sent")).toEqual(step);
    expect(commentStep("mcp__nexus-bus__dm", { to: HUMAN, message: `${header}\n${text}` }, "sent")).toEqual(step);
    expect(commentStep("Bash", { command: `nexus dm ${HUMAN} --stdin <<'EOF'\n${header}\n${text}\nEOF` }, "sent")).toEqual(step);
    const piped = `\ufeff${header}\r\n${text}\r\n`;
    expect(parseTaskDiscussion(piped)).toMatchObject({ answer: true, content: text });
    expect(readableMessage(piped)).toBe(`${text} (on plan.md)`);
  });

  it.each([
    [`lens-cmd thread reply 'TH-7:002' "It is \\"done\\" now"`, { title: "Answered your comment on plan.md", text: 'It is "done" now' }],
    [`lens-cmd --home '/data/my lens' thread reply T-12/TH-3:001:002 'It'"'"'s done'`, { title: "Answered your comment on T-12", text: "It's done" }],
    [`python3 -I /opt/lens_thread.py --home /data/lens reply D-4/TH-9 "Postgres"`, { title: "Answered your comment on D-4", text: "Postgres" }],
    ["lens-cmd thread history T-12/TH-3#1", { title: "Read the earlier messages on T-12", text: "" }],
    ["lens thread history TH-7", { title: "Read the earlier messages on plan.md", text: "" }],
    [`Get-Content "${EARLIER}"`, { title: "Read the earlier messages on plan.md", text: "" }],
    [`Get-Content answer.txt | nexus dm ${HUMAN} --stdin`, { title: "Sent you an answer", text: "" }],
  ])("reads %s", (command, step) => {
    expect(commentStep("Bash", { command }, "sent")).toEqual(step);
  });

  it("says answered only once Nexus has taken it", () => {
    const params = { command: `nexus dm ${HUMAN} --stdin <<'EOF'\n${header}\n${TEXT}\nEOF` };
    const title = (tool: Parameters<typeof stepOutcome>[0]) => commentStep("Bash", params, stepOutcome(tool))!.title;
    expect(title({ status: "running" })).toBe("Answering your comment on plan.md");
    expect(title({ status: "done", result: "m_" + "0a".repeat(16) + "\n" })).toBe("Answered your comment on plan.md");
    // From the cache its result is gone: what was proven stays proven, and nothing else becomes so.
    const kept = (result: string) => projectToolForLocalCache(projectToolForLocalCache(
      { id: "1", name: "Bash", status: "done", args: JSON.stringify(params), result }));
    expect(kept("nexus: command not found").result).toBe("");
    expect(title(kept("nexus: command not found"))).toBe("Wrote an answer to your comment on plan.md");
    expect(title(kept("m_" + "0a".repeat(16)))).toBe("Answered your comment on plan.md");
    expect(title({ status: "done", result: "nexus: command not found" })).toBe("Wrote an answer to your comment on plan.md");
    expect(title({ status: "error", result: "" })).toBe("Wrote an answer to your comment on plan.md");
    expect(stepOutcome({ status: "done", result: '{"id": "1", "ref": "T-12/TH-3#4"}' })).toBe("sent");
  });

  it("leaves a changed file a changed file, whatever is written into it", () => {
    const command = `@'\n${header}\n${TEXT}\n'@ | nexus dm ${HUMAN} --stdin`;
    for (const params of [{ path: "garden.txt", content: command }, { file_path: "garden.txt", old_string: "a", new_string: command },
      { args: JSON.stringify({ filePath: "garden.txt", content: command }) }]) {
      expect(commentStep("write", params, "sent")).toBeNull();
    }
  });

  it("leaves other steps alone", () => {
    for (const command of ["git log -3", "nexus dm scout hello", "grep -r TH-7 docs", `nexus post --thread x "see TH-7"`]) {
      expect(commentStep("Bash", { command }, "sent")).toBeNull();
    }
  });

  it("draws the words, in the group's line too, and never the command", () => {
    const step = commentStep("Bash", { command: `nexus dm ${HUMAN} --stdin <<'EOF'\n${header}\n${TEXT}\nEOF` }, "sent")!;
    const chip: ToolCallChip = { id: "1", kind: "tool_call", name: "comment", params: {}, words: step, status: "done", timestamp: 1 };
    const { container } = render(<ToolCallGroupRow calls={[chip]} open />);
    expect(container.textContent).toContain("Answered your comment on plan.md");
    expect(container.textContent).not.toMatch(IDS);
    expect(screen.queryByTestId("tool-row-raw-payload-btn")).toBeNull();
    cleanup();
    render(<ToolCallGroupRow calls={[{ ...chip, status: "error" }]} open />);
    expect(screen.getByText(/did not work/)).toBeTruthy();
  });
});

describe("the surfaces", () => {
  it("shows an arriving comment in the agent's inbox only as made on its place, with the way there", async () => {
    for (const body of [await sent(), former()]) {
      const [item] = inboxItemsFromRows([{
        key: "r", author: "ada", authorKind: "human", sessionId: "s", mine: true, when: 1,
        body: `<nexus from="Ada" kind="human" scope="dm" id="m_1">${body}</nexus>`,
      }] as never);
      expect(item!.body).toBe("Commented on plan.md");
      const onOpen = vi.fn();
      const { container } = render(<Inbox item={item!} onOpen={onOpen} />);
      fireEvent.click(screen.getByRole("button", { name: /^Inbox/i }));
      expect((await screen.findAllByText(/Commented on plan.md/)).length).toBeGreaterThan(0);
      expect(container.innerHTML.replaceAll("dompurify", "")).not.toMatch(/second paragraph|shorter|Reply here|thread history|:5-7|message-thread/);
      expect(container.textContent).not.toMatch(IDS);
      fireEvent.click(screen.getByRole("button", { name: "Open plan.md" }));
      expect(onOpen).toHaveBeenCalledWith(item);
      cleanup();
    }
  });

  it("shows the answer to the person as text with its place and the way there", async () => {
    await sent().then(parseTaskDiscussion);
    const { container } = render(<ActionBoardCommentCard comment={readRelayedComment(answer)!} author="scout" messageId="m_1" />);
    expect(container.querySelector(".nx-abc-title")?.textContent).toBe("Files · answer by scout on plan.md");
    await waitFor(() => expect(container.querySelector("strong")?.textContent).toBe("half as long"), { timeout: 5_000 });
    expect(container.textContent).not.toMatch(IDS);
    fireEvent.click(screen.getByRole("button", { name: "Open plan.md" }));
    expect(openChatFileInRail).toHaveBeenCalledWith(PATH, { commentThreadRef: "TH-7" });
  });

  it("keeps the preview of recent messages readable, also from a summary that was cut off", () => {
    const [cut, whole] = recentDmMessages([
      { messageId: "m1", from: "scout", when: 1, summary: `${header} Done, it is` },
      { messageId: "m2", from: "scout", when: 2, body: answer },
    ]);
    expect(cut!.comment).toMatchObject({ content: "Done, it is" });
    expect(whole!.comment).toMatchObject({ answer: true });
  });

  it("finds the file of an answer when nothing here has named it", async () => {
    const lookup = vi.fn(async () => ({ entry: null, thread: { id: THREAD, ref: "TH-55", subject_kind: "file", subject_key: "f", subject: { kind: "file", path: "/work/notes.md" } } }));
    installLensRuntime(createTestRuntime({ comments: { lookup } } as never));
    const { container } = render(<ActionBoardCommentCard comment={readRelayedComment(answer.replaceAll("TH-7", "TH-55"))!} author="scout" />);
    await waitFor(() => expect(container.querySelector(".nx-abc-title")?.textContent).toBe("Files · answer by scout on notes.md"));
    fireEvent.click(screen.getByRole("button", { name: "Open notes.md" }));
    expect(openChatFileInRail).toHaveBeenCalledWith("/work/notes.md", { commentThreadRef: "TH-55" });
  });

  it("says in words why an answer could not be placed, and takes it back once it is", async () => {
    let reasons: Record<string, string> = { m_1: "discussion_unavailable" };
    let changed = () => {};
    installLensRuntime(createTestRuntime({ comments: {
      unplacedAnswers: async () => reasons, subscribeChanges: (listener: () => void) => { changed = listener; return () => {}; },
    } } as never));
    const { container } = render(<ActionBoardCommentCard comment={readRelayedComment(answer)!} author="scout" messageId="m_1" />);
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "The discussion it answers is not there any more, so it is only shown here.");
    expect(container.textContent).not.toMatch(IDS);
    reasons = {};
    changed();
    await waitFor(() => expect(within(container).queryByRole("status")).toBeNull());
  });
});
