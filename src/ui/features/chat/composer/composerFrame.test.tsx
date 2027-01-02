// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { ExtensionChipContribution } from "@/ports";
import type { ChatContract } from "@/ui/workbench/contracts";
import { registerBundledExtension, unregisterExtension } from "@/stores/extensions/extensionHost";
import { ChatContractProvider } from "../chatContractContext";
import { Composer } from "./Composer";
import { CHAT_EXTENSION_META, registerComposerItems } from "./composerItems";
import { ComposerFrame, runningCommands, type ComposerActivity } from "./composerFrame";
import { ComposerInput } from "./ComposerInput";

const { openChatFileInRail } = vi.hoisted(() => ({ openChatFileInRail: vi.fn(() => true) }));
vi.mock("@/ui/workbench/routing/openChatFile", () => ({ openChatFileInRail }));
vi.mock("@/runtime", async (original) => ({ ...await original<typeof import("@/runtime")>(), useLensRuntimeOptional: () => null }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }), getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }) }),
}));

let visit = 0;
type Input = Parameters<ReturnType<typeof createChatPlaneContract>["buildConversation"]>[0];
const chat = (composer: Partial<Input["composer"]> = {}, more: Partial<Input> = {}) => createChatPlaneContract().buildConversation({
  identity: { chatId: "chat" + visit, sessionId: "session", scope: "primary", presentation: "conversation" },
  transcript: { rows: [], messages: [] },
  composer: { submit() {}, ...composer },
  ...more,
});
const theme = (id: string | null) => {
  if (id) document.documentElement.dataset.lensLayout = id;
  else delete document.documentElement.dataset.lensLayout;
};
const view = (contract: ChatContract) => <ChatContractProvider contract={contract}><Composer /></ChatContractProvider>;
const frame = () => document.querySelector(".lens-composer-frame");
const bar = () => document.querySelector<HTMLElement>(".lens-composer-strip")!;
const under = () => document.querySelector<HTMLElement>(".lens-composer-under")!;
const box = () => screen.getByRole<HTMLTextAreaElement>("textbox");
async function openMenu(name: string | RegExp) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0, ctrlKey: false });
  return await screen.findByRole("menu");
}

beforeEach(() => {
  visit++;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  registerBundledExtension(CHAT_EXTENSION_META, registerComposerItems);
  theme("quiet");
});
afterEach(async () => {
  cleanup();
  await unregisterExtension("lens.chat");
  theme(null);
  vi.unstubAllGlobals();
});

function plugin(id: string, ...chips: ExtensionChipContribution[]) {
  registerBundledExtension({ ...CHAT_EXTENSION_META, id }, (host) => chips.forEach((chip) => host.chips.register(chip)));
  return () => unregisterExtension(id);
}

describe("the places", () => {
  it("draw what is registered for them, in the order that each item names", async () => {
    const mark = (id: string, order?: number): ExtensionChipContribution => ({ id, label: id, place: "under-left", order, Render: () => <i data-mark={id} /> });
    // Loaded in the wrong order on purpose.
    const gone = [plugin("test.last", mark("no-order")), plugin("test.second", mark("two", 2)), plugin("test.first", mark("three", 3), mark("one", 1), { id: "seatless", label: "seatless", Render: () => <i data-mark="seatless" /> })];
    render(view(chat()));
    expect([...document.querySelectorAll("[data-mark]")].map((e) => e.getAttribute("data-mark"))).toEqual(["one", "two", "three", "no-order"]);
    await act(async () => { await Promise.all(gone.map((stop) => stop())); });
    expect(document.querySelector("[data-mark]")).toBeNull();
  });

  it("lose only the item that cannot be drawn", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const submit = vi.fn();
    let broken = false;
    const Breaks = () => {
      const [, again] = useState(0);
      if (broken) throw new Error("broken");
      return <button onClick={() => { broken = true; again(1); }}>Break</button>;
    };
    const gone = [plugin("test.broken", { id: "a", label: "a", place: "under-left", Render: Breaks }, { id: "b", label: "b", place: "bar-left", Render: () => { throw new Error("broken at once"); } }),
      plugin("test.fine", { id: "c", label: "c", place: "under-left", Render: () => <span>Fine</span> })];
    render(view(chat({ submit })));
    fireEvent.change(box(), { target: { value: "Still here" } });
    fireEvent.click(screen.getByText("Break"));
    expect(screen.queryByText("Break")).toBeNull();
    expect(screen.getByText("Fine")).toBeTruthy();
    expect(box().value).toBe("Still here");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await Promise.all(gone.map((stop) => stop()));
    quiet.mockRestore();
  });

  it.each([null, "obsidian-void"])("leave today's composer of another theme alone (%s)", async (id) => {
    theme(id);
    const places = ["bar-left", "bar-right", "under-left", "under-right", "plus", "model-menu"] as const;
    const gone = plugin("test.everywhere", ...places.map((place) => ({ id: place, label: place, place, Render: () => <i data-mark={place} /> })));
    render(view(chat({ inFlight: true, steer() {} })));
    expect(frame()).toBeNull();
    expect(document.querySelector(".lens-composer-auxbar")?.hasAttribute("data-framed")).toBe(false);
    expect(box().rows).toBe(2);
    await openMenu("Add content");
    expect(document.querySelector("[data-mark]")).toBeNull();
    expect(screen.getByText("Working for 0s")).toBeTruthy();
    await gone();
  });
});

describe("the bar on top", () => {
  it("is empty when there is nothing to say, and says what happens, without losing the text", () => {
    const { rerender } = render(view(chat()));
    expect(bar().textContent).toBe("");
    fireEvent.change(box(), { target: { value: "Use the old colours" } });
    const field = box();
    rerender(view(chat({ inFlight: true, steer() {} })));
    expect(bar().textContent).toContain("Working, 0 s");
    expect(box()).toBe(field);
    expect(box().value).toBe("Use the old colours");
    rerender(view(chat({}, { lifecycle: { backgroundWorkActive: true } })));
    expect(bar().textContent).toBe("Working in background");
    const beside = (...kinds: string[]) => ({ lifecycle: { backgroundWorkActive: true }, addOns: { subagents: { items: kinds.map((kind, at) => ({ id: String(at), who: "w", kind, startedAt: 1, live: true })) } } }) as unknown as Partial<Input>;
    rerender(view(chat({}, beside("claude_subagent", "claude_subagent"))));
    expect(bar().textContent).toBe("2 helpers working");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    rerender(view(chat({}, beside("claude_subagent"))));
    expect(bar().textContent).toBe("1 helper working");
    rerender(view(chat()));
    expect(bar().textContent).toBe("");
    expect(box()).toBe(field);
  });

  it("tells now with Enter and lets it wait with Ctrl+Shift+Enter or its word", async () => {
    const steer = vi.fn(), submit = vi.fn();
    render(view(chat({ inFlight: true, steer, submit })));
    expect(screen.queryByText("Let it wait")).toBeNull();
    fireEvent.change(box(), { target: { value: "now" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await waitFor(() => expect(steer).toHaveBeenCalledWith(expect.objectContaining({ text: "now" })));
    fireEvent.change(box(), { target: { value: "later" } });
    fireEvent.keyDown(box(), { key: "Enter", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "later" })));
    fireEvent.change(box(), { target: { value: "later too" } });
    fireEvent.click(screen.getByText("Let it wait"));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "later too" })));
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it("folds and opens the waiting messages in place, and by itself when one needs the person", async () => {
    const message = (id: string, more: object = {}) => ({ id, content: `Message ${id}`, timestamp: Date.now(), state: "queued" as const, ...more });
    const retry = vi.fn();
    const queue = (pendingMessages: object[]) => ({ addOns: { queue: { available: true, authority: "runtime", pendingMessages, retryQueuedMessage: retry } } }) as unknown as Partial<Input>;
    const { rerender } = render(view(chat({}, queue([message("one"), message("two")]))));
    const folded = () => screen.getByText("Message one").closest("[hidden]") !== null;
    expect(folded()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "2 waiting" }));
    expect(folded()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "2 waiting" }));
    expect(folded()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "2 waiting" }));
    expect(folded()).toBe(true);
    rerender(view(chat({}, queue([message("one", { state: "failed", failureReason: "Not delivered" }), message("two")]))));
    expect(await screen.findByText("Not delivered")).toBeTruthy();
    expect(screen.getByRole("button", { name: "1 needs you" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(retry).toHaveBeenCalled());
  });

  const queueActivity: ComposerActivity = { chatId: "c", visit: "c", inFlight: true, backgroundWork: false, stopPhase: "idle", commands: [], queue: null, changedFiles: [{ path: "a.md" }] as never, contextFiles: [] };
  const withWaiting = (ids: string[], more: Partial<ComposerActivity> = {}) => (
    <ChatContractProvider contract={chat()}><ComposerFrame above={null} activity={{ ...queueActivity, ...more,
      queue: { available: true, authority: "runtime", pendingMessages: ids.map((id) => ({ id, clientMessageId: id, content: `Message ${id}`, timestamp: 1, state: "saving" })) } as never }}><ComposerInput /></ComposerFrame></ChatContractProvider>
  );
  const count = () => document.querySelector<HTMLElement>(".lens-composer-strip-right [aria-label$='waiting'], .lens-composer-strip-right [aria-label$='being sent']");
  const reads = (id: string) => { const text = screen.queryByText(`Message ${id}`); return Boolean(text && !text.closest("[hidden]")); };

  it("stands open while messages wait, stays folded until the next one, and closes when none is left", () => {
    const { rerender } = render(withWaiting([]));
    rerender(withWaiting(["one"]));
    expect([count()?.getAttribute("aria-expanded"), reads("one")]).toEqual(["true", true]);
    fireEvent.click(count()!);
    rerender(withWaiting(["one"], { stopPhase: "stopping" }));
    expect(reads("one")).toBe(false);
    rerender(withWaiting(["one", "two"]));
    expect(reads("two")).toBe(true);
    rerender(withWaiting([]));
    expect([count(), document.querySelector(".lens-composer-drawer-body:not([hidden])")]).toEqual([null, null]);
  });

  it("shows the words of a message to an idle agent for as long as they are on their way", () => {
    const { rerender } = render(withWaiting([], { inFlight: false }));
    rerender(withWaiting(["three"], { inFlight: false }));
    expect(reads("three")).toBe(true);
    // The agent begins to work, and ends, while nothing has confirmed the message.
    rerender(withWaiting(["three"]));
    rerender(withWaiting(["three"], { inFlight: false }));
    expect(reads("three")).toBe(true);
    rerender(withWaiting([], { inFlight: false }));
    expect(count()).toBeNull();
  });

  it("shows a waiting message in a chat that is opened with one", () => {
    const { rerender } = render(withWaiting(["here"]));
    expect(reads("here")).toBe(true);
    rerender(withWaiting(["there"], { chatId: "d", visit: "d" }));
    expect(reads("there")).toBe(true);
  });

  it("takes the place of another open list and gives it back", () => {
    const { rerender } = render(withWaiting([]));
    const files = () => screen.getByRole("button", { name: "1 file changed" });
    fireEvent.click(files());
    rerender(withWaiting(["four"]));
    expect([reads("four"), files().getAttribute("aria-expanded")]).toEqual([true, "false"]);
    rerender(withWaiting([]));
    expect(files().getAttribute("aria-expanded")).toBe("true");
  });

  it("offers another try when it did not stop, and opens the files that Lens knows it changed", async () => {
    const stop = vi.fn();
    const activity: ComposerActivity = { chatId: "c", visit: "c", inFlight: false, backgroundWork: false, stopPhase: "failed", commands: [], queue: null, changedFiles: [], contextFiles: [] };
    const show = (more: Partial<ComposerActivity>) => (
      <ChatContractProvider contract={chat({ stop })}><ComposerFrame above={null} activity={{ ...activity, ...more }}><ComposerInput /></ComposerFrame></ChatContractProvider>
    );
    const { rerender } = render(show({}));
    expect(bar().textContent).toBe("It did not stopTry again");
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    rerender(show({ stopPhase: "stopped", backgroundWork: true }));
    expect(bar().textContent).toBe("Stopped, working in background");
    const files = [{ path: "docs/rail.md" }, { path: "src/rail.css" }] as unknown as ComposerActivity["changedFiles"];
    rerender(show({ stopPhase: "idle", changedFiles: files, contextFiles: files }));
    expect(bar().textContent).toBe("Done2files changed");
    fireEvent.click(screen.getByRole("button", { name: "2 files changed" }));
    fireEvent.click(screen.getByText("docs/rail.md"));
    expect(openChatFileInRail).toHaveBeenCalledExactlyOnceWith("docs/rail.md");
  });

  it("keeps an edit of a waiting message while its list is closed, and carries it into no other chat", () => {
    const queue = { available: true, authority: "runtime", editQueuedMessage: vi.fn(), pendingMessages: [{ id: "a", content: "First words", timestamp: 1, state: "queued" }] };
    const shown = (chatId: string) => view(chat({}, { identity: { chatId, scope: "primary" }, addOns: { queue } } as unknown as Partial<Input>));
    const { rerender } = render(shown("one" + visit));
    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit queued message" }), { target: { value: "Better words" } });
    fireEvent.click(screen.getByRole("button", { name: "1 waiting" }));
    fireEvent.click(screen.getByRole("button", { name: "1 waiting" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Edit queued message" }).value).toBe("Better words");
    rerender(shown("two" + visit));
    expect(screen.getByRole("button", { name: "1 waiting" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("textbox", { name: "Edit queued message" })).toBeNull();
  });

  it("names only commands that are reported as running in this turn", () => {
    const call = (command: string, status: string) => ({ id: command, kind: "tool_call", name: "shell", params: { command }, status, timestamp: 1 });
    const rows = [
      { id: "a", kind: "tool_call_group", calls: [call("left over", "running")] },
      { id: "b", kind: "message", role: "user", content: "Go" },
      { id: "c", kind: "tool_call_group", calls: [call("done", "done"), call("npm run build", "running"), { ...call("", "running"), params: {} }] },
    ] as unknown as ChatContract["core"]["transcript"]["rows"];
    expect(runningCommands(rows, true)).toEqual(["npm run build"]);
    expect(runningCommands(rows, false)).toEqual([]);
    render(view(chat({ inFlight: true }, { transcript: { rows, messages: [] } as unknown as Input["transcript"] })));
    fireEvent.click(within(bar()).getByRole("button", { name: "npm run build" }));
    expect(document.querySelector(".lens-composer-drawer")?.textContent).toBe("npm run build");
    expect(bar().textContent).not.toMatch(/changed|left over/);
  });
});

describe("under the box and its menus", () => {
  const select = vi.fn();
  const model = (current: string, readOnly = false): Partial<Input> => ({ addOns: { profile: {
    available: true, activeProfile: null, activeModel: { provider: "opus" }, presentation: { label: "Opus", ...(readOnly ? { readOnly: true } : {}) },
    listModelGroups: async () => [{ provider: "maker", available: true, models: [{ id: "opus", label: "Opus" }] }], setModel: vi.fn(),
    modelOptions: { controls: [
      { id: "effort", label: "Effort", role: "reasoning", current: "high", choices: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], select },
      { id: "mode", label: "Mode", current, choices: [{ id: "default", label: "Default" }, { id: "edits", label: "Edit files", description: "Asks for the rest" }, { id: "plan", label: "Plan" }], select },
    ] },
  } } }) as unknown as Partial<Input>;

  it("shows the project and the model, the permission only when unusual, and no folder", async () => {
    const composer = { workingDirectory: { status: "reported" as const, path: "/work/lens", project: "Lens" } };
    const { rerender } = render(view(chat(composer, model("default"))));
    expect(under().textContent).toBe("LensOpus·High");
    rerender(view(chat(composer, model("edits"))));
    fireEvent.click(within(under()).getByRole("button", { name: "Edit files" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: /Ask first/ })).toBeTruthy();
    expect(within(menu).getByText("Asks for the rest")).toBeTruthy();
    const plan = within(menu).getByRole("menuitemcheckbox", { name: "Plan mode" });
    fireEvent.pointerDown(plan); fireEvent.pointerUp(plan); fireEvent.click(plan);
    expect(select).toHaveBeenCalledWith("plan");
    rerender(view(chat(composer, model("plan"))));
    expect(document.querySelector(".lens-composer-frame-above")?.textContent).toContain("Plan mode");
  });

  it("is one row in a small chat: what happens stands in the line until one writes, and the rest is in the plus menu", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 440, height: 40, top: 0, left: 0, right: 440, bottom: 40, x: 0, y: 0, toJSON() {} });
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() => act(() => this.report(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)));
      }
      unobserve() {}
      disconnect() {}
    });
    const composer = { workingDirectory: { status: "reported" as const, path: "/work/lens", project: "Lens" } };
    render(view(chat({ ...composer, inFlight: true, steer() {} }, model("edits"))));
    await act(async () => undefined);
    const line = () => document.querySelector<HTMLElement>(".lens-composer-line-says")!;
    expect([bar().textContent, line().textContent, line().hidden]).toEqual(["", expect.stringMatching(/^Working/), false]);
    fireEvent.change(box(), { target: { value: "Please" } });
    expect(line().hidden).toBe(true);
    const menu = await openMenu("Add content");
    expect(within(menu).getByRole("menuitem", { name: /Permissions/ }).textContent).toBe("PermissionsEdit files");
    expect(within(menu).getByText("Lens")).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^Model/ }));
    expect(await screen.findByRole("menuitemcheckbox", { name: "Plan mode" })).toBeTruthy();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockRestore();
  });

  it("hides Working in background in the small box on the first character typed when no turn is in flight", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 440, height: 40, top: 0, left: 0, right: 440, bottom: 40, x: 0, y: 0, toJSON() {} });
    vi.stubGlobal("ResizeObserver", class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() => act(() => this.report(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)));
      }
      unobserve() {}
      disconnect() {}
    });
    const hasPendingContent = vi.fn(() => false);
    const contract = chat({ inFlight: false }, { lifecycle: { backgroundWorkActive: true } });
    Object.defineProperty(contract.core.composer, "hasPendingContent", {
      value: hasPendingContent,
      configurable: true,
    });
    render(view(contract));
    await act(async () => undefined);
    const line = () => document.querySelector<HTMLElement>(".lens-composer-line-says")!;
    expect([bar().textContent, line().textContent, line().hidden]).toEqual(["", "Working in background", false]);
    fireEvent.change(box(), { target: { value: "t" } });
    expect(line().hidden).toBe(true);
    fireEvent.change(box(), { target: { value: "th" } });
    const settledRenders = hasPendingContent.mock.calls.length;
    for (const value of ["thi", "this", "this can", "this can remain a backlog"]) {
      fireEvent.change(box(), { target: { value } });
      expect(line().hidden).toBe(true);
    }
    expect(box().value).toBe("this can remain a backlog");
    expect(hasPendingContent.mock.calls.length).toBe(settledRenders);
    fireEvent.change(box(), { target: { value: "" } });
    expect(line().hidden).toBe(false);
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockRestore();
  });

  it("says how much room is left only when it is little, and opens the limits from the plus menu", async () => {
    const compact = vi.fn();
    const left = (remainingPercent: number): Partial<Input> => ({ addOns: { telemetry: {
      context: { remainingPercent, state: "Live" }, usage: { windows: [], state: "Live" },
    } } }) as unknown as Partial<Input>;
    const { rerender } = render(view(chat({ compactAction: { run: compact } as never }, left(75))));
    expect(under().textContent).toBe("");
    const menu = await openMenu("Add content");
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Context and limits/ }));
    fireEvent.click(await screen.findByTestId("composer-context-compact-btn"));
    expect(compact).toHaveBeenCalledTimes(1);
    rerender(view(chat({}, left(12))));
    fireEvent.click(within(under()).getByText("12% left"));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("keeps the terminal, the brief and the mark of the program in the plus menu, and Escape returns to the text", async () => {
    const open = vi.fn(), brief = vi.fn();
    render(view(chat({ terminalDoor: { kind: "agent", label: "Open the terminal", onOpen: open } as never, runtimeMode: "headed", inspectBrief: brief })));
    let menu = await openMenu("Add content");
    expect(within(menu).getAllByRole("menuitem").map((e) => e.textContent)).toEqual([
      expect.stringMatching(/^Add an image/), "Mention someone@", "Link a channel#", "Command or skill/", "Open the terminalHeaded", "Brief",
    ]);
    fireEvent.click(within(menu).getByTestId("composer-terminal-door"));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    menu = await openMenu("Add content");
    fireEvent.click(within(menu).getByTestId("composer-brief-button"));
    await waitFor(() => expect(brief).toHaveBeenCalledTimes(1));
    menu = await openMenu("Add content");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(box()));
    menu = await openMenu("Add content");
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Link a channel/ }));
    await waitFor(() => expect(box().value).toBe("#"));
  });
});
