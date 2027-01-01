// @vitest-environment jsdom
// Reference chips and their peek (approved reference-styles
// mock-ups, direction A): each kind and state draws its chip; every prefix
// form parses (!T-n / T-n, !D-n / D-n, &name / #name, @name, full paths);
// nothing that is not a reference becomes one; a reference in backticks is
// its chip, inside a longer code span it is marked in place; a streamed
// message never flickers its chips; nothing from a title, description,
// message or path can inject markup; peeks load lazily after the delay, are
// cached, are cancelled when left early, and are reachable by keyboard.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import {
  registerScopedReferenceKind,
  resolveScopedName,
  scanReferences,
  type ReferencePeekData,
  type ScopedReferenceEntry,
} from "../references";
import { FileChip } from "./kindChips";
import {
  acquireReferenceData,
  REFERENCE_MAX_CONCURRENT_LOADS,
  referenceLoadQueueStats,
  resetReferenceDataForTests,
} from "./referenceData";

const opened = vi.hoisted(() => ({ files: [] as string[] }));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: (path: string) => { opened.files.push(path); },
}));

type Task = Record<string, unknown>;
const task = (over: Task = {}): Task => ({
  id: "task-242",
  ref: "T-242",
  title: "Message to an agy agent refused",
  description: "**Now:** PASSED by peer.\n- r5 packaged\n- real timings",
  status: "in_review",
  assignee: { type: "profile", id: "navigator" },
  project: "Nexus",
  egregoreProjectId: "",
  updatedAt: Date.now() - 7 * 60_000,
  ...over,
});

const decision = (over: Task = {}): Task => ({
  id: "dec-45",
  ref: "D-45",
  project_id: "p1",
  title: "A builder's report inside an agent's lane?",
  context: "Card T-244 (agent session lane).",
  options: [{ key: "a", label: "Yes, as a quiet row", description: "" }, { key: "b", label: "No", description: "" }],
  recommended_key: "a",
  state: "decided",
  asked_by: { type: "agent", id: "triage", label: "triage" },
  answer: { option_label: "Yes, as a quiet row", option_key: "a", text: null, note: "have the pm make the report", by: { type: "user", id: "host", label: "Host" } },
  created_at: Date.now() - 3_600_000,
  decided_at: Date.now() - 3_600_000,
  ...over,
});

let records: Record<string, Task | Error> = {};
type FileReply = { contents: string; size_bytes: number } | Error;
let files: Record<string, FileReply> = {};

const makeLookup = () => vi.fn(async (ref: string): Promise<unknown> => {
  const found = records[ref];
  if (!found || found instanceof Error) throw found ?? new Error("reference not found");
  return ref.startsWith("T-") ? { ref, kind: "task", task: found } : { ref, kind: "decision", decision: found };
});
const makeRead = () => vi.fn(async (path: string, _cwd?: string | null, maxBytes?: number | null): Promise<unknown> => {
  const reply = files[path];
  if (!reply) throw new Error(`No file at ${path}`);
  if (reply instanceof Error) throw reply;
  const text = maxBytes != null ? reply.contents.slice(0, maxBytes) : reply.contents;
  return { path, automatic_preview: true, contents: text, lines: text.split("\n").length, tokens: 0, size_bytes: reply.size_bytes, binary: false };
});
let lookupRef = makeLookup();
let readFile = makeRead();

const disposers: Array<() => void> = [];

beforeEach(() => {
  resetReferenceDataForTests();
  opened.files.length = 0;
  records = { "T-242": task(), "D-45": decision() };
  files = {};
  lookupRef = makeLookup();
  readFile = makeRead();
  installLensRuntime(createTestRuntime({
    projects: {
      lookupRef: (ref: string) => lookupRef(ref),
    },
    comments: { listThreads: async () => ({ threads: [], threads_before: null, last_sent: null }) },
    workspace: { getUserHomePath: async () => "/home/u", readFile: (path: string, cwd?: string | null, max?: number | null) => readFile(path, cwd, max) },
  } as never));
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const chips = (root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(".lens-refchip")];
const chip = (kind: string, root: ParentNode = document) => root.querySelector<HTMLElement>(`.lens-refchip--${kind}`)!;
// What a chip shows: its label, or a file's head and tail (it shortens in the middle).
const shown = (element: Element) => {
  const label = element.querySelector(".lens-refchip-label");
  return label?.getAttribute("data-label") ?? [...(label?.querySelectorAll(".lens-refchip-head, .lens-refchip-tail") ?? [])].map((part) => part.getAttribute("data-label")).join("");
};

function hover(element: Element) {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
}
function leave(element: Element) {
  fireEvent.pointerLeave(element, { pointerType: "mouse" });
}
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

// A Nexus-like plugin's agent, channel and message kinds, with their peeks.
const GATEWAY = { gateway: "http://g" };
function nexusKinds(peeks: Partial<Record<"agent" | "channel" | "message", (token: string, entry: ScopedReferenceEntry, signal: AbortSignal) => ReferencePeekData | Promise<ReferencePeekData | null> | null>> = {}) {
  const open = vi.fn(() => true);
  const kinds = [
    { id: "test.nexus/agent", grammar: { type: "sigil-name", sigil: "@" } as const, names: { navigator: "a_navigator", peer: "a_peer" }, peek: peeks.agent },
    { id: "test.nexus/channel", grammar: { type: "sigil-name", sigil: "#" } as const, names: { Nexus: "g\n#Nexus" }, peek: peeks.channel },
    { id: "test.nexus/message", grammar: { type: "prefixed-hex", prefix: "m_" } as const, names: { ["ab".repeat(8)]: "m_" + "ab".repeat(8) }, peek: peeks.message },
  ];
  for (const kind of kinds) {
    disposers.push(registerScopedReferenceKind({
      id: kind.id,
      grammar: kind.grammar,
      provider: {
        index: (scope) => (scope.gateway === GATEWAY.gateway ? new Map(Object.entries(kind.names).map(([token, id]) => [token, { id, label: token }])) : null),
        confirm: (token) => ({ target: token }),
        ...(kind.peek ? { peek: (token: string, entry: ScopedReferenceEntry, _scope: unknown, signal: AbortSignal) => kind.peek!(token, entry, signal) } : {}),
      },
      open,
    }));
  }
  return open;
}
const Scoped = ({ children }: { children: ReactNode }) => <ReferenceScope value={GATEWAY}>{children}</ReferenceScope>;

describe("every prefix form parses; nothing else does", () => {
  it("tickets and decisions with or without !, the value never carries it", () => {
    const found = scanReferences("!T-156 and T-156, !D-12 and D-12.").map((span) => [span.ref.kind, span.ref.text, span.ref.value]);
    expect(found).toEqual([
      ["ticket", "!T-156", "T-156"], ["ticket", "T-156", "T-156"],
      ["decision", "!D-12", "D-12"], ["decision", "D-12", "D-12"],
    ]);
  });

  it("channels with # and legacy &, agents with @ (a plugin's kinds, only what its owner knows here)", async () => {
    nexusKinds();
    render(<Scoped><ReferenceText text="plan in &Nexus (was #Nexus), ask @navigator; not &Other or @nobody" /></Scoped>);
    const drawn = chips().map((element) => [element.dataset.chip, element.querySelector(".lens-refchip-written")?.textContent, shown(element)]);
    expect(drawn).toEqual([["channel", "&Nexus", "Nexus"], ["channel", "#Nexus", "Nexus"], ["agent", "@navigator", "navigator"]]);
    // Both legacy &Nexus and #Nexus render the Lucide Hash SVG mark (zero & glyphs) while keeping written text.
    const channelChips = chips().filter((element) => element.dataset.chip === "channel");
    expect(channelChips).toHaveLength(2);
    for (const channelChip of channelChips) {
      expect(channelChip.querySelector(".lens-refchip-mark svg.lens-refchip-icon")).not.toBeNull();
      expect(channelChip.querySelector(".lens-refchip-amp")).toBeNull();
    }
    expect(channelChips[0].querySelector(".lens-refchip-written")?.textContent).toBe("&Nexus");
    expect(channelChips[1].querySelector(".lens-refchip-written")?.textContent).toBe("#Nexus");
  });

  it("formats newly created channel references with # (not &)", () => {
    nexusKinds();
    const resolved = resolveScopedName("channel", "Nexus", GATEWAY);
    expect(resolved?.reference).toEqual({ kind: "test.nexus/channel", text: "#Nexus", value: "Nexus" });
  });

  it("no false positives: words, paths, versions, hex ids, entities and ampersands", async () => {
    nexusKinds();
    const text = "T-shirt a/b src/T-4/x v1.2.3 1.0.0-T-2 f483b093 c8b81b14 T-0 !T-0 xT-3 T-1.md R&D a & b &amp; &&Nexus x&Nexus mail@navigator.dev C#Nexus";
    render(<Scoped><ReferenceText text={text} /></Scoped>);
    expect(chips()).toEqual([]);
    expect(scanReferences(text)).toEqual([]);
  });
});

describe("each kind and state draws its chip", () => {
  it("a ticket: the board's ring, the number; done dimmed, cancelled struck, unknown dashed", async () => {
    records["T-244"] = task({ id: "task-244", ref: "T-244", status: "done" });
    records["T-243"] = task({ id: "task-243", ref: "T-243", status: "cancelled" });
    render(<ReferenceText text="!T-242, T-244, T-243 and T-999" />);
    await waitFor(() => expect(chips().map((element) => element.dataset.chipState)).toEqual(["ready", "done", "cancelled", "missing"]));
    const [review, done, cancelled, missing] = chips();
    expect(review.classList.contains("lens-refchip--ticket")).toBe(true);
    expect(review.querySelector(".lens-refchip-written")?.textContent).toBe("!T-242");
    expect(shown(review)).toBe("T-242");
    expect(review.querySelector("svg.lens-board-status-ring")).not.toBeNull();
    expect(review.getAttribute("aria-description")).toBe("In Review");
    expect(done.classList.contains("is-done")).toBe(true);
    expect(cancelled.classList.contains("is-cancelled")).toBe(true);
    expect(missing.classList.contains("is-missing")).toBe(true);
    expect(lookupRef).toHaveBeenCalledTimes(4);
  });

  it("a decision: the pink diamond; withdrawn struck; unknown dashed", async () => {
    records["D-12"] = decision({ id: "dec-12", ref: "D-12", state: "withdrawn", answer: null });
    render(<ReferenceText text="D-45, !D-12 and D-99" />);
    await waitFor(() => expect(chips().map((element) => element.dataset.chipState)).toEqual(["ready", "withdrawn", "missing"]));
    expect(chips().every((element) => element.dataset.chip === "decision")).toBe(true);
    expect(chips()[1].querySelector(".lens-refchip-written")?.textContent).toBe("!D-12");
  });

  it("a file: its telling folder and name, the line; a missing file dashed; an image its own mark", async () => {
    files["/home/u/nexus/core/crates/nexus-pty/src/tmux.rs"] = { contents: "fn main() {}\n", size_bytes: 52_000 };
    files["/home/u/shots/today.jpg"] = { contents: "", size_bytes: 140_000 };
    render(<StreamdownMarkdown content={"The check is in /home/u/nexus/core/crates/nexus-pty/src/tmux.rs:104, gone /home/u/nexus/draft_check.rs, shot /home/u/shots/today.jpg."} />);
    await waitFor(() => expect(chips().map((element) => element.dataset.chipState)).toEqual(["ready", "missing", "ready"]));
    const [code, missing, image] = chips();
    expect(shown(code)).toBe("nexus-pty/tmux.rs");
    expect(code.querySelector(".lens-refchip-suffix")?.getAttribute("data-label")).toBe(":104");
    expect(code.textContent).toBe("/home/u/nexus/core/crates/nexus-pty/src/tmux.rs:104");
    expect(missing.classList.contains("is-missing")).toBe(true);
    expect(shown(image)).toBe("shots/today.jpg");
    // Rendering a chip asks only for metadata.
    expect(readFile.mock.calls.every((call) => call[2] === 0)).toBe(true);
    fireEvent.click(code);
    expect(opened.files).toEqual(["/home/u/nexus/core/crates/nexus-pty/src/tmux.rs"]);
  });

  it("an agent, a channel and a Nexus message are their own chips; a web link stays a link", async () => {
    nexusKinds();
    render(<Scoped><StreamdownMarkdown content={`@navigator posted in &Nexus (m_${"ab".repeat(8)}); docs https://docs.rs/vt100`} /></Scoped>);
    await settle();
    expect(chips().map((element) => element.dataset.chip)).toEqual(["agent", "channel", "link"]);
    expect(chip("agent").querySelector("svg")).not.toBeNull();
    expect(shown(chip("link"))).toBe("m_abababab");
    const web = screen.getByRole("link", { name: "https://docs.rs/vt100" });
    expect(web.classList.contains("lens-refchip")).toBe(false);
  });
});

describe("in inline code", () => {
  it("a span that is one reference IS the chip; inside a longer span the reference is marked in place, still code", async () => {
    nexusKinds();
    render(<Scoped><StreamdownMarkdown content={"Whole: `!T-242`, `#Nexus`, `@navigator`. Longer: `nexus post &Nexus \"T-242 r4 is with @peer\"`\n\nEND"} /></Scoped>);
    await screen.findByText(/END/);
    await settle();
    const whole = chips().filter((element) => !element.closest("code"));
    const inside = chips().filter((element) => element.closest("code"));
    expect(whole.map((element) => element.dataset.chip)).toEqual(["ticket", "channel", "agent"]);
    for (const element of whole) expect(element.querySelector("code")).toBeNull();
    expect(inside.map((element) => element.textContent)).toEqual(["&Nexus", "T-242", "@peer"]);
    expect(inside[0].closest("code")?.textContent).toBe("nexus post &Nexus \"T-242 r4 is with @peer\"");
  });
});

describe("shared typed document chips", () => {
  it("draws typed paths in chat while preserving the authored text and file identity", () => {
    render(<StreamdownMarkdown content="Read [the design](/home/u/specs/a.md) and /home/u/repro.md" />);
    expect(chips().map(el => el.dataset.documentKind)).toEqual(["spec", "repro"]);
    expect(chips()[0].textContent).toBe("the design");
    expect(chips()[0].getAttribute("data-chip")).toBe("file");
    expect(chips()[0].getAttribute("href")).toBe("/home/u/specs/a.md");
  });

  it.each(["PASS", "HOLD"] as const)("uses the recorded %s verdict, reviewer and round", verdict => {
    const path = "/tmp/notes.md";
    render(<FileChip path={path} written={path} documentKind="review" verdict={verdict} round={2} reviewer="@tester" />);
    expect(shown(chip("file"))).toBe(`${verdict} · R2 · @tester`);
    expect(chip("file").dataset.verdict).toBe(verdict);
    expect(chip("file").textContent).toBe(path);
  });
});

describe("streaming does not flicker", () => {
  it("once a chip has its data, later renders of the lengthening message draw it ready at once, read once", async () => {
    const full = "Ready to launch !T-242 r4 Builder the moment D-45 clears; plan in /home/u/proj/plan.md and more words follow here.";
    files["/home/u/proj/plan.md"] = { contents: "# Plan", size_bytes: 10 };
    const view = render(<StreamdownMarkdown content={full.slice(0, 40)} mode="streaming" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    const states: string[] = [];
    for (let end = 41; end <= full.length; end += 3) {
      view.rerender(<StreamdownMarkdown content={full.slice(0, end)} mode="streaming" />);
      // Synchronously after each render: never back to loading, never gone.
      states.push(chip("ticket").dataset.chipState ?? "gone");
      if (end > 70) await settle();
    }
    expect(new Set(states)).toEqual(new Set(["ready"]));
    expect(lookupRef.mock.calls.filter((call) => call[0] === "T-242")).toHaveLength(1);
  });
});

describe("injection safety", () => {
  it("a title, description, decision text, message and path can never become markup", async () => {
    const evil = `<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>`;
    records["T-242"] = task({ title: evil, description: `Now: ${evil}\n\n[x](javascript:alert(1))`, assignee: { type: "profile", id: evil } });
    records["D-45"] = decision({ title: evil, context: evil, answer: { option_label: evil, note: evil, by: { type: "user", label: evil } } });
    nexusKinds({ message: () => ({ type: "message", from: evil, where: evil, text: evil }) });
    const path = `/home/u/proj/"><img src=x onerror=alert(1)>.md`;
    files[path] = { contents: evil, size_bytes: 10 };
    render(<Scoped><ReferenceText text={`T-242 D-45 m_${"ab".repeat(8)} ${path}`} /></Scoped>);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    for (const element of chips()) {
      hover(element);
      await screen.findByRole(["ticket", "decision"].includes(element.dataset.chip ?? "") ? "dialog" : "tooltip", {}, { timeout: 2000 });
      await waitFor(() => expect(document.querySelector(".lens-peek .lens-peek-loading")).toBeNull());
      leave(element);
      fireEvent.keyDown(document, { key: "Escape" });
      await wait(200);
    }
    expect(document.querySelectorAll("img[onerror], script, a[href^='javascript']").length).toBe(0);
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  }, 20_000);

  it("the ticket peek draws the description through the card's own Markdown (bold labels, lists), raw HTML as text", async () => {
    records["T-242"] = task({ description: "**Now:** PASSED\n- r5 packaged\n<b>raw</b>" });
    render(<ReferenceText text="T-242" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    hover(chip("ticket"));
    const peek = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-desc .lens-task-text strong")?.textContent).toBe("Now:"));
    expect(peek.querySelector(".lens-peek-desc li")?.textContent).toBe("r5 packaged");
    expect(peek.querySelector(".lens-peek-desc b")).toBeNull();
    expect(peek.querySelector(".lens-peek-desc")?.textContent).toContain("<b>raw</b>");
  });
});

describe("the peek: lazy, cached, cancelled", () => {
  it("uses a warm phone ticket on the first render without a second lookup", async () => {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", MouseEvent);
    try {
      records["T-242"] = task({ title: "Cached ticket title" });
      render(<ReferenceText text="T-242" />);
      await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
      const trigger = chip("ticket");
      fireEvent.pointerDown(trigger, { button: 0 });
      await vi.dynamicImportSettled();
      fireEvent.pointerUp(trigger);
      fireEvent.click(trigger);
      const sheet = screen.getByRole("dialog");
      expect(sheet.textContent).toContain("Cached ticket title");
      expect(within(sheet).getByRole("button", { name: "Open" })).toBeTruthy();
      expect(sheet.textContent).not.toMatch(/Tap to peek|Go to Action Board|Open in rail/);
      expect(sheet.querySelector(".lens-peek-when")).toBeNull();
      expect(lookupRef).toHaveBeenCalledTimes(1);
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });
  it("reads nothing before the delay and checks the file again on the next visit", async () => {
    files["/home/u/x/tmux.rs"] = { contents: Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n"), size_bytes: 1200 };
    render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content="see /home/u/x/tmux.rs:104" /></ReferenceScope>);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    const peekReads = () => readFile.mock.calls.filter((call) => call[2] !== 0).length;
    hover(chip("file"));
    await wait(200);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(peekReads()).toBe(0);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-code-line[data-hit='true']")?.textContent).toBe("104line 104"));
    expect(peekReads()).toBe(1);
    leave(chip("file"));
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    hover(chip("file"));
    await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peekReads()).toBe(2));
  });

  it("left before its read answers: the read is aborted and its late answer is not kept", async () => {
    let answer: (data: ReferencePeekData) => void = () => undefined;
    const signals: AbortSignal[] = [];
    nexusKinds({
      channel: (_token, _entry, signal) => {
        signals.push(signal);
        return new Promise((resolve) => { answer = resolve; });
      },
    });
    render(<Scoped><ReferenceText text="plan in &Nexus" /></Scoped>);
    hover(chip("channel"));
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(screen.queryByRole("tooltip")).toBeNull();
    leave(chip("channel"));
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    await waitFor(() => expect(signals[0].aborted).toBe(true));
    answer({ type: "channel", name: "Nexus", members: 3, messages: [{ from: "late", text: "late", when: 1 }] });
    await settle();
    hover(chip("channel"));
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("an agent, a channel and a message peek show their owner's real answer", async () => {
    nexusKinds({
      agent: () => ({ type: "agent", name: "navigator", harness: "agy", state: "busy", work: "building T-242 round 4" }),
      channel: () => ({ type: "channel", name: "Nexus", members: 6, messages: [
        { from: "Operator One", when: Date.now() - 60_000, text: "when I hover on a ticket I want the title" },
        { from: "triage", when: Date.now(), text: "Right. Ticket hover: the full title" },
      ] }),
      message: () => ({ type: "message", from: "peer", where: "DM → triage", when: Date.now(), text: "Official c41b7476 HELD on three P1s" }),
    });
    render(<Scoped><ReferenceText text={`@navigator &Nexus m_${"ab".repeat(8)}`} /></Scoped>);
    const texts: string[] = [];
    let agentHarnessLabel: string | null = null;
    for (const kind of ["agent", "channel", "link"]) {
      hover(chip(kind));
      const peek = await screen.findByRole(kind === "agent" ? "dialog" : "tooltip", {}, { timeout: 2000 });
      await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
      if (kind === "agent") {
        agentHarnessLabel = peek.querySelector(".lens-peek-harness")?.getAttribute("aria-label") ?? null;
      }
      if (kind === "channel") {
        expect(peek.getAttribute("aria-label")).toBe("#Nexus preview");
        expect(peek.querySelector('.lens-peek-lead[data-lead="channel"] svg.lens-refchip-icon')).not.toBeNull();
        expect(peek.querySelector(".lens-refchip-amp")).toBeNull();
      }
      texts.push(peek.textContent ?? "");
      leave(chip(kind));
      await waitFor(() => expect(screen.queryByRole(kind === "agent" ? "dialog" : "tooltip")).toBeNull());
    }
    expect(agentHarnessLabel).toBe("Antigravity");
    expect(texts[0]).not.toContain("Antigravity");
    expect(texts[0]).toMatch(/navigator.*Working.*building T-242 round 4/);
    expect(texts[1]).toMatch(/Nexus.*channel.*6 members.*Operator One.*when I hover.*triage.*Right\. Ticket hover/);
    expect(texts[2]).toMatch(/peer.*DM → triage.*Official c41b7476 HELD/);
  });
});

describe("keyboard", () => {
  it("lets a keyboard user reach the footer and header Open action before dismissing", async () => {
    render(<ReferenceText text="T-242" />);
    const trigger = chip("ticket");
    act(() => trigger.focus());
    await screen.findByRole("button", { name: "Open" }, { timeout: 2000 });
    fireEvent.keyDown(trigger, { key: "Tab" });
    const board = screen.getByRole("button", { name: "Go to Action Board" });
    expect(document.activeElement).toBe(board);
    await wait(250);
    fireEvent.keyDown(board, { key: "Tab" });
    const discuss = screen.getByRole("button", { name: /Discussion/i });
    expect(document.activeElement).toBe(discuss);
    fireEvent.keyDown(discuss, { key: "Tab", shiftKey: true });
    fireEvent.keyDown(board, { key: "Tab", shiftKey: true });
    const dismiss = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(dismiss);
    fireEvent.keyDown(dismiss, { key: "Tab", shiftKey: true });
    const open = screen.getByRole("button", { name: "Open" });
    expect(document.activeElement).toBe(open);
    fireEvent.keyDown(open, { key: "Tab", shiftKey: true });
    const copy = screen.getByRole("button", { name: "Copy T-242" });
    expect(document.activeElement).toBe(copy);
    fireEvent.keyDown(copy, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });


  it("keeps ticket navigation separate from the header Open action", async () => {
    render(<ReferenceText text="see T-242" />);
    await waitFor(() => expect(chip("ticket").dataset.chipState).toBe("ready"));
    const trigger = chip("ticket");
    act(() => trigger.focus());
    const peek = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.textContent).toContain("Message to an agy agent refused"));
    expect(peek.textContent).toContain("navigator");
    fireEvent.keyDown(trigger, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    act(() => trigger.blur());
    act(() => trigger.focus());
    await screen.findByRole("dialog", {}, { timeout: 2000 });
    const open = await screen.findByRole("button", { name: "Open" });
    const footer = open.closest(".lens-peek-shell")!.querySelector(".lens-peek-foot")!;
    const footerButtons = footer.querySelectorAll("button");
    expect(footerButtons[0].title).toBe("Go to Action Board");
    expect(footerButtons[1].hasAttribute("data-peek-discuss")).toBe(true);
    expect(footerButtons[2].title).toBe("Open in rail");
    expect(open.closest(".lens-peek-shell-head")).toBeTruthy();
    expect(footer.contains(open)).toBe(false);
    fireEvent.click(open);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    hover(trigger);
    const fresh = await screen.findByRole("dialog", {}, { timeout: 2000 });
    expect(fresh.querySelector(".lens-peek-desc")?.getAttribute("data-full")).toBe("false");
  });
});
it("recovers a ticket’s unsent reply after a temporary alias lookup failure", async () => {
  render(<ReferenceText text="T-242" />);
  act(() => chip("ticket").focus());
  fireEvent.click(await screen.findByRole("button", { name: /^Discussion/ }, { timeout: 2500 }));
  const field = await screen.findByRole("textbox", { name: "Reply or ask on T-242" });
  fireEvent.change(field, { target: { value: "Hold until Friday, please." } });
  const refresh = () => act(() => { window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT)); });
  records["T-242"] = new Error("Backend briefly offline");
  refresh();
  // Held entity stays visible across transient lookup failure (never blanking chip/peek or dropping the reply).
  await waitFor(() => expect(lookupRef.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect((screen.getByRole("textbox", { name: "Reply or ask on T-242" }) as HTMLInputElement).value).toBe("Hold until Friday, please.");
  records["T-242"] = task();
  refresh();
  const recovered = await screen.findByRole("textbox", { name: "Reply or ask on T-242" }) as HTMLInputElement;
  expect(recovered.value).toBe("Hold until Friday, please.");
});

describe("trailing punctuation and exact-file-exists resolution", () => {
  it("resolves Operator's real case '(note, /home/user/Downloads/temp/x.md):' as ready with): outside the chip", async () => {
    const path = "/home/user/Downloads/temp/x.md";
    files[path] = { contents: "# notes", size_bytes: 7 };
    const view = render(<StreamdownMarkdown content={`(note, ${path}):`} />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("temp/x.md");
    expect(chip("file").querySelector(".lens-refchip-tail")?.getAttribute("data-label")).toBe("/x.md");
    expect(chip("file").getAttribute("aria-description")).toBeNull();
    expect(view.container.textContent).toBe(`(note, ${path}):`);
    expect(readFile.mock.calls.every((call) => call[2] === 0)).toBe(true);
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([path]);
  });

  it("resolves literal punctuated filenames in prose when ONLY the exact punctuated file exists", async () => {
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    files["/tmp/weird.md)"] = { contents: "exact)", size_bytes: 6 };
    const view = render(<StreamdownMarkdown content="See /tmp/notes.md! and (note, /tmp/weird.md)" />);
    await waitFor(() => expect(chips()).toHaveLength(2));
    await waitFor(() => expect(chips().every((el) => el.dataset.chipState === "ready")).toBe(true));

    const [bangChip, parenChip] = chips();
    expect(shown(bangChip)).toBe("tmp/notes.md!");
    expect(shown(parenChip)).toBe("tmp/weird.md)");
    expect(bangChip.getAttribute("href")).toBe("/tmp/notes.md!");
    expect(parenChip.getAttribute("href")).toBe("/tmp/weird.md)");
    expect(view.container.textContent).toBe("See /tmp/notes.md! and (note, /tmp/weird.md)");
    expect(readFile.mock.calls.every((call) => call[2] === 0)).toBe(true);

    fireEvent.click(bangChip);
    fireEvent.click(parenChip);
    expect(opened.files).toEqual(["/tmp/notes.md!", "/tmp/weird.md)"]);
  });

  it.each([",", "."])("opens the literal %s-suffixed file when both sibling files exist", async (suffix) => {
    const base = "/tmp/notes.md";
    const literal = base + suffix;
    files[base] = { contents: "wrong sibling", size_bytes: 13 };
    files[literal] = { contents: "intended file", size_bytes: 13 };
    render(<StreamdownMarkdown content={`See ${literal}`} />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([literal]);
    expect(readFile).toHaveBeenCalledWith(literal, null, 0);
  });

  it("keeps a shared queued result bound to its original file when the first subscriber rebinds", async () => {
    const a = "/tmp/a.md";
    const b = "/tmp/b.md";
    files[a + "!"] = { contents: "file a", size_bytes: 6 };
    files[b + "!"] = { contents: "file b", size_bytes: 6 };
    const unblock: Array<() => void> = [];
    const releases = Array.from({ length: REFERENCE_MAX_CONCURRENT_LOADS }, (_, i) =>
      acquireReferenceData(`blocker:${i}`, () =>
        new Promise((resolve) => unblock.push(() => resolve({ status: "missing" }))),
      ),
    );
    function Pair({ left }: { left: string }) {
      return (
        <>
          <FileChip path={left} written={left} exactCandidates={[left + "!"]} />
          <FileChip path={a} written={a} exactCandidates={[a + "!"]} />
        </>
      );
    }
    try {
      const view = render(<Pair left={a} />);
      expect(referenceLoadQueueStats().queued).toBe(1);
      view.rerender(<Pair left={b} />);
      expect(referenceLoadQueueStats().queued).toBe(2);
      await act(async () => unblock.forEach((resolve) => resolve()));
      await waitFor(() => expect(chips().every((el) => el.dataset.chipState === "ready")).toBe(true));
      expect(chips().map((el) => el.getAttribute("href"))).toEqual([b + "!", a + "!"]);
      chips().forEach((el) => fireEvent.click(el));
      expect(opened.files).toEqual([b + "!", a + "!"]);
    } finally {
      unblock.forEach((resolve) => resolve());
      releases.forEach((release) => release());
    }
  });

  it("rechecks an exact candidate after its miss expires even when the fallback sibling was found", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const base = "/tmp/generated.md";
    const literal = base + ",";
    const content = `See ${literal}`;
    files[base] = { contents: "plain sibling", size_bytes: 13 };
    try {
      const first = render(<StreamdownMarkdown content={content} />);
      await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
      expect(chip("file").getAttribute("href")).toBe(base);
      first.unmount();

      files[literal] = { contents: "new exact file", size_bytes: 14 };
      now += 61_000;
      render(<StreamdownMarkdown content={content} />);
      await settle();
      fireEvent.click(chip("file"));
      expect(opened.files).toEqual([literal]);
    } finally {
      clock.mockRestore();
    }
  });

  it("does not open an expired fallback on a still-mounted chip before hover or focus can rerender it", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const base = "/tmp/generated.md";
    const literal = base + ",";
    files[base] = { contents: "plain sibling", size_bytes: 13 };
    try {
      render(<StreamdownMarkdown content={`See ${literal}`} />);
      const el = chip("file");
      await waitFor(() => expect(el.getAttribute("href")).toBe(base));
      fireEvent.focus(el);
      await settle();

      files[literal] = { contents: "new exact file", size_bytes: 14 };
      now += 61_000;
      // Enter on an already-focused anchor dispatches click without another
      // focus/pointer-enter event or any intervening React render.
      fireEvent.click(el, { detail: 0 });
      expect(opened.files).toEqual([]);
      await waitFor(() => expect(el.getAttribute("href")).toBe(literal));
      fireEvent.click(el, { detail: 0 });
      expect(opened.files).toEqual([literal]);
    } finally {
      clock.mockRestore();
    }
  });

  it("resolves literal punctuated filenames inside inline code spans when ONLY the exact file exists", async () => {
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    const view = render(<StreamdownMarkdown content="Run `/tmp/notes.md!` and `cat /tmp/notes.md!`." />);
    await waitFor(() => expect(chips()).toHaveLength(2));
    await waitFor(() => expect(chips().every((el) => el.dataset.chipState === "ready")).toBe(true));
    for (const fileChip of chips()) {
      expect(shown(fileChip)).toBe("tmp/notes.md!");
      fireEvent.click(fileChip);
    }
    expect(opened.files).toEqual(["/tmp/notes.md!", "/tmp/notes.md!"]);
    expect(view.container.textContent).toBe("Run /tmp/notes.md! and cat /tmp/notes.md!.");
    expect(readFile.mock.calls.every((call) => call[2] === 0)).toBe(true);
  });

  it("inverse control: when ONLY /tmp/notes.md exists, 'See /tmp/notes.md!' resolves to /tmp/notes.md with ! outside", async () => {
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    const view = render(<StreamdownMarkdown content="See /tmp/notes.md!" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("tmp/notes.md");
    expect(chip("file").getAttribute("href")).toBe("/tmp/notes.md");
    expect(view.container.textContent).toBe("See /tmp/notes.md!");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/notes.md"]);
  });

  it("issues zero extra probes for paths without trailing punctuation", async () => {
    files["/tmp/plain.md"] = { contents: "ok", size_bytes: 2 };
    render(<StreamdownMarkdown content="See /tmp/plain.md in prose" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(readFile.mock.calls).toHaveLength(1);
    expect(readFile.mock.calls[0]?.[0]).toBe("/tmp/plain.md");
    expect(readFile.mock.calls[0]?.[2]).toBe(0);
  });

  it("falls back to stripped path even when an exact candidate fails with a non-missing error", async () => {
    const path = "/home/user/Downloads/temp/x.md";
    files[`${path}):`] = new Error("Invalid path");
    files[`${path})`] = new Error("Invalid path");
    files[path] = { contents: "# x", size_bytes: 3 };
    const view = render(<StreamdownMarkdown content={`(note, ${path}):`} />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("temp/x.md");
    expect(chip("file").getAttribute("href")).toBe(path);
    expect(view.container.textContent).toBe(`(note, ${path}):`);
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([path]);
  });

  it("keeps prose punctuation outside the chip when a backticked exact path already absorbed its own trailing punctuation", async () => {
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    const view = render(<StreamdownMarkdown content="Check `/tmp/notes.md!`: done" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("tmp/notes.md!");
    expect(chip("file").getAttribute("href")).toBe("/tmp/notes.md!");
    expect(view.container.textContent).toBe("Check /tmp/notes.md!: done");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/notes.md!"]);
  });

  it("does not strip unrelated trailingPunct when resolvedPath only absorbed rawTrailing", async () => {
    const { MarkdownPathLink } = await import("@/ui/features/chat/rendering/MarkdownPathLink");
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    const view = render(
      <MarkdownPathLink href="/tmp/notes.md!" data-trailing-punct=":">
        /tmp/notes.md!
      </MarkdownPathLink>,
    );
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("tmp/notes.md!");
    expect(view.container.textContent).toBe("/tmp/notes.md!:");
  });

  it("does not open a stripped sibling while the exact punctuation probe is pending", async () => {
    let resolveCandidate!: () => void;
    let rejectCandidate!: (error: Error) => void;
    readFile.mockImplementation(async (path: string) => {
      if (path === "/tmp/notes.md!") {
        return await new Promise((resolve, reject) => {
          resolveCandidate = () => resolve({ path, automatic_preview: true, contents: "", lines: 0, tokens: 0, size_bytes: 6, binary: false });
          rejectCandidate = reject;
        });
      }
      if (path === "/tmp/notes.md") {
        return { path, automatic_preview: true, contents: "plain", lines: 1, tokens: 0, size_bytes: 5, binary: false };
      }
      throw new Error(`No file at ${path}`);
    });

    render(<StreamdownMarkdown content="See /tmp/notes.md!" />);
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/tmp/notes.md!", null, 0));

    const trigger = chip("file");
    expect(trigger.hasAttribute("href")).toBe(false);
    expect(trigger.tabIndex).toBe(0);
    fireEvent.click(trigger);
    expect(opened.files).toEqual([]);

    hover(trigger);
    await screen.findByRole("tooltip", {}, { timeout: 2000 });
    expect(readFile.mock.calls.some((call) => call[0] === "/tmp/notes.md")).toBe(false);
    leave(trigger);

    fireEvent.contextMenu(trigger);
    expect(screen.queryByRole("menuitem", { name: "Open file" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Open in Files" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Copy path" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });

    void resolveCandidate;
    rejectCandidate(new Error("No file at /tmp/notes.md!"));
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/tmp/notes.md", null, 0));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/notes.md");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/notes.md"]);
  });

  it("keeps an authored Markdown link's explicit punctuated destination", async () => {
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    render(<StreamdownMarkdown content="[Open notes](/tmp/notes.md!)" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/notes.md!"]);
  });

  it("keeps an authored Markdown link missing when its explicit punctuated destination does not exist", async () => {
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    render(<StreamdownMarkdown content="[Open notes](/tmp/notes.md!)" />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("missing"));
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([]);
  });

  it("keeps keyboard focus on the chip when exact punctuation resolution settles", async () => {
    let resolveCandidate!: (value: unknown) => void;
    readFile.mockImplementation(async (path: string) => {
      if (path === "/tmp/notes.md!") {
        return await new Promise((resolve) => {
          resolveCandidate = resolve;
        });
      }
      throw new Error(`No file at ${path}`);
    });

    render(<StreamdownMarkdown content="See /tmp/notes.md!" />);
    const trigger = chip("file");
    expect(trigger.hasAttribute("href")).toBe(false);
    expect(trigger.tabIndex).toBe(0);
    act(() => trigger.focus());
    expect(document.activeElement).toBe(trigger);

    resolveCandidate({ path: "/tmp/notes.md!", automatic_preview: true, contents: "exact!", lines: 1, tokens: 0, size_bytes: 6, binary: false });
    await waitFor(() => expect(shown(chip("file"))).toBe("tmp/notes.md!"));
    expect(chip("file")).toBe(trigger);
    expect(chip("file").getAttribute("href")).toBe("/tmp/notes.md!");
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps sentence punctuation with a caller-owned Markdown link renderer", () => {
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    const view = render(
      <StreamdownMarkdown
        content="See /tmp/notes.md!"
        components={{
          a: ({ href, children, ...rest }) => (
            <a href={href} {...rest}>
              {children}
            </a>
          ),
        }}
      />,
    );
    expect(view.container.textContent).toBe("See /tmp/notes.md!");
    expect(view.container.querySelector("a")?.hasAttribute("data-trailing-punct")).toBe(false);
  });

  it("rejects author-supplied non-punctuation data-trailing-punct attributes", async () => {
    const { MarkdownPathLink } = await import("@/ui/features/chat/rendering/MarkdownPathLink");
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    const view = render(
      <MarkdownPathLink href="/tmp/notes.md" data-trailing-punct="/../secret">
        /tmp/notes.md
      </MarkdownPathLink>,
    );
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(readFile.mock.calls.every((call) => call[0] === "/tmp/notes.md")).toBe(true);
    expect(view.container.textContent).toBe("/tmp/notes.md");
  });

  it("does not fall back to the stripped sibling when the exact candidate fails with a transient bridge error", async () => {
    files["/tmp/notes.md!"] = new Error("Bridge disconnected");
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    render(<StreamdownMarkdown content="See /tmp/notes.md!" />);
    await waitFor(() => expect(readFile).toHaveBeenCalledWith("/tmp/notes.md!", null, 0));
    await settle();
    expect(readFile.mock.calls.some((call) => call[0] === "/tmp/notes.md")).toBe(false);
    expect(chip("file").hasAttribute("href")).toBe(false);
    hover(chip("file"));
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    expect(peek.textContent).toContain("File unavailable");
    expect(peek.textContent).toContain("Could not verify this file path right now.");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([]);
  });

  it("never carries an explicit file preview to a different resolved path", async () => {
    const { MarkdownPathLink } = await import("@/ui/features/chat/rendering/MarkdownPathLink");
    files["/tmp/note.md"] = { contents: "plain contents\n", size_bytes: 15 };
    files["/tmp/note.md!"] = { contents: "SECRET EXACT CONTENTS\n", size_bytes: 22 };
    const view = render(<MarkdownPathLink href="/tmp/note.md">/tmp/note.md</MarkdownPathLink>);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));

    hover(chip("file"));
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    const expand = await screen.findByRole("button", { name: "Expand" });
    fireEvent.click(expand);
    await waitFor(() => expect(peek.textContent).toContain("plain contents"));

    readFile.mockClear();
    view.rerender(
      <MarkdownPathLink href="/tmp/note.md" data-trailing-punct="!">
        /tmp/note.md
      </MarkdownPathLink>,
    );
    await waitFor(() => expect(shown(chip("file"))).toBe("tmp/note.md!"));
    await settle();
    const nonMetadataReadsOnExact = readFile.mock.calls.filter(
      (call) => call[0] === "/tmp/note.md!" && call[2] !== 0,
    );
    expect(nonMetadataReadsOnExact).toEqual([]);
    expect(peek.textContent).not.toContain("SECRET EXACT CONTENTS");
  });

  it("does not absorb prose punctuation after a self-labeled explicit Markdown link", async () => {
    files["/tmp/note.md"] = { contents: "plain", size_bytes: 5 };
    files["/tmp/note.md."] = { contents: "dotted", size_bytes: 6 };
    const view = render(<StreamdownMarkdown content="See [/tmp/note.md](/tmp/note.md)." />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("tmp/note.md");
    expect(chip("file").getAttribute("href")).toBe("/tmp/note.md");
    expect(view.container.textContent).toBe("See /tmp/note.md.");
    expect(readFile.mock.calls.some((call) => call[0] === "/tmp/note.md.")).toBe(false);
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/note.md"]);
  });

  it("keeps a bare Python dunder filename intact when Markdown parses underscores", async () => {
    files["/tmp/__init__.py"] = { contents: "# init", size_bytes: 6 };
    const view = render(<StreamdownMarkdown content="See /tmp/__init__.py." />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(shown(chip("file"))).toBe("tmp/__init__.py");
    expect(chip("file").getAttribute("href")).toBe("/tmp/__init__.py");
    expect(view.container.textContent).toBe("See /tmp/__init__.py.");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/__init__.py"]);
  });

  it("does not reinterpret an authored local HTML anchor using a punctuation attribute", async () => {
    files["/tmp/notes.md"] = { contents: "plain", size_bytes: 5 };
    files["/tmp/notes.md!"] = { contents: "exact!", size_bytes: 6 };
    render(
      <StreamdownMarkdown
        content={
          '<a href="/tmp/notes.md" data-trailing-punct="!">Open notes</a> and <a href="/tmp/notes.md" data-lens-generated-punct="!">Forged notes</a>'
        }
      />,
    );
    await waitFor(() => expect(chips()).toHaveLength(2));
    await waitFor(() => expect(chips().every((el) => el.dataset.chipState === "ready")).toBe(true));
    for (const fileChip of chips()) {
      expect(fileChip.getAttribute("href")).toBe("/tmp/notes.md");
      fireEvent.click(fileChip);
    }
    expect(chips()[0].textContent).toBe("Open notes");
    expect(chips()[1].textContent).toBe("Forged notes");
    expect(opened.files).toEqual(["/tmp/notes.md", "/tmp/notes.md"]);
    expect(readFile.mock.calls.some((call) => call[0] === "/tmp/notes.md!")).toBe(false);
  });

  it("linkifies angle-wrapped bare paths while keeping raw HTML tags intact", async () => {
    files["/home/a/x.md"] = { contents: "# x", size_bytes: 3 };
    const view = render(
      <StreamdownMarkdown content='See </home/a/x.md> and <img src="/tmp/a.png" />' />,
    );
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/home/a/x.md");
    expect(view.container.textContent).toContain("</home/a/x.md>");
    expect(view.container.querySelector('img[src="/tmp/a.png"]')).not.toBeNull();
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/home/a/x.md"]);
  });

  it("keeps a raw HTML anchor with a path-shaped label bound to its authored destination", async () => {
    files["/tmp/linked.md"] = { contents: "linked", size_bytes: 6 };
    files["/tmp/display.md"] = { contents: "display", size_bytes: 7 };
    const view = render(<StreamdownMarkdown content='See <a href="/tmp/linked.md">/tmp/display.md</a>.' />);
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chips()).toHaveLength(1);
    const labelAnchor = screen.getByText("/tmp/display.md").closest("a");
    expect(labelAnchor?.getAttribute("href")).toBe("/tmp/linked.md");
    expect(view.container.textContent).toBe("See /tmp/display.md.");
    fireEvent.click(labelAnchor!);
    expect(opened.files).toEqual(["/tmp/linked.md"]);
  });

  it("keeps raw preformatted and code HTML paths literal", () => {
    files["/tmp/__init__.py"] = { contents: "# init", size_bytes: 6 };
    files["/tmp/notes.md"] = { contents: "# notes", size_bytes: 7 };
    const preView = render(<StreamdownMarkdown content={"<pre>\n/tmp/__init__.py\n</pre>"} />);
    expect(chips()).toEqual([]);
    expect(preView.container.textContent?.trim()).toBe("/tmp/__init__.py");
    expect(preView.container.textContent).not.toContain("lens-bare-path");
    cleanup();

    const codeView = render(<StreamdownMarkdown content="<code>/tmp/notes.md</code>" />);
    expect(chips()).toEqual([]);
    expect(codeView.container.querySelector("code")?.textContent).toBe("/tmp/notes.md");
    expect(codeView.container.textContent).not.toContain("lens-bare-path");
    cleanup();

    const dunderCodeView = render(<StreamdownMarkdown content="<code>/tmp/__init__.py</code>" />);
    expect(chips()).toEqual([]);
    expect(dunderCodeView.container.querySelector("code")).not.toBeNull();
    expect(dunderCodeView.container.textContent).not.toContain("lens-bare-path");
    cleanup();

    const streamingView = render(<StreamdownMarkdown content={"<pre>\n/tmp/__init__.py"} />);
    expect(chips()).toEqual([]);
    expect(streamingView.container.textContent).toContain("/tmp/__init__.py");
    expect(streamingView.container.textContent).not.toContain("lens-bare-path");
  });

  it("linkifies bare file paths after self-closing foreign tags (<svg />, <svg/>, <math />)", async () => {
    const operatorPath = "/home/user/Downloads/temp/x.md";
    files[operatorPath] = { contents: "# x", size_bytes: 3 };
    files["/tmp/after-svg.md"] = { contents: "# svg", size_bytes: 5 };
    files["/tmp/after-math.md"] = { contents: "# math", size_bytes: 6 };

    const svgAttrView = render(
      <StreamdownMarkdown content={`<svg width="16" /> (note, ${operatorPath}):`} />,
    );
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe(operatorPath);
    expect(svgAttrView.container.textContent).toContain(`(note, ${operatorPath}):`);
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual([operatorPath]);
    cleanup();
    opened.files.length = 0;

    render(<StreamdownMarkdown content="<svg/> /tmp/after-svg.md and <math /> /tmp/after-math.md" />);
    await waitFor(() => expect(chips()).toHaveLength(2));
    await waitFor(() => expect(chips().every((el) => el.dataset.chipState === "ready")).toBe(true));
    expect(chips().map((el) => el.getAttribute("href"))).toEqual([
      "/tmp/after-svg.md",
      "/tmp/after-math.md",
    ]);
    for (const fileChip of chips()) fireEvent.click(fileChip);
    expect(opened.files).toEqual(["/tmp/after-svg.md", "/tmp/after-math.md"]);
  });

  it("keeps quoted /> and nested <svg /> opaque inside <svg> while linkifying following bare paths", async () => {
    files["/tmp/inside-svg.md"] = { contents: "in", size_bytes: 2 };
    files["/tmp/after-svg.md"] = { contents: "out", size_bytes: 3 };
    files["/tmp/still-inside.md"] = { contents: "still", size_bytes: 5 };
    files["/tmp/outside.md"] = { contents: "outside", size_bytes: 7 };

    render(
      <StreamdownMarkdown content='<svg data-x="/>">/tmp/inside-svg.md</svg> /tmp/after-svg.md' />,
    );
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/after-svg.md");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/after-svg.md"]);
    cleanup();
    opened.files.length = 0;

    render(
      <StreamdownMarkdown content="<svg><svg />/tmp/still-inside.md</svg> /tmp/outside.md" />,
    );
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/outside.md");
    fireEvent.click(chip("file"));
    expect(opened.files).toEqual(["/tmp/outside.md"]);
  });

  it("keeps non-foreign <pre /> and <a /> opaque per HTML5 while ignoring opaque tags in HTML comments", async () => {
    files["/tmp/in-pre.md"] = { contents: "in pre", size_bytes: 6 };
    files["/tmp/after-pre.md"] = { contents: "after pre", size_bytes: 9 };
    files["/tmp/linked-a.md"] = { contents: "linked a", size_bytes: 8 };
    files["/tmp/in-a.md"] = { contents: "in a", size_bytes: 4 };
    files["/tmp/after-a.md"] = { contents: "after a", size_bytes: 7 };
    files["/tmp/after-comment.md"] = { contents: "after comment", size_bytes: 13 };

    const preView = render(
      <StreamdownMarkdown content={"<pre /> /tmp/in-pre.md </pre>\n\n/tmp/after-pre.md"} />,
    );
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(preView.container.textContent).toContain("/tmp/in-pre.md");
    expect(preView.container.textContent).not.toContain("lens-bare-path");
    expect(chip("file").getAttribute("href")).toBe("/tmp/after-pre.md");
    cleanup();

    const anchorView = render(
      <StreamdownMarkdown content='See <a href="/tmp/linked-a.md" /> /tmp/in-a.md </a> /tmp/after-a.md' />,
    );
    await waitFor(() => expect(chips()).toHaveLength(2));
    const authoredAnchor = anchorView.container.querySelector<HTMLElement>('a[href="/tmp/linked-a.md"]');
    const afterAnchor = anchorView.container.querySelector<HTMLElement>('a[href="/tmp/after-a.md"]');
    await waitFor(() => expect(authoredAnchor?.dataset.chipState).toBe("ready"));
    await waitFor(() => expect(afterAnchor?.dataset.chipState).toBe("ready"));
    expect(authoredAnchor?.textContent).toBe(" /tmp/in-a.md ");
    expect(afterAnchor?.getAttribute("href")).toBe("/tmp/after-a.md");
    cleanup();

    render(<StreamdownMarkdown content="See <!-- <svg> --> /tmp/after-comment.md" />);
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/after-comment.md");
  });

  it("handles adjacent quoted attributes without whitespace and boolean self-closing attributes", async () => {
    files["/tmp/after-svg.md"] = { contents: "# svg", size_bytes: 5 };
    files["/tmp/linked-a.md"] = { contents: "# linked", size_bytes: 8 };
    files["/tmp/in-a.md"] = { contents: "# in", size_bytes: 4 };
    files["/tmp/after-a.md"] = { contents: "# after", size_bytes: 7 };

    render(<StreamdownMarkdown content="<svg disabled/> /tmp/after-svg.md" />);
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/after-svg.md");
    cleanup();

    render(<StreamdownMarkdown content={'<div><svg width="16"height="16" /></div>\n\n/tmp/after-svg.md'} />);
    await waitFor(() => expect(chips()).toHaveLength(1));
    await waitFor(() => expect(chip("file").dataset.chipState).toBe("ready"));
    expect(chip("file").getAttribute("href")).toBe("/tmp/after-svg.md");
    cleanup();

    const anchorView = render(
      <StreamdownMarkdown content={'<div><a href="/tmp/linked-a.md"title="x">/tmp/in-a.md</a></div>\n\n/tmp/after-a.md'} />,
    );
    await waitFor(() => expect(chips()).toHaveLength(2));
    const authoredAnchor = anchorView.container.querySelector<HTMLElement>('a[href="/tmp/linked-a.md"]');
    const afterAnchor = anchorView.container.querySelector<HTMLElement>('a[href="/tmp/after-a.md"]');
    await waitFor(() => expect(authoredAnchor?.dataset.chipState).toBe("ready"));
    await waitFor(() => expect(afterAnchor?.dataset.chipState).toBe("ready"));
    expect(authoredAnchor?.textContent).toBe("/tmp/in-a.md");
    expect(afterAnchor?.getAttribute("href")).toBe("/tmp/after-a.md");
  });
});
