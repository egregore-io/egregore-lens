// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { ChannelMessageTurn } from "../channelMessage";
import type { NexusUi } from "../runtime";
import { MessageVoice } from "./MessageVoice";
import { ChatQuoteMenu } from "@/ui/features/chat/quotes/ChatQuoteMenu";

const model = { name: "kokoro", type: "text-to-speech", location: "colab", enabled: true, revision: "a".repeat(64) };
const registry = vi.fn(async () => ({ models: [model] }));
vi.mock("../modelRegistry", () => ({ getRegistry: () => registry() }));
const speak = vi.fn(async function* (_backend: unknown, _binding: string, _text: string, _signal: AbortSignal) {
  yield new Uint8Array([1, 2, 3]);
});
vi.mock("../modelHub", () => ({ speakSentence: (...args: Parameters<typeof speak>) => speak(...args) }));
const invoke = vi.fn(async (_verb: string, _args: unknown): Promise<unknown> => ({ warming: false }));
const ui = { ctx: { backend: { invoke } } } as unknown as NexusUi;
const play = () => screen.getAllByRole("button", { name: "Play message" });
const stop = () => screen.getByRole("button", { name: "Stop playback" });
const highlighted = () => Array.from(document.querySelectorAll("[data-speaking]"), el => el.textContent);
const sources: Source[] = [];
const close = vi.fn();
const resume = vi.fn(async () => {});
let playbackTime = 10;
class Source {
  onended: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  connect = vi.fn();
  disconnect = vi.fn();
}

beforeEach(() => {
  playbackTime = 10;
  vi.stubGlobal("AudioContext", class {
    get currentTime() { return playbackTime; }
    resume = resume;
    close = close;
    decodeAudioData = vi.fn().mockResolvedValue({ duration: 1.5 });
    createBufferSource() {
      const source = new Source();
      sources.push(source);
      return source;
    }
  });
});
afterEach(() => {
  document.documentElement.removeAttribute("data-lens-phone");
  window.getSelection()?.removeAllRanges();
  cleanup();
  sources.length = 0;
  invoke.mockReset();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("prepares one visible Codex peer without sending any reply text", async () => {
  const callbacks: (() => void)[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: IntersectionObserverCallback) {
      callbacks.push(() => cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  });
  registry.mockResolvedValueOnce({ models: [{...model, name: "Codex realtime"}] });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="private reply" /></MessageVoice>);
  await screen.findByRole("button", {name:"Play message"});
  await act(async () => callbacks.forEach(call => { call(); call(); }));
  expect(invoke.mock.calls).toEqual([["model_ready", {
    name:"Codex realtime", type:model.type, revision:model.revision, prewarm:true,
  }]]);
  expect(speak).not.toHaveBeenCalled();
});

it("keeps short Codex sentences together without crossing paragraph boundaries", async () => {
  registry.mockResolvedValueOnce({ models: [{...model, name: "Codex realtime"}] });
  render(<MessageVoice ui={ui}>
    <ChatTurn role="assistant" content={"Hello there. Second sentence!\n\nLast one."} />
  </MessageVoice>);
  await screen.findByText("Last one.");
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources).toHaveLength(2));
  expect(speak.mock.calls.map(call => call[2])).toEqual(["Hello there. Second sentence!", "Last one."]);
});

it("schedules sentences before the previous clip ends without advancing the paragraph early", async () => {
  render(<MessageVoice ui={ui}>
    <ChatTurn role="assistant" content={"Hello there. Second sentence!\n\nLast one."} />
  </MessageVoice>);
  await screen.findByText("Last one.");
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources).toHaveLength(3));
  expect(sources.map(source => source.start.mock.calls[0][0])).toEqual([10, 11.5, 13]);
  expect(highlighted()).toEqual(["Hello there. Second sentence!"]);
  act(() => sources[0].onended!());
  expect(highlighted()).toEqual(["Hello there. Second sentence!"]);
  act(() => sources[1].onended!());
  expect(highlighted()).toEqual(["Last one."]);
  act(() => sources[2].onended!());
  expect(close).toHaveBeenCalledOnce();
});

it("receives long audio as individually decoded bounded frames through the model hub", async () => {
  const hub = await vi.importActual<typeof import("../modelHub")>("../modelHub");
  speak.mockImplementationOnce((_, binding, text, signal) =>
    hub.speakSentence(ui.ctx.backend, binding, text, signal));
  const audioBase64 = "AQID".repeat(32000);
  const calls = vi.fn(async (verb: string) => {
    if (verb === "model_ready") return { warming: false };
    if (verb === "model_speak") return { stream: "s1" };
    if (verb === "model_pull") return { audioBase64, done: ++frames === 4, failed: false };
    throw Error("unexpected command");
  });
  let frames = 0;
  invoke.mockImplementation((verb: string) => calls(verb));
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Long audio." /></MessageVoice>);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources).toHaveLength(4));
  expect(invoke).toHaveBeenCalledWith("model_speak", {
    name: "kokoro", revision: model.revision, type: "text-to-speech", text: "Long audio.",
  });
  expect(calls.mock.calls.map(([verb]) => verb)).toEqual(["model_ready", "model_speak", ...Array(4).fill("model_pull")]);
  fireEvent.click(stop());
});

it("starts on the first WAV before the sentence finishes streaming", async () => {
  let release!: () => void;
  speak.mockImplementationOnce(async function* () {
    yield new Uint8Array([1]);
    await new Promise<void>(resolve => { release = resolve; });
    yield new Uint8Array([2]);
  });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="One sentence." /></MessageVoice>);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledWith(10));
  expect(sources).toHaveLength(1);
  await act(async () => release());
  expect(sources[1]?.start).toHaveBeenCalledWith(11.5);
  expect(speak).toHaveBeenCalledOnce();
  act(() => sources[0].onended!());
  expect(close).not.toHaveBeenCalled();
  act(() => sources[1].onended!());
  expect(close).toHaveBeenCalledOnce();
});

it("keeps bounded lookahead and stops every queued audio buffer on cancel", async () => {
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content={"Another sentence. ".repeat(100)} /></MessageVoice>);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources.length).toBeGreaterThan(1));
  expect(sources.length).toBeLessThanOrEqual(4);
  fireEvent.click(stop());
  for (const source of sources) {
    expect(source.stop).toHaveBeenCalledOnce();
    expect(source.disconnect).toHaveBeenCalledOnce();
    expect(source.onended).toBeNull();
  }
});

it.each(["desktop", "phone"])("reads the entire reply in order from a single action-row control on %s", async device => {
  if (device === "phone") document.documentElement.setAttribute("data-lens-phone", "");
  render(<MessageVoice ui={ui}><ChatTurn role="assistant"
    content={"First\n\n**Second** [label](https://example.org)\n\nLast"} /></MessageVoice>);
  await screen.findByText("Last");
  const button = screen.getByRole("button", { name: "Play message" });
  expect(button.closest(".lens-chat-action-row")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Play from paragraph" })).toBeNull();
  fireEvent.click(button);
  await waitFor(() => expect(sources).toHaveLength(3));
  expect(speak.mock.calls.map(call => call[2])).toEqual(["First", "Second label", "Last"]);
  expect(invoke).toHaveBeenCalledOnce();
  expect(highlighted()).toEqual(["First"]);
  act(() => sources[0]!.onended!());
  expect(highlighted()).toEqual(["Second label"]);
  act(() => sources[1]!.onended!());
  expect(highlighted()).toEqual(["Last"]);
  expect(stop()).toBe(button);
  fireEvent.click(button);
  expect(sources[2]?.stop).toHaveBeenCalledOnce();
  expect(highlighted()).toEqual([]);
});

it("ends stalled browser audio unlock with an actionable error, before sending any text", async () => {
  resume.mockImplementationOnce(() => new Promise<void>(() => {}));
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Speech" /></MessageVoice>);
  vi.useFakeTimers();
  fireEvent.click(play()[0]!);
  expect(resume).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(5500); });
  expect(screen.getByText("Voice unavailable")).toBeTruthy();
  expect(close).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it("omits phone speakers, paragraph controls and Play menu items for delivered or unproved authors", async () => {
  document.documentElement.setAttribute("data-lens-phone", "");
  render(<MessageVoice ui={ui}>
    <ChatQuoteMenu enabled quotable={() => true} onQuote={vi.fn()} messageText={() => "Mine"}>
      <div data-chat-row-id="operator">
        <ChatTurn role="user" content="Mine" metadata={{ outgoingStatus: "delivered" }} />
      </div>
    </ChatQuoteMenu>
    <ChannelMessageTurn role="assistant" content="Missing sender kind" metadata={{ author: { name: "Operator" } }} />
    <ChannelMessageTurn role="assistant" content="Unnamed sender" metadata={{ author: { kind: "human" } }} />
    <ChatTurn role="assistant" content="Malformed human" metadata={{ author: { kind: "human" } }} />
  </MessageVoice>);
  await screen.findByText("Missing sender kind");
  expect(screen.queryAllByRole("button", { name: /Play (?:message|from paragraph)/ })).toHaveLength(0);
  fireEvent.contextMenu(screen.getByText("Mine"), { button: 2 });
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: "Play message" })).toBeNull();
});

it("respects links and selections and requires a separate Play tap on the phone", async () => {
  document.documentElement.setAttribute("data-lens-phone", "");
  render(<MessageVoice ui={ui}><ChannelMessageTurn role="assistant" metadata={{ author: { name: "Implementer", kind: "agent" } }}
    content={"First [label](https://example.org)\n\nLast"} /></MessageVoice>);
  const link = await screen.findByText("label");
  const p = link.closest("p")!;
  fireEvent.click(link);
  window.getSelection()!.selectAllChildren(p);
  fireEvent.click(p);
  await act(async () => {});
  expect(invoke).not.toHaveBeenCalled();
  window.getSelection()!.removeAllRanges();
  expect(p.hasAttribute("data-voice-revealed")).toBe(false);
  fireEvent.click(p);
  await act(async () => {});
  expect(invoke).not.toHaveBeenCalled();
  expect(p.hasAttribute("data-voice-revealed")).toBe(false);
  expect(screen.queryByRole("button", { name: "Play from paragraph" })).toBeNull();
  const button = screen.getByRole("button", { name: "Play message" });
  fireEvent.click(button);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  expect(stop()).toBe(button);
  fireEvent.click(stop());
  expect(sources[0]?.stop).toHaveBeenCalledOnce();
});

it("keeps the active paragraph and binding through row metadata updates", async () => {
  const chat = (timestamp: number) => <MessageVoice ui={ui}>
    <ChatTurn role="assistant" timestamp={timestamp} content={"First\n\nLast"} />
  </MessageVoice>;
  const view = render(chat(1));
  await screen.findByText("Last");
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  view.rerender(chat(2));
  expect(sources[0]?.stop).not.toHaveBeenCalled();
  expect(highlighted()).toEqual(["First"]);
  act(() => sources[0]!.onended!());
  await waitFor(() => expect(sources[1]?.start).toHaveBeenCalledOnce());
  expect(speak.mock.calls[1][2]).toBe("Last");
  expect(highlighted()).toEqual(["Last"]);
});

it("starts the next passage before the first stream ends and stops both", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  speak.mockImplementationOnce(async function* () {
    yield new Uint8Array([1]);
    await held;
  });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content={"First\n\nSecond\n\nThird"} /></MessageVoice>);
  await screen.findByText("Third");
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources).toHaveLength(1));
  expect(speak.mock.calls.map(call => call[2])).toEqual(["First", "Second"]);
  fireEvent.click(stop());
  expect(speak.mock.calls.every(call => call[3].aborted)).toBe(true);
  await act(async () => release());
  expect(sources).toHaveLength(1);
  expect(speak).toHaveBeenCalledTimes(2);
});

it("continues beyond the audio lookahead window without another tap", async () => {
  const paragraphs = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"];
  render(<MessageVoice ui={ui}>
    <ChatTurn role="assistant" content={paragraphs.join("\n\n")} />
  </MessageVoice>);
  await screen.findByText("Seven");
  const button = screen.getByRole("button", { name: "Play message" });
  fireEvent.click(button);
  await waitFor(() => expect(sources).toHaveLength(4));
  for (const [i, paragraph] of paragraphs.entries()) {
    expect(stop()).toBe(button);
    expect(highlighted()).toEqual([paragraph]);
    expect(sources[i].start).toHaveBeenCalledWith(playbackTime);
    playbackTime += 1.5;
    await act(async () => sources[i].onended!());
  }
  expect(speak.mock.calls.map(call => call[2])).toEqual(paragraphs);
  expect(invoke).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(play()).toEqual([button]);
  expect(highlighted()).toEqual([]);
});

it("reads only this reply's prose and list items in order with no menu shortcut", async () => {
  render(<MessageVoice ui={ui}>
    <ChatQuoteMenu enabled quotable={() => true} onQuote={vi.fn()} messageText={() => "First\n\nSecond"}>
      <div data-chat-row-id="row"><ChatTurn role="assistant"
        content={"First\n\n- Alpha\n- Beta\n\nSecond"} /></div>
    </ChatQuoteMenu>
    <ChatTurn role="assistant" content="Another row" />
  </MessageVoice>);
  await screen.findByText("Second");
  expect(play()).toHaveLength(2);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources).toHaveLength(4));
  expect(speak.mock.calls.map(call => call[2])).toEqual(["First", "Alpha", "Beta", "Second"]);
  for (const [index, text] of ["First", "Alpha", "Beta", "Second"].entries()) {
    expect(highlighted()).toEqual([text]);
    await act(async () => sources[index]!.onended!());
  }
  expect(close).toHaveBeenCalledOnce();
  fireEvent.contextMenu(screen.getByText("First"), { button: 2 });
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: "Play message" })).toBeNull();
});

it.each([
  ["fenced code", "~~~js\nrun()\n~~~", /run\(\)/, "pre"],
  ["indented code", "    example()", /example\(\)/, "pre"],
  ["table", "| Header |\n| --- |\n| Cell |", /Header.*Cell/s, "table"],
  ["mixed", "Start\n\n~~~js\nrun()\n~~~\n\n| Header |\n| --- |\n| Cell |\n\nFinish", /Start.*run\(\).*Header.*Cell.*Finish/s, "p"],
] as const)("includes %s in the assistant reply", async (_, content, expected, firstBlock) => {
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content={content} /></MessageVoice>);
  await waitFor(() => expect(document.querySelector(firstBlock)).toBeTruthy());
  fireEvent.click(await screen.findByRole("button", { name: "Play message" }));
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  expect(document.querySelector(firstBlock + "[data-speaking]")).toBeTruthy();
  for (let i = 0; i < sources.length; i++) {
    await act(async () => sources[i].onended!());
  }
  const spoken = speak.mock.calls.map(call => call[2]).join(" ");
  expect(spoken).toMatch(expected);
  expect(spoken).not.toMatch(/~~~|---/);
  expect(close).toHaveBeenCalledOnce();
});

it("offers playback only on settled assistant replies, including channel and DM rows", async () => {
  render(<>
    <ChatTurn role="assistant" content="No owner" />
    <MessageVoice ui={ui}>
      <ChatTurn role="assistant" content="Settled" />
      <ChatTurn role="user" content="Mine" />
      <ChatTurn role="system" content="System" />
      <ChatTurn role="notification" content="Notice" />
      <ChatTurn role="tool" content="Tool output" />
      <ChatTurn role="assistant" content="Growing" streaming />
      <ChatTurn role="user" content=" " />
      <ChannelMessageTurn role="user" content="Post" metadata={{ nexus: { mode: "thread" } }} />
      <ChannelMessageTurn role="assistant" content="Other human" metadata={{ author: { name: "Operator", kind: "human" } }} />
      <ChannelMessageTurn role="assistant" content="Alert" metadata={{ author: { name: "Board", kind: "notification" } }} />
      <ChannelMessageTurn role="assistant" content="Direct" metadata={{ nexus: { mode: "dm" }, author: { name: "Implementer", kind: "agent" } }} />
    </MessageVoice>
  </>);
  expect(play()).toHaveLength(2);
  await screen.findByText("Direct");
  expect(screen.queryByRole("button", { name: "Play from paragraph" })).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("sends only plain body text in bounded sequential chunks, then releases the player", async () => {
  const text = "x".repeat(511) + "😀";
  render(<MessageVoice ui={ui}>
    <ChatTurn role="assistant" content={text + " **bold** [guide](https://private.invalid)"} />
  </MessageVoice>);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith("model_ready", expect.objectContaining({ type: "text-to-speech", name: "kokoro" }));
  expect(stop()).toBeTruthy();
  act(() => sources[0]!.onended!());
  await waitFor(() => expect(sources[1]?.start).toHaveBeenCalledOnce());
  const chunks = speak.mock.calls.map(([, binding, sentence]) => {
    expect(binding).toBe(speak.mock.calls[0][1]);
    expect(sentence.length).toBeLessThanOrEqual(240);
    expect(sentence).not.toMatch(/[\uD800-\uDBFF]$/);
    return sentence;
  });
  expect(chunks.join("")).toBe(text + " bold guide");
  act(() => sources[1]!.onended!());
  act(() => sources[2]!.onended!());
  expect(close).toHaveBeenCalledOnce();
  expect(play()).toHaveLength(1);
});

it("stops a pending request, replaces another row and disposes on unmount", async () => {
  let release!: () => void;
  speak.mockImplementationOnce(async function* () {
    await new Promise<void>(resolve => { release = resolve; });
    yield new Uint8Array([1]);
  });
  const view = render(<MessageVoice ui={ui}>
    <ChatTurn role="assistant" content="One" />
    <ChannelMessageTurn role="assistant" content="Two" metadata={{ author: { name: "Implementer", kind: "agent" } }} />
  </MessageVoice>);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(speak).toHaveBeenCalledOnce());
  fireEvent.click(stop());
  expect(speak.mock.calls[0][3].aborted).toBe(true);
  await act(async () => release());
  expect(sources).toHaveLength(0);
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  fireEvent.click(play()[0]!);
  expect(sources[0]?.stop).toHaveBeenCalledOnce();
  await waitFor(() => expect(sources[1]?.start).toHaveBeenCalledOnce());
  view.unmount();
  expect(sources[1]?.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(3);
});

it("reports an unavailable voice without exposing the backend error, and allows retry", async () => {
  invoke.mockRejectedValueOnce(Error("private provider detail"));
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Hello" /></MessageVoice>);
  fireEvent.click(play()[0]!);
  expect(await screen.findByText("Voice unavailable")).toBeTruthy();
  expect(document.body.textContent).not.toContain("private provider detail");
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  fireEvent.click(stop());
  expect(sources[0]?.stop).toHaveBeenCalledOnce();
});

it("never sends text without a valid binding", async () => {
  registry.mockResolvedValueOnce({ models: [] });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Private" /></MessageVoice>);
  fireEvent.click(play()[0]!);
  expect(await screen.findByText("Voice unavailable")).toBeTruthy();
  expect(speak).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("cancels a pending warm-up without sending text", async () => {
  invoke.mockResolvedValueOnce({ warming: true });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Hello" /></MessageVoice>);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(play()[0]!); });
  fireEvent.click(stop());
  await vi.advanceTimersByTimeAsync(6000);
  expect(invoke).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("does not redirect pending speech when the configured model changes", async () => {
  invoke.mockResolvedValueOnce({ warming: true }).mockRejectedValueOnce(Error("stale revision"));
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Hello" /></MessageVoice>);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(play()[0]!); });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByText("Voice unavailable")).toBeTruthy();
  expect(invoke.mock.calls.map(([verb]) => verb)).toEqual(["model_ready", "model_ready"]);
  expect(speak).not.toHaveBeenCalled();
});

it("waits for a cold start and plays once without a second tap", async () => {
  invoke.mockResolvedValueOnce({ warming: true });
  render(<MessageVoice ui={ui}><ChatTurn role="assistant" content="Hello" /></MessageVoice>);
  fireEvent.click(await screen.findByRole("button", { name: "Play message" }));
  expect(await screen.findByText("Voice starting…")).toBeTruthy();
  expect(invoke).toHaveBeenCalledOnce();
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce(), { timeout: 4000 });
  expect(invoke.mock.calls.map(([verb]) => verb)).toEqual(["model_ready", "model_ready"]);
  expect(speak).toHaveBeenCalledOnce();
  fireEvent.click(stop());
  expect(close).toHaveBeenCalledOnce();
  expect(document.querySelector("[data-speaking]")).toBeNull();
});

it("cancels playback on pagehide, source changes and tab deactivation", async () => {
  const chat = (epoch: number, active = true) => <MessageVoice ui={ui} epoch={epoch} active={active}>
    <ChatTurn role="assistant" content="Same text" />
  </MessageVoice>;
  const view = render(chat(1));
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[0]?.start).toHaveBeenCalledOnce());
  act(() => { window.dispatchEvent(new Event("pagehide")); });
  expect(sources[0]?.stop).toHaveBeenCalledOnce();
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[1]?.start).toHaveBeenCalledOnce());
  view.rerender(chat(2));
  expect(sources[1]?.stop).toHaveBeenCalledOnce();
  fireEvent.click(play()[0]!);
  await waitFor(() => expect(sources[2]?.start).toHaveBeenCalledOnce());
  view.rerender(chat(2, false));
  expect(sources[2]?.stop).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(3);
});
