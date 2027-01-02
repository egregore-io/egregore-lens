// @vitest-environment jsdom
//
// each window or pane that shows a session is the
// OWNER of that session. Real Nexus conversations, each bound to its own
// session, sit in separate panes. Each pane's Brief acts on ITS session only,
// wide or folded, whatever its placement. Nexus has no safe per-session
// project field yet, so every pane's project picker is unavailable with its
// reason and never writes, not even for two sessions of the same agent.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import type { SurfacePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { makeConversation } from "./components/Conversation";
import type { PluginContext } from "./plugin-api";
import { describeDesigns, plusRows, press } from "@/testing/composerDesigns";
import { NexusUi } from "./runtime";

const lensProjects = vi.hoisted(() => ({
  list: async () => ({
    projects: [
      { id: "proj-egregore", name: "Egregore" },
      { id: "proj-lens", name: "Lens" },
    ],
  }),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => ({
    projects: lensProjects,
    providers: { list: async () => ({ groups: [] }) },
  }),
}));

const gateway = "http://127.0.0.1:7777";

type Lane = { pane?: string; name: string; agentId: string; sessionId: string; node?: string };
const ONE: Lane = { name: "one", agentId: "a_one", sessionId: "s_one" };
const TWO: Lane = { name: "two", agentId: "a_two", sessionId: "s_two" };
const PEER: Lane = { name: "peer", agentId: "a_peer", sessionId: "s_peer", node: "laptop" };
// Two sessions of the SAME agent: an older retained session and the current one.
const SAME_A: Lane = { pane: "a", name: "one", agentId: "a_one", sessionId: "s_a" };
const SAME_B: Lane = { pane: "b", name: "one", agentId: "a_one", sessionId: "s_b" };

// Every measured element reports the pane width.
let paneWidth = 0;
const WIDE = 900;
const NARROW = 360;
const disposers: Array<() => void> = [];

beforeEach(() => {
  paneWidth = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      // A browser tells the size once, right after it was asked to watch.
      observe(target: Element) {
        queueMicrotask(() => act(() => this.report(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this as unknown as ResizeObserver)));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        width: paneWidth,
        height: 40,
        top: 0,
        left: 0,
        right: paneWidth,
        bottom: 40,
        x: 0,
        y: 0,
        toJSON() {},
      }) as DOMRect,
  );
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** One NexusUi, its real backend seam mocked at `invoke`, and one real
 *  Conversation per pane. */
async function mountPanes(panes: readonly { lane: Lane; placement: SurfacePlacement }[], width: number) {
  paneWidth = width;
  const lanes = panes.map((pane) => pane.lane);
  // The roster lists each agent once, on its latest session.
  const rosterLanes = [...new Map(lanes.map((lane) => [lane.agentId, lane])).values()];
  let retired = false;
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status":
        return {
          configured: true,
          connected: true,
          gatewayUrl: gateway,
          writeAuthenticated: true,
          recordingMode: "gateway",
        };
      case "members":
        return {
          members: (retired ? [] : rosterLanes).map((lane) => ({
            name: lane.name,
            agentId: lane.agentId,
            sessionId: lane.sessionId,
            agent: "claude",
            presence: "online",
            ...(lane.node ? { node: lane.node, remote: true } : {}),
          })),
        };
      case "runtimes":
        return {
          runtimes: (retired ? [] : lanes).map((lane) => ({
            agentId: lane.agentId,
            runtimeId: lane.sessionId,
            active: true,
            harness: "claude",
            transport: "pty",
            presence: "online",
            startedAt: 1000,
            ...(lane.node ? {} : { cwd: "/repo" }),
          })),
        };
      case "runtime_watch": {
        const watchId = typeof args?.watchId === "string" ? args.watchId : "";
        const agentId = typeof args?.agentId === "string" ? args.agentId : "";
        const matched = (retired ? [] : lanes)
          .filter((lane) => lane.agentId === agentId && !lane.node)
          .map((lane) => ({
            agentId: lane.agentId,
            runtimeId: lane.sessionId,
            active: true,
            harness: "claude",
            transport: "pty",
            presence: "online",
            startedAt: 1000,
            cwd: "/repo",
          }));
        queueMicrotask(() => {
          const handlers = eventListeners.get("runtime-snapshot");
          if (!handlers) return;
          for (const handler of handlers) {
            handler({
              watchId,
              gatewayUrl: gateway,
              agentId,
              kind: "connecting",
              connectionGeneration: 1,
              subscriptionId: watchId,
            });
            handler({
              watchId,
              gatewayUrl: gateway,
              agentId,
              kind: "frame",
              connectionGeneration: 1,
              subscriptionId: watchId,
              frame: {
                subscriptionId: watchId,
                agentId,
                sequence: 1,
                t: "runtime.snapshot",
                runtimes: matched,
              },
            });
          }
        });
        return { ok: true };
      }
      case "threads":
        return { threads: [] };
      case "observe_tail":
        return { events: [], turnActive: false };
      case "session_transcript":
        return { events: [] };
      case "queue_snapshot":
        return { target: "one", sessionId: "s_one", commands: [], seq: 0, revision: 0 };
      case "commands":
        return { harness: "claude", catalogVersion: "v1", commands: [] };
      default:
        return {};
    }
  });
  const openSurface = vi.fn();
  const eventListeners = new Map<string, Set<(event: unknown) => void>>();
  const ctx = {
    backend: { invoke },
    events: {
      on: (name: string, listener: (event: unknown) => void) => {
        let set = eventListeners.get(name);
        if (!set) {
          set = new Set();
          eventListeners.set(name, set);
        }
        set.add(listener);
        return Object.assign(() => { set?.delete(listener); }, { ready: Promise.resolve() });
      },
    },
    nav: { openSurface },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;

  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const tree = (shown: readonly { lane: Lane; placement: SurfacePlacement }[]) => (
    <>
      {shown.map(({ lane, placement }) => (
        <section key={lane.pane ?? lane.name} data-pane={lane.pane ?? lane.name}>
          <SurfaceFrame
            frameKey={`nexus-${lane.pane ?? lane.name}`}
            placement={placement}
            title={lane.name}
            policy={() => ({ placement, title: lane.name, handlers: {} })}
          >
            <Conversation
              active
              params={{
                mode: "session",
                target: lane.name,
                agentId: lane.agentId,
                sessionId: lane.sessionId,
                gatewayUrl: gateway,
                ...(lane.node ? { node: lane.node } : {}),
              }}
              updateParams={() => {}}
            />
          </SurfaceFrame>
        </section>
      ))}
    </>
  );
  const view = render(tree(panes));
  /** Show these tabs instead (a tab switch unmounts the others). */
  const show = async (shown: readonly { lane: Lane; placement: SurfacePlacement }[]) => {
    view.rerender(tree(shown));
    await act(async () => {});
  };
  await act(async () => {});
  const retire = () =>
    act(async () => {
      retired = true;
      await ui.store.refresh();
    });
  return { invoke, openSurface, retire, show };
}

const pane = (name: string) => document.querySelector(`[data-pane="${name}"]`) as HTMLElement;
/** Any backend call that could record a project anywhere. */
const projectWrites = (invoke: ReturnType<typeof vi.fn>) =>
  invoke.mock.calls.filter(([verb]) => /project|metadata/i.test(String(verb)));
const UNAVAILABLE = "Nexus cannot save a project for one session yet";

function openMore(name: string) {
  const trigger = within(pane(name)).getByRole("button", { name: "More session controls" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  return within(screen.getByTestId("composer-overflow-menu"));
}

describe("each Nexus pane owns its session's project and Brief", () => {
  it("two wide panes on two sessions of the same agent: neither picker writes", async () => {
    const { invoke } = await mountPanes(
      [
        { lane: SAME_A, placement: "main" },
        { lane: SAME_B, placement: "rail" },
      ],
      WIDE,
    );
    for (const name of ["a", "b"]) {
      const picker = within(pane(name)).getByTestId("composer-project-picker") as HTMLButtonElement;
      expect(picker.disabled).toBe(true);
      expect(picker.title).toContain(UNAVAILABLE);
      fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
      expect(screen.queryByText("Project scope")).toBeNull();
    }
    expect(projectWrites(invoke)).toHaveLength(0);
  });

  it("two folded panes on two sessions of the same agent: the More entry is unavailable and writes nothing", async () => {
    const { invoke } = await mountPanes(
      [
        { lane: SAME_A, placement: "split" },
        { lane: SAME_B, placement: "window" },
      ],
      NARROW,
    );
    for (const name of ["a", "b"]) {
      expect(within(pane(name)).queryByTestId("composer-project-picker")).toBeNull();
      const entry = openMore(name).getByTestId("composer-overflow-project-picker");
      expect(entry.getAttribute("data-disabled")).not.toBeNull();
      expect(entry.textContent).toContain(UNAVAILABLE);
      fireEvent.click(entry);
      expect(screen.queryByText("Project scope")).toBeNull();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    }
    expect(projectWrites(invoke)).toHaveLength(0);
  });

  it("a retired session's stale picker still sends no write", async () => {
    const { invoke, retire } = await mountPanes([{ lane: SAME_A, placement: "rail" }], WIDE);
    await retire();
    const picker = within(pane("a")).queryByTestId("composer-project-picker") as HTMLButtonElement | null;
    if (picker) {
      expect(picker.disabled).toBe(true);
      fireEvent.pointerDown(picker, { button: 0, ctrlKey: false });
    }
    expect(screen.queryByText("Project scope")).toBeNull();
    expect(projectWrites(invoke)).toHaveLength(0);
  });

  it("a peer lane says honestly that its Brief and project live on its own machine", async () => {
    const { invoke, openSurface } = await mountPanes([{ lane: PEER, placement: "rail" }], WIDE);
    const brief = within(pane("peer")).getByRole("button", { name: "Session brief" }) as HTMLButtonElement;
    expect(brief.disabled).toBe(true);
    expect(brief.title).toBe("A peer lane's Brief opens on its own machine");
    const picker = within(pane("peer")).getByTestId("composer-project-picker") as HTMLButtonElement;
    expect(picker.disabled).toBe(true);
    expect(picker.title).toContain("A peer lane's project is set on its own machine");
    expect(within(pane("peer")).queryByTestId("composer-terminal-door")).toBeNull();
    fireEvent.click(brief);
    expect(openSurface).not.toHaveBeenCalled();
    expect(projectWrites(invoke)).toHaveLength(0);
  });
});

describeDesigns("each Nexus pane opens its own Brief", (design) => {
  it.each([
    ["main", WIDE],
    ["rail", WIDE],
    ["rail", NARROW],
    ["window", NARROW],
  ] as const)(
    "the Brief of a %s pane at %ipx opens that session's Brief in the rail, never in place of the chat",
    async (placement, width) => {
      const { openSurface } = await mountPanes(
        [
          { lane: ONE, placement },
          { lane: TWO, placement: placement === "main" ? "rail" : "main" },
        ],
        width,
      );
      // story 2 (narrow design): the Brief button never folds; it stays on
      // the bar at every width.
      await press(design, "brief", pane("one"));
      await waitFor(() =>
        expect(openSurface).toHaveBeenCalledWith(
          "nexus-agent-brief",
          expect.objectContaining({ target: "one", agentId: "a_one", sessionId: "s_one" }),
          expect.anything(),
        ),
      );
      expect(openSurface).not.toHaveBeenCalledWith(
        "nexus-agent-brief",
        expect.objectContaining({ agentId: "a_two" }),
        expect.anything(),
      );
      expect(screen.queryByTestId("nexus-side-chat-brief")).toBeNull();
      expect(screen.queryByTestId("nexus-conversation-brief")).toBeNull();
    },
  );

  it("a peer lane says that its Brief opens on its own machine", async () => {
    const { openSurface } = await mountPanes([{ lane: PEER, placement: "rail" }], WIDE);
    const reason = "A peer lane's Brief opens on its own machine";
    if (design === "framed") {
      expect(await plusRows(pane("peer"))).toContain(reason);
      return;
    }
    const brief = within(pane("peer")).getByRole("button", { name: "Session brief" }) as HTMLButtonElement;
    expect([brief.disabled, brief.title]).toEqual([true, reason]);
    fireEvent.click(brief);
    expect(openSurface).not.toHaveBeenCalled();
  });
});

describe("a session pane opens on its own transcript", () => {
  // Ported from index.test.tsx's retired "session mode opens ON the
  // transcript (the brief rides the right rail)" case: its placement half is
  // retired; its load checks stay.
  it("reads its live tail once and starts no 2 s poll", async () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    const { invoke } = await mountPanes([{ lane: ONE, placement: "main" }], WIDE);
    await act(async () => {});
    expect(invoke.mock.calls.filter(([verb]) => verb === "observe_tail")).toHaveLength(1);
    expect(intervalSpy.mock.calls.some(([, delay]) => delay === 2000)).toBe(false);
  });
});

// story 2: a chat tab owns its chat. A Nexus chat tab's draft lives in
// the one draft registry under its tab (surface) id: switching to another
// tab and back restores it, and it never shows in another chat's tab.
describe("a Nexus chat tab keeps its own draft across tab switches", () => {
  const box = () => document.querySelector("textarea") as HTMLTextAreaElement;
  it("A's draft is not shown in B, B keeps its own, and returning to A restores A's", async () => {
    const tabA = { lane: ONE, placement: "main" as const };
    const tabB = { lane: TWO, placement: "main" as const };
    const { show } = await mountPanes([tabA], WIDE);
    fireEvent.change(box(), { target: { value: "draft for one" } });
    await show([tabB]);
    expect(box().value).toBe("");
    fireEvent.change(box(), { target: { value: "draft for two" } });
    await show([tabA]);
    expect(box().value).toBe("draft for one");
    await show([tabB]);
    expect(box().value).toBe("draft for two");
  });

  // a plain open replaces main's one thing, closing the replaced
  // chat's tab; reopening that chat makes a new tab, which gets its draft back
  // from the registry by the chat's identity.
  it("a chat replaced in main and reopened in a new tab gets its own draft back", async () => {
    const { show } = await mountPanes([{ lane: ONE, placement: "main" }], WIDE);
    fireEvent.change(box(), { target: { value: "draft for one" } });
    await show([{ lane: TWO, placement: "main" }]);
    expect(box().value).toBe("");
    await show([{ lane: { ...ONE, pane: "one-reopened" }, placement: "main" }]);
    expect(box().value).toBe("draft for one");
  });

  it("a tab moved to another pane placement keeps its draft", async () => {
    const { show } = await mountPanes([{ lane: ONE, placement: "main" }], WIDE);
    fireEvent.change(box(), { target: { value: "moving draft" } });
    await show([{ lane: ONE, placement: "rail" }]);
    expect(box().value).toBe("moving draft");
  });
});
