// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatStreamRow, ToolCallChip } from "@/lib/types";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { LensChatViewModel } from "../lens-copilot/adapters/chatContractAdapter";
import { LensMessageView } from "../lens-copilot/components/LensMessageView";
import { AssistantTextPreview } from "../AssistantTextPreview";
import { ChatRowRevealContext, createChatRowReveal } from "../lens-copilot/revealChatRow";
import { Step } from "./Steps";
import { ChatRowActionsContext, INERT_CHAT_ROW_ACTIONS } from "../quotes/chatReplies";

const openFile = vi.hoisted(() => vi.fn(() => true));
vi.mock("@/ui/workbench/routing/openChatFile", async (original) => ({ ...(await original<object>()), openChatFileInRail: openFile }));

let clock = 1_000_000;
const message = (id: string, role: string, content: string, extra = {}) =>
  ({ id, kind: "message", role, content, timestamp: (clock += 2000), metadata: { markdownSettled: true }, ...extra }) as ChatStreamRow;
const me = (id: string, content = id, extra = {}) => message(id, "user", content, extra);
const say = (id: string, content = id, extra = {}) => message(id, "assistant", content, extra);
const call = (id: string, name: string, params: Record<string, unknown>, result?: unknown, extra: Partial<ToolCallChip> = {}): ToolCallChip =>
  ({ id, kind: "tool_call", name, params, result, status: "done", timestamp: (clock += 2000), ...extra });
const did = (...calls: ToolCallChip[]) => ({ id: `group-${calls[0]!.id}`, kind: "tool_call_group", calls }) as ChatStreamRow;

const WORK = [
  me("question"),
  say("on-the-way", "I look first."),
  did(call("read", "Read", { file_path: "/work/src/rail.css" }, "a\nb\nc"), call("edit", "Edit", { file_path: "/work/src/rail.css", old_string: "x\ny", new_string: "x\nz\nw" }, "ok")),
  say("thought", "It must come from the rail.", { renderKind: "provider_reasoning" }),
  did(call("run", "Bash", { command: "npm test" }, "81 passed\nall good")),
  say("answer", "It is **done**.", { metadata: { markdownSettled: true, turnEnded: true } }),
];

const reveal = createChatRowReveal();
function view(rows: ChatStreamRow[], inFlight = false) {
  const model = {
    ready: true, chatId: "chat", sessionId: "session", rows, inFlight, messages: rows.filter((row) => row.kind === "message"),
    toolCalls: [], bootError: null, suggestions: [], canBranch: true, canRewind: false, listRewindSnapshots: async () => [], branchFromMessage: vi.fn(),
  } as unknown as LensChatViewModel;
  return (
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <ChatRowRevealContext.Provider value={reveal}>
        <ChatRowActionsContext.Provider value={{ ...INERT_CHAT_ROW_ACTIONS, messageAction: "quote", quoteRow: vi.fn() } as never}>
          <LensMessageView viewModel={model} />
        </ChatRowActionsContext.Provider>
      </ChatRowRevealContext.Provider>
    </LensRuntimeProvider>
  );
}
const root = document.documentElement;
function wear(theme: "quiet" | "classic", detail: "sleek" | "detailed") {
  root.dataset.lensLayout = theme;
  root.dataset.chatDetail = detail;
}
const line = () => document.querySelector<HTMLButtonElement>("[data-chat-fold]")!;

beforeEach(() => {
  openFile.mockClear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (text: string) => text });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const name of ["lensTheme", "chatDetail", "lensPhone", "lensMobile"]) delete root.dataset[name];
});

describe("which chat is drawn", () => {
  it("is today's in every other theme and on the phone", () => {
    for (const phone of [false, true]) {
      wear(phone ? "quiet" : "classic", "sleek");
      if (phone) for (const name of ["data-lens-mobile", "data-lens-phone"]) root.setAttribute(name, "");
      const { container } = render(view(WORK));
      expect(container.querySelector(".lens-chat-version")).toBeNull();
      expect(container.querySelectorAll(".lens-tool-group")).toHaveLength(2);
      cleanup();
    }
  });
  it("changes at once with the setting", async () => {
    wear("quiet", "sleek");
    const { container } = render(view(WORK));
    expect(container.querySelector("[data-chat-version=sleek]")).toBeTruthy();
    root.dataset.chatDetail = "detailed";
    await waitFor(() => expect(container.querySelector("[data-chat-version=detailed]")).toBeTruthy());
    expect(container.querySelector("[data-chat-version=sleek]")).toBeNull();
  });
});

describe("Sleek", () => {
  beforeEach(() => wear("quiet", "sleek"));

  it("tells the work in one line that opens into plain rows", async () => {
    render(view(WORK));
    expect(line().textContent).toContain("Changed 1 file, ran 1 command");
    await screen.findByText("I look first.");
    fireEvent.click(line());
    const steps = within(document.querySelector<HTMLElement>(".lens-chat-steps")!);
    expect(steps.queryByText("I look first.")).toBeNull();
    await steps.findByText("It must come from the rail.");
    expect(steps.getAllByRole("listitem").map((row) => row.dataset.kind)).toEqual(["read", "edit", "thought", "shell"]);
    expect(steps.getByText("3 lines")).toBeTruthy();
    // The picture in front says what kind of tool it was.
    expect(steps.queryByText("shell")).toBeNull();
    // No output, and nothing more to open: only the file it names.
    expect(document.body.textContent).not.toContain("81 passed");
    expect([...document.querySelectorAll<HTMLElement>(".lens-chat-step-row button, button.lens-chat-step-row")].map((button) => button.title))
      .toEqual(["Open /work/src/rail.css", "Open /work/src/rail.css"]);
    fireEvent.click(steps.getAllByTitle("Open /work/src/rail.css")[0]!);
    expect(openFile).toHaveBeenCalledWith("/work/src/rail.css");
  });
  it("offers what came of the work under the answer", () => {
    render(view(WORK));
    fireEvent.click(screen.getByRole("button", { name: /rail\.css.*\+2.*−1/ }));
    expect(openFile).toHaveBeenCalledWith("/work/src/rail.css");
  });
  it("gives a picture that was made its own button beside the changed files", () => {
    render(view([me("q"), did(call("edit", "Edit", { file_path: "/work/a.css", old_string: "a", new_string: "b" }, "ok"), call("pic", "Write", { file_path: "/work/shots/rail.png" }, "ok")), say("a")]));
    expect([...document.querySelectorAll(".lens-chat-made > button")].map((button) => button.textContent)).toEqual(["a.css+1 −1", "rail.png"]);
    expect(line().textContent).toContain("Changed 1 file, made 1 picture");
    fireEvent.click(screen.getByRole("button", { name: "rail.png" }));
    expect(openFile).toHaveBeenCalledWith("/work/shots/rail.png");
  });
  it("keeps a failure in sight, with its reason where the turn ends on it", () => {
    const failed = did(call("ok", "Read", { path: "/a" }, "x"), call("bad", "Bash", { command: "npm test" }, "1 failed\nrail keeps its place", { status: "error" }));
    render(view([me("q"), failed]));
    expect(line().textContent).toContain("1 failed");
    expect(document.querySelector("[data-result]")!.textContent).toContain("rail keeps its place");
    cleanup();
    render(view([me("q"), failed, say("a")]));
    expect(line().textContent).toContain("1 failed");
    expect(document.querySelector("[data-result]")).toBeNull();
  });
  it("says what the agent is doing", () => {
    const { container } = render(view([me("q"), did(call("r", "Read", { path: "/work/a.ts" }, undefined, { status: "running" }))], true));
    expect(container.querySelector("[data-live]")!.textContent).toBe("Reading a.ts");
  });
  it("only changes the words of the line when the next step comes", async () => {
    const at = (...calls: ToolCallChip[]) => view([me("question"), did(...calls)], true);
    const first = call("one", "Read", { file_path: "/work/a.ts" });
    const { rerender } = render(at({ ...first, status: "running" }));
    const words = document.querySelector("[data-live]")!;
    rerender(at(first, call("two", "Read", { file_path: "/work/b.ts" }, undefined, { status: "running" })));
    await waitFor(() => expect(document.querySelector("[data-live]")!.textContent).toBe("Reading b.ts"));
    expect(document.querySelector("[data-live]")).toBe(words);
  });
  it("opens the line for a row that something leads to, and names its rows for the face in the margin", async () => {
    render(view(WORK));
    expect(document.querySelector<HTMLElement>("[data-chat-row-ids]")!.dataset.chatRowIds).toBe("thought");
    act(() => reveal.reveal("thought"));
    await waitFor(() => expect(document.querySelector('[data-chat-row-id="thought"]')).toBeTruthy());
  });
  it("leaves the words where they are when a step follows them", async () => {
    const before = [me("q"), did(call("a", "Read", { path: "/a" }, "x")), say("words", "Now the second file.")];
    const { rerender } = render(view(before.slice(0, 1), true));
    rerender(view(before, true));
    await screen.findByText("Now the second file.");
    const words = document.querySelector<HTMLElement>('[data-chat-row-id="words"]')!;
    rerender(view([...before, did(call("b", "Read", { path: "/b" }, undefined, { status: "running" }))], true));
    await waitFor(() => expect(document.querySelector("[data-live]")!.textContent).toBe("Reading b"));
    expect(document.querySelector('[data-chat-row-id="words"]')).toBe(words);
  });
});

it("what came of a step is there at once, not after a tick", () => {
  const waits: number[] = [];
  Element.prototype.animate = ((_frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    waits.push(timing.delay ?? 0);
    return { cancel() {} };
  }) as unknown as typeof Element.prototype.animate;
  try {
    const { rerender } = render(<ol><Step chip={call("run", "Bash", { command: "npm test" }, undefined, { status: "running" })} /></ol>);
    rerender(<ol><Step chip={call("run", "Bash", { command: "npm test" }, "ok", { durationMs: 5000 })} /></ol>);
    expect(screen.queryByText("running")).toBeNull();
    expect(waits).toEqual([0]);
  } finally {
    Reflect.deleteProperty(Element.prototype, "animate");
  }
});

describe("Detailed", () => {
  beforeEach(() => wear("quiet", "detailed"));

  it("tells the course as it happened, and each step opens to what came back", async () => {
    render(view(WORK));
    await screen.findByText("I look first.");
    const lines = screen.getAllByRole("button", { expanded: false }).filter((button) => "chatFold" in button.dataset);
    expect(lines.map((one) => one.querySelector(".lens-chat-work-words")!.textContent)).toEqual(["Read 1 file, changed 1 file, ran 1 command"]);
    fireEvent.click(lines[0]!);
    await screen.findByText("It must come from the rail.");
    fireEvent.click(screen.getByRole("button", { name: /npm test/ }));
    expect(document.querySelector(".lens-chat-output-text")!.textContent).toBe("81 passed\nall good");
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(document.querySelector(".lens-chat-output")!.textContent).toContain('"command": "npm test"');
  });
  it("opens and closes everything in a run of steps, with real output", () => {
    render(view(WORK));
    fireEvent.click(screen.getAllByRole("button", { name: "Expand all" })[0]!);
    const outputs = [...document.querySelectorAll(".lens-chat-output-text")].map((one) => one.textContent);
    expect(outputs).toEqual(["a\nb\nc", "- y\n+ z\n+ w\n", "81 passed\nall good"]);
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(document.querySelector(".lens-chat-output-text")).toBeNull();
  });
  it("shows a failed command's own words, and a request that could not be read", () => {
    render(view([me("q"), did(call("bad", "Bash", { command: "npm test" }, "1 failed: rail", { status: "error" }), call("odd", "Fetch", {}, "x", { rawArgs: '{"url": broken' }))]));
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    const [bad, odd] = [...document.querySelectorAll(".lens-chat-output-text")].map((one) => one.textContent);
    expect(bad).toBe("1 failed: rail");
    expect(odd).toContain('{"url": broken');
  });
  it("has the buttons of the messages", () => {
    render(view(WORK));
    expect(screen.getAllByRole("button", { name: "Copy message" })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: "Quote message" })).toHaveLength(3);
  });
});

describe.each(["sleek", "detailed"] as const)("tags in %s", (detail) => {
  beforeEach(() => wear("quiet", detail));

  it("are drawn, and the text they came from can be opened", async () => {
    render(view([me("q"), say("a", 'Before.\n\n<plan step="2">\nMove the rail.\n</plan>\n\nAfter.')]));
    const card = (await screen.findByText("plan")).closest("section")!;
    expect(card.textContent).toContain("step 2");
    await within(card).findByText("Move the rail.");
    fireEvent.click(within(card).getByRole("button", { name: "Raw" }));
    expect(card.querySelector("pre")!.textContent).toBe('<plan step="2">\nMove the rail.\n</plan>');
  });
  it("never swallow anything when they are broken, unknown, in code or typed by a person", async () => {
    const texts = ["See <internal_thought>half", "An <odd a=\"1\"/> one", "Cut <foo a=", "`<notification>x</notification>` stays", "<!-- note --> kept", "x <script>alert(1)</script> y"];
    const { container } = render(view([me("typed", "<notification>mine</notification>"), ...texts.flatMap((text, index) => [me(`q${index}`), say(`a${index}`, text, { metadata: {} })])]));
    await waitFor(() => expect(container.querySelector("[data-markdown-pending]")).toBeNull());
    expect(container.querySelector('[data-chat-row-id="typed"]')!.textContent).toContain("<notification>mine</notification>");
    texts.forEach((text, index) => {
      expect(container.querySelector(`[data-chat-row-id="a${index}"]`)!.textContent).toContain(text.replaceAll("`", ""));
    });
    expect(container.querySelector("script, .lens-chat-tag")).toBeNull();
  });
  it("leave a message that is drawn from a part of what came its source", () => {
    render(view([me("q", "mine", { metadata: { sourceText: "<pasted_content>mine</pasted_content>" } })]));
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByText("<pasted_content>mine</pasted_content>")).toBeTruthy();
  });
});

describe.each([["classic", "sleek"], ["quiet", "sleek"], ["quiet", "detailed"]] as const)("the order on the screen in %s, %s", (theme, detail) => {
  const now = (row: ChatStreamRow) => ({ ...row, timestamp: Date.now() + 5 }) as ChatStreamRow;
  const growing = (rows: ChatStreamRow[], text: string | null, id = "words") =>
    <AssistantTextPreview.Provider value={text ? { chatId: "chat", id, text } : null}>{view(rows, true)}</AssistantTextPreview.Provider>;
  const order = () => [...document.querySelectorAll<HTMLElement>("[data-chat-row-id], [data-assistant-preview]")]
    .map((node) => node.dataset.chatRowId ?? "preview").filter((id, index, all) => all.indexOf(id) === index);

  it("keeps a message that comes while an answer grows under that answer, before and after it is saved", async () => {
    wear(theme, detail);
    const before = [me("question"), say("first")];
    const { rerender } = render(growing(before, "It grows"));
    await waitFor(() => expect(order()).toEqual(["question", "first", "preview"]));
    const late = now(me("late"));
    rerender(growing([...before, late], "It grows"));
    await waitFor(() => expect(order()).toEqual(["question", "first", "preview", "late"]));
    rerender(growing([...before, now(me("late-with-its-saved-id"))], "It grows on"));
    await waitFor(() => expect(order()).toEqual(["question", "first", "preview", "late-with-its-saved-id"]));
    // The saved answer begins without words; they stay where they were.
    rerender(growing([...before, say("answer", ""), late], "It grows on"));
    await waitFor(() => expect(order()).toEqual(["question", "first", "preview", "late"]));
    rerender(growing([...before, say("answer", "It grows on and ends"), late], null));
    await waitFor(() => expect(order()).toEqual(["question", "first", "answer", "late"]));
    // The next answer is one to the later message.
    rerender(growing([...before, say("answer", "It grows on and ends"), late], "Next", "more words"));
    await waitFor(() => expect(order()).toEqual(["question", "first", "answer", "late", "preview"]));
  });
  it("does not take a message that only got another id for a new one", async () => {
    wear(theme, detail);
    const { rerender } = render(growing([me("sent")], "It grows"));
    await waitFor(() => expect(order()).toEqual(["sent", "preview"]));
    rerender(growing([me("saved")], "It grows on"));
    await waitFor(() => expect(order()).toEqual(["saved", "preview"]));
  });
});
