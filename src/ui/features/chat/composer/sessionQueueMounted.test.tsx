// @vitest-environment jsdom
//
// T-969: the native composer's queue strip (AuxiliaryChatBar) mounted over the
// production session queue: the chat port's queue comes from the real turn
// actions and navigation over one session queue store (the
// sessionQueuePane harness), so its row controls act on the real store and
// the real drain. A held (failed) client row is the user's own input: it is
// never dismissed on a timer, and only an explicit Retry or Remove ends it.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  backend,
  driver,
  usePane,
  type Backend,
  type Pane,
} from "@/stores/session/sessions/runtime/__tests__/sessionQueuePane";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";

const port = vi.hoisted(() => ({ chat: null as unknown }));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }),
  }),
}));
vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({ chat: { respondControl: vi.fn() } }),
  useLensRuntimeOptional: () => ({ chat: { respondControl: vi.fn() } }),
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => port.chat,
}));
vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPort: () => ({ getScaffold: () => undefined }),
}));
vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(),
}));
vi.mock("./ProjectScopeBar", () => ({
  ProjectScopeBar: () => <div data-testid="project-scope-bar" />,
}));

import { AuxiliaryChatBar } from "./AuxiliaryChatBar";

function contractFor(pane: Pane): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: { chatId: "main", scope: "primary", sessionId: pane.sessionId },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: { mode: "stream", readonly: false, submit: vi.fn(), stop: vi.fn() },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight: false,
        ready: true,
        status: "ready",
      },
    },
    addOns: {
      ...unavailable,
      queue: {
        available: true,
        authority: "client",
        pendingMessages: pane.pending,
        removeQueuedMessage: (id: string) => pane.turn.removeQueued(id),
        retryQueuedMessage: (id: string) => pane.turn.retryQueued(id),
        sendQueuedMessages: (ids?: string[]) => pane.turn.sendQueuedNow(ids),
      },
    },
  });
}

/** The pane, its chat port (as SessionStoreProvider maps it) and the strip. */
function mountStrip(api: Backend) {
  let current!: Pane;
  function Host() {
    const pane = usePane(api);
    current = pane;
    port.chat = {
      sessionId: pane.sessionId,
      activeSessionMeta: null,
      inFlight: false,
      overseerStatus: null,
      pendingMessages: pane.pending,
      removeQueuedMessage: pane.turn.removeQueued,
      retryQueuedMessage: pane.turn.retryQueued,
      sendQueuedMessages: pane.turn.sendQueuedNow,
      snapshot: null,
      stop: vi.fn(),
      toolCalls: [],
    };
    return (
      <ChatContractProvider contract={contractFor(pane)}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }
  render(<Host />);
  return driver(api, () => current);
}

const rowFor = (text: string) =>
  screen.getByText(text).closest(".lens-composer-queue-row") as HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("native composer queue strip over the session queue", () => {
  async function heldQ1(api: Backend) {
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    // A's drain of q1 is refused: q1 is held as failed ahead of q2.
    api.refuseNext.count = 1;
    await h.finish("sess-a");
    expect(h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued"])).toEqual([
      ["q1", "failed"],
      ["q2", "queued"],
    ]);
    return h;
  }

  it("a held (failed) row stays past the full auto-dismiss window and q2 is never released", async () => {
    const api = backend();
    const h = await heldQ1(api);
    expect(within(rowFor("q1")).getByText("Failed")).toBeTruthy();
    // Well past the 5 s dismissal plus its exit animation.
    await h.settle(12_000);
    expect(rowFor("q1").getAttribute("data-dismissing")).toBe("false");
    expect(h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued"])).toEqual([
      ["q1", "failed"],
      ["q2", "queued"],
    ]);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
  });

  it("explicit Retry queues the held row again in order; A's drain then sends q1 then q2, once each", async () => {
    const api = backend();
    const h = await heldQ1(api);
    await act(async () => {
      fireEvent.click(within(rowFor("q1")).getByRole("button", { name: "Retry" }));
    });
    await h.settle(400);
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
    expect(h.queueOf("sess-a")).toEqual([]);
  });

  it("explicit Remove drops only the held row; q2 then drains", async () => {
    const api = backend();
    const h = await heldQ1(api);
    await act(async () => {
      fireEvent.click(
        within(rowFor("q1")).getByRole("button", { name: "Remove failed message" }),
      );
    });
    await h.settle(400);
    expect(screen.queryByText("q1")).toBeNull();
    expect(h.sentTo("sess-a")).toEqual(["a1", "q2"]);
  });

  it("a row whose send is in flight offers no dismiss on a client queue", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    const gate = {
      promise: new Promise<void>(() => {}),
      resolve() {},
      reject() {},
    };
    api.sendGates.push(gate);
    await h.finish("sess-a");
    expect(within(rowFor("q1")).getByText("Dispatching")).toBeTruthy();
    expect(within(rowFor("q1")).queryByRole("button")).toBeNull();
  });
});

describe("a lost reply is delivery-unknown: shown, held, never retried", () => {
  const states = (h: ReturnType<typeof mountStrip>) =>
    h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued", row.deliveryEvidence ?? null]);

  it("drain route: q1 accepted but its reply lost stays visible with no Retry, through q1's own turn and navigation; q2 stays held; Remove releases q2", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    api.loseReplyNext.count = 1;
    await h.finish("sess-a");
    // The backend ran q1; the renderer only saw a timeout.
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    expect(states(h)).toEqual([
      ["q1", "failed", "ack_pending_uncertain"],
      ["q2", "queued", null],
    ]);
    expect(within(rowFor("q1")).getByText("Delivery unknown")).toBeTruthy();
    expect(within(rowFor("q1")).queryByRole("button", { name: "Retry" })).toBeNull();
    // q1's real turn ends; then the user leaves A and comes back.
    await h.finish("sess-a");
    await h.open("sess-b");
    await h.open("sess-a");
    await h.settle(12_000);
    expect(within(rowFor("q1")).getByText("Delivery unknown")).toBeTruthy();
    expect(within(rowFor("q1")).queryByRole("button", { name: "Retry" })).toBeNull();
    // The action boundary refuses a retry too: no second q1 can be dispatched.
    act(() => {
      h.pane().turn.retryQueued(h.queueOf("sess-a")[0]!.id);
    });
    await h.settle(2000);
    expect(states(h)[0]).toEqual(["q1", "failed", "ack_pending_uncertain"]);
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    // Explicit removal is the user's decision; q2 then drains, once.
    await act(async () => {
      fireEvent.click(within(rowFor("q1")).getByRole("button", { name: "Remove failed message" }));
    });
    await h.settle(400);
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
  });

  it("send-now route (Send all): q1's inject accepted but its reply lost is delivery-unknown, no Retry, q2 never sent past it", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    // The runtime enqueues q1; its reply is lost (main's invoke timeout).
    api.injectNext.push("lose");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(400);
    expect(api.injects.map((inject) => inject.text)).toEqual(["q1"]);
    expect(states(h)).toEqual([
      ["q1", "failed", "ack_pending_uncertain"],
      ["q2", "queued", null],
    ]);
    expect(within(rowFor("q1")).queryByRole("button", { name: "Retry" })).toBeNull();
    // Send all again: the delivery-unknown head is a barrier.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(400);
    await h.finish("sess-a");
    await h.open("sess-b");
    await h.open("sess-a");
    await h.settle(2000);
    expect(api.runtime.chat.injectMessage).toHaveBeenCalledTimes(1);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(states(h)[0]).toEqual(["q1", "failed", "ack_pending_uncertain"]);
  });

  it("Send all with a held head sends nothing behind it", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    await h.send("q3");
    api.refuseNext.count = 1;
    await h.finish("sess-a");
    expect(states(h).map((row) => row[1])).toEqual(["failed", "queued", "queued"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(2000);
    expect(api.runtime.chat.injectMessage).not.toHaveBeenCalled();
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
    expect(states(h).map((row) => row[0])).toEqual(["q1", "q2", "q3"]);
  });

  it("Send all never sends a queued message's text without its images: it stays queued, then the drain sends it whole", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    const image = { path: "/tmp/shot.png", media_kind: "image" as const, mime_type: "image/png" };
    await act(async () => {
      void h.pane().turn.send("look at this", undefined, [image]).catch(() => undefined);
    });
    await h.send("q2");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(400);
    expect(api.runtime.chat.injectMessage).not.toHaveBeenCalled();
    const queued = h.queueOf("sess-a");
    expect(queued.map((row) => [row.content, row.state ?? "queued"])).toEqual([
      ["look at this", "queued"],
      ["q2", "queued"],
    ]);
    expect(queued[0]!.attachments).toEqual([image]);
    await h.finish("sess-a");
    const delivered = api.sends.filter((send) => send.text === "look at this");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.attachments).toEqual([image]);
  });
});

describe("only the backend's typed refusal, carried by the transport, proves non-admission", () => {
  const states = (h: ReturnType<typeof mountStrip>) =>
    h.queueOf("sess-a").map((row) => [row.content, row.state ?? "queued", row.deliveryEvidence ?? null]);

  it("drain route: an ordinary error after admission, worded like a refusal, stays delivery-unknown: no Retry, no second q1", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    api.ordinaryErrorAfterAdmitNext.count = 1;
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    expect(states(h)).toEqual([
      ["q1", "failed", "ack_pending_uncertain"],
      ["q2", "queued", null],
    ]);
    expect(within(rowFor("q1")).queryByRole("button", { name: "Retry" })).toBeNull();
    act(() => {
      h.pane().turn.retryQueued(h.queueOf("sess-a")[0]!.id);
    });
    await h.finish("sess-a");
    await h.open("sess-b");
    await h.open("sess-a");
    await h.settle(2000);
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    expect(states(h)[0]).toEqual(["q1", "failed", "ack_pending_uncertain"]);
  });

  it("send-now route: an ordinary error after the enqueue, worded like a refusal, stays delivery-unknown: no Retry, nothing more injected", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    api.injectNext.push("ordinary");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(400);
    expect(api.injects.map((inject) => inject.text)).toEqual(["q1"]);
    expect(states(h)).toEqual([
      ["q1", "failed", "ack_pending_uncertain"],
      ["q2", "queued", null],
    ]);
    expect(within(rowFor("q1")).queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.finish("sess-a");
    await h.settle(2000);
    expect(api.injects.map((inject) => inject.text)).toEqual(["q1"]);
    expect(h.sentTo("sess-a")).toEqual(["a1"]);
  });

  it("send-now route: the typed refusal crosses the wire, keeps Retry, and Retry delivers q1 exactly once", async () => {
    const api = backend();
    const h = mountStrip(api);
    await h.open("sess-a");
    await h.send("a1");
    await h.send("q1");
    await h.send("q2");
    api.injectNext.push("refuse");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Send all/ }));
    });
    await h.settle(400);
    expect(api.injects).toEqual([]);
    expect(states(h)).toEqual([
      ["q1", "failed", null],
      ["q2", "queued", null],
    ]);
    await act(async () => {
      fireEvent.click(within(rowFor("q1")).getByRole("button", { name: "Retry" }));
    });
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1"]);
    await h.finish("sess-a");
    await h.finish("sess-a");
    expect(h.sentTo("sess-a")).toEqual(["a1", "q1", "q2"]);
  });
});
