// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { LENS_NEEDS_YOU_REFRESH_EVENT } from "@/lib/protocol";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import type { NeedsYouItem, NeedsYouListResult } from "@/runtime/types/projects";
import type { WaitingAgentRequest } from "@/ports/attention";

const decisionCard = vi.hoisted(() => ({ props: [] as unknown[], onAnswer: null as null | (() => void) }));
vi.mock("./ProjectNeedsYouPanel", () => ({
  DecisionOverlayCard: (props: { decisionRef: string; projectId: string | null; allPages?: boolean }) => {
    decisionCard.props.push(props);
    return (
      <article className="lens-decision-card" aria-label={`Decision ${props.decisionRef}`}>
        <button type="button" onClick={() => decisionCard.onAnswer?.()}>Approve A</button>
      </article>
    );
  },
}));

// The host's comment delivery is the DM door the chat's direct AskUser answers use.
const delivery = vi.hoisted(() => ({
  rosterTargets: [] as unknown[],
  send: null as unknown as (...args: unknown[]) => Promise<unknown>,
}));
vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/extensions/host")>();
  return {
    ...actual,
    useProjectCommentDelivery: () => ({
      targets: [],
      rosterTargets: delivery.rosterTargets,
      projectManagerLinkId: null,
      ownerLinkId: null,
      unavailableReason: null,
      send: (...args: unknown[]) => delivery.send(...args),
    }),
  };
});

import { NEEDS_YOU_DONE_HOLD_MS, NeedsYouBadge } from "./NeedsYouBadge";

const T0 = Date.UTC(2026, 11, 16, 8, 0, 0);

function item(id: string, type: NeedsYouItem["type"], extra: Partial<NeedsYouItem> = {}): NeedsYouItem {
  return {
    id,
    ref: id,
    type,
    status: "open",
    project_id: "lens",
    project_name: "Lens",
    agent_id: "a_peer",
    agent_name: "peer",
    reason: `Reason ${id}`,
    detail: "",
    link: "",
    dedupe_key: id,
    version_key: "",
    created_at: T0,
    updated_at: T0,
    revision: 1,
    request_count: 1,
    resolved_at: null,
    resolved_by: null,
    resolution_reason: "",
    decision: null,
    conversation: null,
    action: null,
    metadata: {},
    ...extra,
  };
}

const decision = item("ny_dec", "decision", {
  agent_name: "navigator",
  reason: "Sync default for new projects?",
  created_at: T0 - 2 * 3_600_000,
  decision: {
    id: "dec_1", ref: "D-14", context: "New projects start with sync on.", area: "sync",
    options: [], recommended_key: "a", recommendation: "Off until asked", revision: 3,
  },
});
const conversation = item("ny_chat", "conversation", {
  agent_id: "a_tech",
  agent_name: "Tech",
  reason: "Relay reconnect",
  detail: "Drop the queued frames on reconnect, or replay them?",
  created_at: T0 - 40 * 60_000,
  conversation: {
    agent_id: "a_tech", agent_name: "Tech", session_id: "s_tech", message_id: "m_0123456789abcdef0123456789abcdef", link: "",
    gateway_url: null, ask_user: null, ask_user_set_id: null,
  },
});
const GATEWAY = "http://127.0.0.1:4300";
const asking = item("ny_ask", "conversation", {
  agent_id: "a_tech",
  agent_name: "Tech",
  reason: "Relay reconnect",
  created_at: T0 - 40 * 60_000,
  conversation: {
    agent_id: "a_tech", agent_name: "Tech", session_id: "s_tech", message_id: "m_ask", link: "",
    gateway_url: GATEWAY,
    ask_user_set_id: "Q-7",
    ask_user: {
      set_id: "Q-7",
      mode: "interactive",
      expires_at: null,
      questions: [{
        id: "reconnect",
        header: "Reconnect",
        question: "Drop the queued frames on reconnect, or replay them?",
        multi_select: false,
        options: [
          { label: "Replay them", description: "Keeps order; may double-send.", recommended: true },
          { label: "Drop them", description: "Nothing duplicated; frames lost.", recommended: false },
        ],
      }],
    },
  },
});
const architectOnGateway = {
  linkId: "tech",
  recipient: { projectId: null, kind: "nexus.agent", source: GATEWAY, targetId: "a_tech" },
  direct: { providerId: "lens.nexus", gatewayUrl: `${GATEWAY}/`, agentId: "a_tech", node: null },
  unlinked: true,
  label: "Tech",
  state: "online",
};
const command = item("ny_cmd", "action", {
  reason: "Needs a command run",
  created_at: T0 - 12 * 60_000,
  action: { action_kind: "command", command: "npx playwright install chromium", cwd: "~/Projects/egregore-nexus", sign_in_url: null, link: "" },
});

const systemSignIn = item("ny_login", "action", {
  agent_name: "nexus",
  agent_id: "",
  reason: "agy (acc_work) needs sign-in",
  metadata: { requesterKind: "system", harness: "agy", accountLabel: "Personal Google", accountRef: "acc_work" },
  action: { action_kind: "sign_in", sign_in_url: null, command: "agy login", cwd: null, link: "" },
});

function result(items: NeedsYouItem[]): NeedsYouListResult {
  const count = (type: NeedsYouItem["type"]) => items.filter((entry) => entry.type === type).length;
  return {
    items,
    counts: { total: items.length, decision: count("decision"), conversation: count("conversation"), action: count("action") },
    has_more: false,
    limit: 50,
  };
}

function permission(key: string, openedAtMs: number): WaitingAgentRequest {
  return {
    key,
    kind: "command",
    title: "git push origin main",
    agent: { name: "Bot", harnessLabel: "Claude" },
    projectId: "lens",
    openedAtMs,
    control: {
      id: key, key, purpose: "tool_permission", targetId: "bot", sessionId: "s_bot", audience: "user",
      instructions: "git push origin main", allowedActions: ["allow", "reject"], metadata: {}, placement: "dock",
      resolution: null,
      presentation: {
        kind: "permission", kicker: "Bot · claude", title: "Bash",
        details: { command: "git push origin main", previewLine: "git push origin main" },
        actionLabels: { allow: "Allow", reject: "Reject" },
        actionTones: { allow: "primary", reject: "danger" },
      },
      respond: vi.fn(async () => {}),
    },
    quickActions: { allow: "allow", deny: "reject" },
  };
}

let open: NeedsYouItem[];
const listNeedsYou = vi.fn(async () => result(open));
type Resolved = {
  cleared: boolean;
  item: null;
  verification: { status: "verified" | "failed" | "unverified" | "skipped"; detail: string; checker: string; checked_at: number } | null;
  agent_notified: boolean;
  agent_notify_error: string | null;
};
const clearedResult = (extra: Partial<Resolved> = {}): Resolved => ({
  cleared: true, item: null, verification: null, agent_notified: true, agent_notify_error: null, ...extra,
});
let resolveAnswer: (input: { id?: string; force?: boolean }) => Resolved = () => clearedResult();
const resolveNeedsYou = vi.fn(async (input: { id?: string; force?: boolean }) => {
  const answer = resolveAnswer(input);
  if (answer.cleared) open = open.filter((entry) => entry.id !== input.id);
  return answer;
});

function wrap(children: ReactNode) {
  const runtime = createTestRuntime({
    actionItems: { listNeedsYou, resolveNeedsYou } as never,
  });
  return <LensRuntimeProvider runtime={runtime}>{children}</LensRuntimeProvider>;
}

const pill = () => screen.getByRole("button", { name: /^Needs you/ });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: T0 });
  open = [];
  listNeedsYou.mockClear();
  resolveNeedsYou.mockClear();
  resolveAnswer = () => clearedResult();
  decisionCard.props = [];
  decisionCard.onAnswer = null;
  delivery.rosterTargets = [];
  delivery.send = vi.fn(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "msg_1" }));
  localStorage.clear();
  document.documentElement.dataset.lensMobile = "true";
  document.documentElement.dataset.lensPhone = "true";
  vi.stubGlobal("matchMedia", vi.fn(() => ({
    matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensMobile;
  delete document.documentElement.dataset.lensPhone;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("NeedsYouBadge", () => {
  it("keeps HTTP sign-in in the browser", async () => {
    const external = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      open = [{ ...systemSignIn, action: { ...systemSignIn.action!, sign_in_url: "http://example.test/login" } }];
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Open sign-in" }));
      await waitFor(() => expect(external).toHaveBeenCalledWith("http://example.test/login", "_blank", "noopener,noreferrer"));
    } finally {
      external.mockRestore();
    }
  });

  it("uses the system icon in a question card", async () => {
    open = [{ ...asking, metadata: { requesterKind: "system" } }];
    render(wrap(<NeedsYouBadge requests={[]} />));
    fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
    const frame = screen.getByTestId("interactive-element-frame");
    expect(within(frame).getByRole("button", { name: "1 question from System" })).toBeTruthy();
    expect(frame.querySelector(".lens-ask-avatar.lucide-shield")).toBeTruthy();
  });

  it("is hidden at zero items: no pill, no false count", async () => {
    render(wrap(<NeedsYouBadge requests={[]} />));
    await waitFor(() => expect(listNeedsYou).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: /^Needs you/ })).toBeNull();
  });

  it("counts backend items and live agent prompts together", async () => {
    open = [command];
    const { rerender } = render(wrap(<NeedsYouBadge requests={[]} />));
    await waitFor(() => expect(pill().getAttribute("aria-label")).toContain("Needs you: 1 · peer · Needs a command run"));
    open = [decision, conversation, command];
    act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: {} })));
    rerender(wrap(<NeedsYouBadge requests={[permission("perm", T0)]} />));
    await waitFor(() => expect(pill().getAttribute("aria-label")).toMatch(/^Needs you: 4 ·/));
  });

  it("re-reads the list on every refresh event", async () => {
    open = [command];
    render(wrap(<NeedsYouBadge requests={[]} />));
    await screen.findByRole("button", { name: /^Needs you/ });
    open = [decision, command];
    act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: { id: "ny_dec" } })));
    await waitFor(() => expect(listNeedsYou).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(pill().getAttribute("aria-label")).toMatch(/^Needs you: 2 ·/));
    open = [];
    act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: { resync: true } })));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Needs you/ })).toBeNull());
  });

  it("opens on the oldest, answers a decision in its own card, and moves on once it clears", async () => {
    open = [decision, command];
    render(wrap(<NeedsYouBadge requests={[]} />));
    fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
    const panel = screen.getByRole("dialog", { name: "Needs you" });
    expect(panel.textContent).toContain("oldest first");
    expect(await within(panel).findByRole("article", { name: "Decision D-14" })).toBeTruthy();
    expect(decisionCard.props.at(-1)).toMatchObject({ decisionRef: "D-14", projectId: "lens", allPages: true });
    expect(within(panel).getByText("1/2")).toBeTruthy();
    // answerActionDecision clears the item server-side; the lane says refresh.
    decisionCard.onAnswer = () => {
      open = [command];
      window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: { id: "ny_dec" } }));
    };
    fireEvent.click(within(panel).getByRole("button", { name: "Approve A" }));
    expect(await within(panel).findByText("npx playwright install chromium")).toBeTruthy();
    expect(within(panel).queryByText("1/2")).toBeNull();
  });

  it("Done resolves a command item and the badge folds away when nothing is left", async () => {
    open = [command];
    render(wrap(<NeedsYouBadge requests={[]} />));
    fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
    const panel = screen.getByRole("dialog", { name: "Needs you" });
    expect(within(panel).getByText("~/Projects/egregore-nexus")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(resolveNeedsYou).toHaveBeenCalledWith({ resolved_by: "operator", id: "ny_cmd", resolution_reason: "done" }));
    // The cleared result shows on its row for a moment first.
    expect(await within(panel).findByText("Done, not verified")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(NEEDS_YOU_DONE_HOLD_MS + 10));
    expect(await within(panel).findByText("All clear")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(800));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Needs you" })).toBeNull());
    expect(screen.queryByRole("button", { name: /^Needs you/ })).toBeNull();
  });

  it("jumps to the asking message in the agent's chat", async () => {
    open = [conversation];
    const opened = vi.fn((event: Event) => {
      (event as CustomEvent<{ handled?: boolean }>).detail.handled = true;
    });
    window.addEventListener("lens:plugin-nav-open-surface", opened);
    try {
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      expect(within(panel).getByText("“Drop the queued frames on reconnect, or replay them?”")).toBeTruthy();
      fireEvent.click(within(panel).getByRole("button", { name: "Open chat at this question" }));
      await waitFor(() => expect(opened).toHaveBeenCalledOnce());
      expect((opened.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({
        extensionId: "lens.nexus",
        surfaceId: "nexus-conversation",
        params: {
          mode: "session", target: "Tech", agentId: "a_tech", sessionId: "s_tech",
          focusMessage: "m_0123456789abcdef0123456789abcdef",
        },
      });
      // No gateway_url: today's behaviour, the connected Gateway.
      expect((opened.mock.calls[0]![0] as CustomEvent).detail.params).not.toHaveProperty("gatewayUrl");
      expect(screen.queryByRole("dialog", { name: "Needs you" })).toBeNull();
    } finally {
      window.removeEventListener("lens:plugin-nav-open-surface", opened);
    }
  });

  it("carries a live agent prompt (the old toast) with the composer's own Allow / Reject row", async () => {
    const request = permission("perm", T0 - 60_000);
    open = [command];
    render(wrap(<NeedsYouBadge requests={[request]} />));
    await waitFor(() => expect(pill().getAttribute("aria-label")).toMatch(/^Needs you: 2 ·/));
    fireEvent.click(pill());
    const panel = screen.getByRole("dialog", { name: "Needs you" });
    // Oldest first, and open on the agent that has stopped.
    expect(within(panel).getByText("2/2")).toBeTruthy();
    expect(within(panel).getByText("Bot · claude")).toBeTruthy();
    // The composer's own layout: the one-line command preview, its labels and icons.
    expect(within(panel).getByRole("button", { name: "git push origin main" }).className).toContain("lens-composer-auxbar-perm-oneline");
    const allow = within(panel).getByRole("button", { name: "Allow" });
    expect(allow.querySelector("svg")).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Reject" }).querySelector("svg")).toBeTruthy();
    fireEvent.click(allow);
    await waitFor(() => expect(request.control.respond).toHaveBeenCalled());
    expect(vi.mocked(request.control.respond).mock.calls[0]![0]).toBe("allow");
  });

  describe("an AskUser question set", () => {
    function captureOpen() {
      const opened = vi.fn((event: Event) => {
        (event as CustomEvent<{ handled?: boolean }>).detail.handled = true;
      });
      window.addEventListener("lens:plugin-nav-open-surface", opened);
      return { opened, stop: () => window.removeEventListener("lens:plugin-nav-open-surface", opened) };
    }

    it("draws the chat's own AskUser card from ask_user, not the quoted fallback", async () => {
      open = [asking];
      delivery.rosterTargets = [architectOnGateway];
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      const frame = within(panel).getByTestId("interactive-element-frame");
      expect(frame.getAttribute("data-placement")).toBe("dock");
      expect(within(frame).getByTestId("ask-user-element")).toBeTruthy();
      expect(within(frame).getByRole("button", { name: "1 question from Tech" })).toBeTruthy();
      expect(within(frame).getByText("Drop the queued frames on reconnect, or replay them?")).toBeTruthy();
      expect(within(frame).getByRole("radio", { name: /Replay them\s*Recommended/ })).toBeTruthy();
      expect(within(frame).getByRole("button", { name: "Interactive" })).toBeTruthy();
      expect(within(panel).queryByText(/^“/)).toBeNull();
      expect(within(panel).getByRole("button", { name: "Open chat at this question" })).toBeTruthy();
    });

    it("sends the answers the chat's way (operator DM on the item's Gateway) and the item clears", async () => {
      open = [asking];
      delivery.rosterTargets = [architectOnGateway];
      // The operator's reply clears the agent's conversation items server-side.
      delivery.send = vi.fn(async () => {
        open = [];
        return { status: "accepted", providerId: "lens.nexus", messageId: "msg_1" };
      });
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      fireEvent.click(within(panel).getByRole("radio", { name: /Replay them/ }));
      fireEvent.click(within(panel).getByRole("button", { name: "Send answers" }));
      await waitFor(() => expect(delivery.send).toHaveBeenCalledOnce());
      const [target, message] = vi.mocked(delivery.send).mock.calls[0]! as unknown as [typeof architectOnGateway, { text: string; key: string }];
      expect(target).toBe(architectOnGateway);
      expect(message.text.split("\n")[0]).toBe("[lens_ask_user Q-7 · answers]");
      expect(message.text).toContain("Reconnect: Replay them");
      expect(message.text).toContain(JSON.stringify({ status: "accept", answers: { reconnect: "Replay them" } }));
      expect(await within(panel).findByText("All clear")).toBeTruthy();
    });

    it("says why and offers only the jump when the agent isn't on the item's Gateway", async () => {
      // Its own item id: drafts and outcomes are kept per item, like a chat's.
      open = [{ ...asking, id: "ny_ask_far", dedupe_key: "ny_ask_far" }];
      delivery.rosterTargets = [{ ...architectOnGateway, direct: { ...architectOnGateway.direct, gatewayUrl: "http://127.0.0.1:4100" } }];
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      expect(within(panel).getByRole("note").textContent).toBe("The agent isn't on the connected Gateway. Open the chat to answer.");
      expect(within(panel).queryByRole("button", { name: "Send answers" })).toBeNull();
      expect((within(panel).getByRole("radio", { name: /Replay them/ }) as HTMLButtonElement).disabled).toBe(true);
      expect(within(panel).getByRole("button", { name: "Open chat at this question" })).toBeTruthy();
    });

    it("keeps the quoted fallback when the item has only a set id", async () => {
      open = [item("ny_ref", "conversation", {
        agent_name: "Tech",
        reason: "Relay reconnect",
        detail: "Drop the queued frames on reconnect, or replay them?",
        conversation: {
          agent_id: "a_tech", agent_name: "Tech", session_id: "s_tech", message_id: "m_ref", link: "",
          gateway_url: GATEWAY, ask_user: null, ask_user_set_id: "Q-7",
        },
      })];
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      expect(within(panel).getByText("“Drop the queued frames on reconnect, or replay them?”")).toBeTruthy();
      expect(within(panel).queryByTestId("interactive-element-frame")).toBeNull();
    });

    it("jumps on the item's own Gateway, from the button and from the card's Jump to message", async () => {
      open = [asking];
      delivery.rosterTargets = [architectOnGateway];
      const { opened, stop } = captureOpen();
      try {
        render(wrap(<NeedsYouBadge requests={[]} />));
        fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
        fireEvent.click(within(screen.getByRole("dialog", { name: "Needs you" })).getByRole("button", { name: "Jump to message" }));
        await waitFor(() => expect(opened).toHaveBeenCalledOnce());
        expect((opened.mock.calls[0]![0] as CustomEvent).detail.params).toMatchObject({
          mode: "session", target: "Tech", agentId: "a_tech", sessionId: "s_tech", gatewayUrl: GATEWAY, focusMessage: "m_ask",
        });
        fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
        fireEvent.click(within(screen.getByRole("dialog", { name: "Needs you" })).getByRole("button", { name: "Open chat at this question" }));
        await waitFor(() => expect(opened).toHaveBeenCalledTimes(2));
        expect((opened.mock.calls[1]![0] as CustomEvent).detail.params).toMatchObject({ gatewayUrl: GATEWAY });
      } finally {
        stop();
      }
    });
  });

  describe("a checked Done", () => {
    const check = (status: "verified" | "failed", detail: string) => ({ status, detail, checker: "command", checked_at: T0 });

    it("keeps the item when the check fails, says why, and Mark done anyway forces it", async () => {
      open = [command];
      resolveAnswer = (input) => input.force
        ? clearedResult({ verification: null })
        : { ...clearedResult(), cleared: false, verification: check("failed", "chromium is not installed under ~/.cache/ms-playwright") };
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
      expect((await within(panel).findByRole("alert")).textContent).toBe("Not done yet: chromium is not installed under ~/.cache/ms-playwright");
      expect(within(panel).getByText("npx playwright install chromium")).toBeTruthy();
      expect(within(panel).getByRole("button", { name: "Check again" })).toBeTruthy();
      fireEvent.click(within(panel).getByRole("button", { name: "Mark done anyway" }));
      await waitFor(() => expect(resolveNeedsYou).toHaveBeenLastCalledWith({ resolved_by: "operator", id: "ny_cmd", resolution_reason: "done", force: true }));
      expect(await within(panel).findByText("Done, not verified")).toBeTruthy();
      act(() => void vi.advanceTimersByTime(NEEDS_YOU_DONE_HOLD_MS + 10));
      expect(await within(panel).findByText("All clear")).toBeTruthy();
    });

    it("says Verified with the check's detail, then moves on to the next item", async () => {
      open = [command, item("ny_cmd2", "action", {
        reason: "Needs a second command", created_at: T0 - 60_000,
        action: { action_kind: "command", command: "nexus doctor", cwd: null, sign_in_url: null, link: "" },
      })];
      resolveAnswer = () => clearedResult({ verification: check("verified", "chromium 131 found") });
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
      const status = await within(panel).findByRole("status");
      expect(status.textContent).toBe("Verifiedchromium 131 found");
      expect(within(panel).queryByText(/Agent not notified/)).toBeNull();
      act(() => void vi.advanceTimersByTime(NEEDS_YOU_DONE_HOLD_MS + 10));
      expect(await within(panel).findByText("nexus doctor")).toBeTruthy();
    });

    it("stays quiet when a job item skips notifying on purpose", async () => {
      open = [command];
      resolveAnswer = () => clearedResult({ agent_notified: false, agent_notify_error: null, verification: check("verified", "up to date") });
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
      await within(panel).findByRole("status");
      expect(within(panel).queryByText(/Agent not notified/)).toBeNull();
    });

    it("notes when the agent could not be told", async () => {
      open = [command];
      resolveAnswer = () => clearedResult({ agent_notified: false, agent_notify_error: "Nexus is not connected" });
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      const panel = screen.getByRole("dialog", { name: "Needs you" });
      fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
      expect(await within(panel).findByText("Agent not notified: Nexus is not connected")).toBeTruthy();
      expect(within(panel).getByText("Done, not verified")).toBeTruthy();
    });
  });
});

describe("phone Needs you strip", () => {
  const accountId = "acc_01MA4YHMDMG13N000000000000";
  const link = `lens://settings/accounts?action=sign_in&harness=agy&accountId=${accountId}`;
  const linked = (sign_in_url: string) => ({
    ...systemSignIn, action: { ...systemSignIn.action!, sign_in_url },
    metadata: { ...systemSignIn.metadata, accountId, accountRef: accountId },
  });

  it.each([
    ["an exact link", linked(link)],
    ["no link but the account stated", { ...linked(link), action: { ...systemSignIn.action!, sign_in_url: null } }],
  ])("opens Accounts for %s", async (_case, notice) => {
    const opened = vi.fn((event: Event) => { (event as CustomEvent).detail.handled = true; });
    window.addEventListener("lens:plugin-nav-open-surface", opened);
    try {
      open = [notice];
      render(wrap(<NeedsYouBadge requests={[]} />));
      fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
      expect(opened).toHaveBeenCalledOnce();
      expect((opened.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
        extensionId: "lens.nexus", surfaceId: "nexus",
        params: { view: "manager", section: "accounts", accountId, harness: "agy", reSignInRequest: expect.any(String) },
      });
    } finally {
      window.removeEventListener("lens:plugin-nav-open-surface", opened);
    }
  });

  it.each([link + "&harness=codex", link + "#extra", link.replace("agy", "claude"),
    link.replace("settings", "other"), link.replace("sign_in", "delete"), link.slice(0, -1),
    "javascript:alert(1)"])("refuses a tampered sign-in link %s", async (url) => {
    open = [linked(url)];
    render(wrap(<NeedsYouBadge requests={[]} />));
    fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it.each([
    ["an agent's own ask", { requesterKind: "agent", harness: "agy", accountId }],
    ["a malformed account", { requesterKind: "system", harness: "agy", accountId: `${accountId}&x=1` }],
    ["two different accounts", { requesterKind: "system", harness: "agy", accountId, accountRef: "acc_other" }],
  ])("offers no Accounts button for %s", async (_case, metadata) => {
    open = [{ ...systemSignIn, metadata }];
    render(wrap(<NeedsYouBadge requests={[]} />));
    fireEvent.click(await screen.findByRole("button", { name: /^Needs you/ }));
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });

  it("names the account in the phone strip and sheet and keeps a real agent target", async () => {
    open = [{ ...systemSignIn, metadata: { ...systemSignIn.metadata, agentName: "peer", sessionId: "s_peer" } }];
    render(wrap(<NeedsYouBadge requests={[]} />));
    const strip = await screen.findByRole("button", { name: /Needs you: 1 · System · Antigravity, Personal Google: sign in again/ });
    expect(strip.querySelector(".lens-request-avatar")).toBeNull();
    expect(strip.querySelector(".lucide-shield")).toBeTruthy();
    fireEvent.click(strip);
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("System")).toBeTruthy();
    expect(within(sheet).getByText("Antigravity, Personal Google: sign in again")).toBeTruthy();
    expect(within(sheet).getByText("Open session to sign in")).toBeTruthy();
  });

  it.each(["nexus-daemon", "nexus-accounts"])("recognizes legacy %s without exposing an account ID", async (name) => {
    open = [{ ...systemSignIn, agent_name: name, metadata: { harness: "agy", accountLabel: null } }];
    render(wrap(<NeedsYouBadge requests={[]} />));
    const strip = await screen.findByRole("button", { name: /System · Antigravity: sign in again/ });
    expect(strip.querySelector(".lens-request-avatar")).toBeNull();
    expect(strip.textContent).not.toContain("acc_work");
  });

  it.each([["peer", undefined], ["nexus-daemon", "unknown"], ["nexus-accounts", "agent"]])(
    "keeps the avatar for %s with kind %s", async (name, requesterKind) => {
      open = [{ ...command, agent_name: name!, metadata: { requesterKind } }];
      render(wrap(<NeedsYouBadge requests={[]} />));
      const strip = await screen.findByRole("button", { name: /Needs you: 1/ });
      expect(strip.querySelector(".lens-request-avatar")).toBeTruthy();
      expect(strip.textContent).toContain(name);
    },
  );

  it("opens on the blocking agent without reordering the sheet or replaying the sweep", async () => {
    open = [command];
    render(wrap(<NeedsYouBadge requests={[permission("perm", T0 - 60_000)]} />));
    const strip = await screen.findByRole("button", { name: "Needs you: 2 · Bot · git push origin main · 1m" });
    const sweep = strip.querySelector(".lens-request-sweep");
    expect(sweep).toBeTruthy();
    fireEvent.click(strip);
    const sheet = await screen.findByRole("dialog", { name: "Needs you" });
    expect(within(sheet).getByText("2/2")).toBeTruthy();
    expect(within(sheet).getByRole("button", { name: "Allow" })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    expect(pill().querySelector(".lens-request-sweep")).toBe(sweep);
  });

  it("prefers an expiring question, then falls back to the oldest and vanishes at zero", async () => {
    const expiring = { ...asking, conversation: { ...asking.conversation!,
      ask_user: { ...asking.conversation!.ask_user!, expires_at: T0 + 90_000 } } };
    open = [decision, expiring];
    render(wrap(<NeedsYouBadge requests={[]} />));
    const strip = await screen.findByRole("button", { name: /Needs you: 2 · Tech/ });
    const refresh = () => act(() => void window.dispatchEvent(new CustomEvent(LENS_NEEDS_YOU_REFRESH_EVENT, { detail: {} })));
    open = [decision];
    refresh();
    await waitFor(() => expect(strip.textContent).toContain("Sync default"));
    expect(strip.textContent).toContain("needs you");
    open = [];
    refresh();
    await waitFor(() => expect(document.querySelector(".lens-request-strip")).toBeNull());
  });
});
