// @vitest-environment jsdom
// Silence for repeating status banners. Silence hides a KIND of
// banner in every chat (and the phone), until its state changes or for a set
// time; it leaves a dot in the chat header with Unsilence. Dismiss stays per
// chat.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { makeConversation } from "./components/Conversation";
import { makeFramedConversation } from "./laneHeader";
import type { PluginContext, SurfaceRenderProps } from "./plugin-api";
import { NexusUi } from "./runtime";
import {
  BANNER_SILENCE_STORAGE_KEY,
  isBannerSilenced,
  readBannerSilences,
  resetBannerSilencesForTest,
  resetSilencedBannerFramesForTest,
  silenceBannerKind,
  useBannerSilences,
} from "./bannerSilence";
import {
  bannerErrorClass,
  historyOutageSignature,
  liveQueueSignature,
  recordingPausedSignature,
} from "./components/conversationBanners";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));
vi.mock("@/ui/terminal/TerminalPane", () => ({
  TerminalPane: () => <div data-testid="terminal-pane-stub" />,
}));

const gateway = "http://127.0.0.1:7777";
const agents = {
  one: { agentId: "a_one", sessionId: "s_one" },
  two: { agentId: "a_two", sessionId: "s_two" },
} as const;
type AgentName = keyof typeof agents;
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  window.localStorage.clear();
  resetBannerSilencesForTest();
  resetSilencedBannerFramesForTest();
});

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mountTwoChats(initial: Partial<Record<AgentName, string | null>>) {
  const warnings: Record<AgentName, string | null> = { one: null, two: null, ...initial };
  let consumeSessionStream: ((event: unknown) => void) | undefined;
  let seq = 0;
  const agentFor = (args?: Record<string, unknown>): AgentName =>
    args && (args.agentId === agents.two.agentId || args.target === "two") ? "two" : "one";
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status":
        return { configured: true, connected: true, gatewayUrl: gateway, writeAuthenticated: true, recordingMode: "gateway" };
      case "members":
        return {
          members: (Object.keys(agents) as AgentName[]).map((name) => ({
            name, ...agents[name], agent: "claude", presence: "online",
          })),
        };
      case "threads": return { threads: [] };
      case "runtimes":
      case "agent_runtimes": return { runtimes: [] };
      case "observe_tail": return { events: [], turnActive: false };
      case "session_transcript":
        return {
          events: [{ id: `saved-${agentFor(args)}`, role: "agent", when: 1, text: "saved reply" }],
          recording_warning: warnings[agentFor(args)],
        };
      case "commands": return { harness: "claude", catalogVersion: "t", commands: [] };
      default: return {};
    }
  });
  const ctx = {
    backend: { invoke },
    events: {
      on: (channel: string, handler: (event: unknown) => void) => {
        if (channel === "session-stream") consumeSessionStream = handler;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    },
    nav: { openSurface: vi.fn() },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Framed = makeFramedConversation(ui, makeConversation(ui));
  const frame = (name: AgentName) => {
    const params = { mode: "session", target: name, ...agents[name], gatewayUrl: gateway };
    return (
      <SurfaceFrame
        key={name}
        frameKey={`lane-${name}`}
        placement="main"
        title={name}
        policy={() => ({ placement: "main", title: name, handlers: {} })}
      >
        <div data-testid={`chat-${name}`}>
          <Framed {...({ params, active: true, updateParams: () => {} } as unknown as SurfaceRenderProps)} />
        </div>
      </SurfaceFrame>
    );
  };
  render(<>{frame("one")}{frame("two")}</>);
  await act(async () => {});
  const update = async (name: AgentName, warning: string | null) => {
    warnings[name] = warning;
    seq += 1;
    await act(async () => {
      consumeSessionStream?.({
        op: "transcript_updated",
        session: name,
        laneKey: ui.sessionLaneKey(name, { ...agents[name], gatewayUrl: gateway }),
        agentId: agents[name].agentId,
        runtimeSessionId: agents[name].sessionId,
        gateway,
        latestSeq: seq,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  return { ui, update };
}

const chat = (name: AgentName) => within(screen.getByTestId(`chat-${name}`));
const banner = (name: AgentName) => chat(name).queryByTestId("recording-warning-banner");
const frameOf = (name: AgentName) =>
  screen.getByTestId(`chat-${name}`).closest(".lens-surface-frame") as HTMLElement | null
    ?? screen.getByTestId(`chat-${name}`).parentElement!.parentElement!;
const dotIn = (name: AgentName) =>
  within(frameOf(name)).queryByTestId("nexus-silenced-banner-dot");

function chooseSilence(name: AgentName, label: string) {
  const trigger = chat(name).getByTestId("nexus-banner-silence");
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
}

const CODE_A = "Gateway recording retryable: upstream_unavailable";
const CODE_B = "Gateway recording terminal: destination_lost";

describe("state signatures", () => {
  it("names the state, not the chat: ids, URLs and numbers fold; reason codes stay", () => {
    expect(recordingPausedSignature(CODE_A)).toBe("gateway recording retryable: upstream_unavailable");
    expect(recordingPausedSignature(CODE_A)).not.toBe(recordingPausedSignature(CODE_B));
    expect(historyOutageSignature("GET http://127.0.0.1:7777/v1/sessions/s_012345670091/history 504"))
      .toBe(historyOutageSignature("GET http://127.0.0.1:7777/v1/sessions/s_0123456789ab/history 504"));
    expect(bannerErrorClass("no_recorder")).toBe("no_recorder");
    expect(liveQueueSignature("degraded", "gateway timeout after 30s"))
      .toBe(liveQueueSignature("degraded", "gateway timeout after 45s"));
  });
});

describe("Silence on status banners", () => {
  it("silence hides the kind in every chat and leaves a header dot in each", async () => {
    await mountTwoChats({ one: CODE_A, two: CODE_A });
    await waitFor(() => expect(banner("one")).not.toBeNull());
    expect(banner("two")).not.toBeNull();

    chooseSilence("one", "Until it changes");

    await waitFor(() => expect(banner("one")).toBeNull());
    expect(banner("two")).toBeNull();
    await waitFor(() => expect(dotIn("one")).not.toBeNull());
    expect(dotIn("two")).not.toBeNull();
    expect(dotIn("one")!.getAttribute("aria-label")).toBe("Recording paused (silenced)");
    // Lens-wide record, persisted for the next launch.
    expect(JSON.parse(window.localStorage.getItem(BANNER_SILENCE_STORAGE_KEY)!).record["recording-paused"].silence.mode)
      .toBe("until-change");
  });

  it("a state change brings it back; recovering then failing again does too", async () => {
    const { update } = await mountTwoChats({ one: CODE_A, two: CODE_A });
    await waitFor(() => expect(banner("one")).not.toBeNull());
    chooseSilence("one", "Until it changes");
    await waitFor(() => expect(banner("one")).toBeNull());

    // Same state again: still silenced.
    await update("one", CODE_A);
    expect(banner("one")).toBeNull();

    // A different code: the silence ends, the banner is back in every chat.
    await update("one", CODE_B);
    await waitFor(() => expect(banner("one")?.textContent).toContain("destination_lost"));
    expect(readBannerSilences()["recording-paused"]).toBeUndefined();
    await waitFor(() => expect(banner("two")).not.toBeNull());

    // Silence again, then the condition clears and recurs with the same code.
    chooseSilence("one", "Until it changes");
    await waitFor(() => expect(banner("one")).toBeNull());
    await update("one", null);
    await waitFor(() => expect(readBannerSilences()["recording-paused"]).toBeUndefined(), { timeout: 2500 });
    await update("one", CODE_B);
    await waitFor(() => expect(banner("one")).not.toBeNull(), { timeout: 2500 });
  });

  it("the dot shows the message and Unsilence brings the banners back", async () => {
    await mountTwoChats({ one: CODE_A, two: CODE_A });
    await waitFor(() => expect(banner("one")).not.toBeNull());
    chooseSilence("two", "For 1 hour");
    await waitFor(() => expect(dotIn("one")).not.toBeNull());

    fireEvent.click(dotIn("one")!);
    const popover = await screen.findByTestId("nexus-silenced-banner-popover");
    expect(popover.textContent).toContain("Recording paused");
    expect(popover.textContent).toContain("upstream_unavailable");
    expect(popover.textContent).toMatch(/Silenced until/);

    fireEvent.click(within(popover).getByRole("button", { name: "Unsilence" }));
    await waitFor(() => expect(banner("one")).not.toBeNull());
    expect(banner("two")).not.toBeNull();
    await waitFor(() => expect(dotIn("one")).toBeNull());
    expect(dotIn("two")).toBeNull();
    // Unsilence is kept as a tombstone so it propagates to other devices.
    expect(JSON.parse(window.localStorage.getItem(BANNER_SILENCE_STORAGE_KEY)!).record["recording-paused"].silence)
      .toBeNull();
  });

  it("Dismiss is still per chat and records no silence", async () => {
    await mountTwoChats({ one: CODE_A, two: CODE_A });
    await waitFor(() => expect(banner("one")).not.toBeNull());
    fireEvent.click(chat("one").getByRole("button", { name: "Dismiss recording warning" }));
    expect(banner("one")).toBeNull();
    expect(banner("two")).not.toBeNull();
    expect(dotIn("one")).toBeNull();
    expect(readBannerSilences()).toEqual({});
  });

  it("works when local storage fails: the session copy wins", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    await mountTwoChats({ one: CODE_A, two: CODE_A });
    await waitFor(() => expect(banner("one")).not.toBeNull());
    chooseSilence("one", "For today");
    await waitFor(() => expect(banner("one")).toBeNull());
    expect(banner("two")).toBeNull();
  });
});

function SilenceProbe({ signature }: { signature: string }) {
  const silences = useBannerSilences();
  return (
    <span data-testid="probe">
      {isBannerSilenced(silences, "recording-paused", signature, Date.now()) ? "silenced" : "shown"}
    </span>
  );
}

describe("timed silences (fake timers)", () => {
  it("For 1 hour ends after an hour", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 17, 10, 0, 0) });
    resetBannerSilencesForTest();
    render(<SilenceProbe signature="a" />);
    act(() => silenceBannerKind("recording-paused", "hour", "a"));
    expect(screen.getByTestId("probe").textContent).toBe("silenced");
    // A timed silence holds across state changes.
    act(() => vi.advanceTimersByTime(59 * 60 * 1000));
    expect(screen.getByTestId("probe").textContent).toBe("silenced");
    act(() => vi.advanceTimersByTime(61 * 1000));
    expect(screen.getByTestId("probe").textContent).toBe("shown");
    expect(readBannerSilences()).toEqual({});
  });

  it("For today ends at local midnight", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 17, 22, 30, 0) });
    resetBannerSilencesForTest();
    render(<SilenceProbe signature="a" />);
    act(() => silenceBannerKind("recording-paused", "today", "a"));
    act(() => vi.advanceTimersByTime(89 * 60 * 1000)); // 23:59
    expect(screen.getByTestId("probe").textContent).toBe("silenced");
    act(() => vi.advanceTimersByTime(2 * 60 * 1000)); // 00:01 next day
    expect(screen.getByTestId("probe").textContent).toBe("shown");
  });

  it("a silence written by another Lens window is read here (storage event)", () => {
    render(<SilenceProbe signature="a" />);
    expect(screen.getByTestId("probe").textContent).toBe("shown");
    const record = { "recording-paused": { silence: { mode: "until-change", signature: "a", until: null, silencedAt: 1 }, updatedAt: 1 } };
    window.localStorage.setItem(BANNER_SILENCE_STORAGE_KEY, JSON.stringify({ record, unsent: [] }));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: BANNER_SILENCE_STORAGE_KEY }));
    });
    expect(screen.getByTestId("probe").textContent).toBe("silenced");
  });
});
