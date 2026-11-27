// @vitest-environment jsdom
// T-465 follow-up: Codex closes an unanswered question itself (~2 min). Nexus settles it as
// expired/timeout; Lens keeps the card as "Codex gave up waiting", and a late answer is sent to
// the agent as an ordinary message. Secret questions are answered in the terminal only.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { lateAnswerText, usePermissionControls } from "./permissionControls";
import type { LaneHookRequest } from "./hookRequestTypes";

afterEach(cleanup);
const lane = { gatewayUrl: "http://example.invalid", sessionId: "s", agentId: "a" };

function gaveUpRow(opts: { harness?: string; secret?: boolean; state?: "expired" | "dismissed"; resolvedBy?: string } = {}) {
  return {
    ...lane, runtimeId: "s", harness: opts.harness ?? "codex", streamIncarnation: "inc", offerSeq: 1,
    requestId: "codex-q:s:7:1", method: "elicitation/create", mode: "form", message: "Deploy target",
    state: opts.state ?? "expired", resolvedBy: opts.resolvedBy ?? "timeout", settledAtMs: 5, submitting: false,
    createdAtMs: 1, deadlineMs: 300000, deadlineAtMs: 300001,
    requestedSchema: { type: "object", properties: {
      question_0: { type: "string", title: "Target", oneOf: [{ const: "staging", title: "staging" }, { const: "production", title: "production" }],
        ...(opts.secret ? { _meta: { isSecret: true } } : {}) },
      question_0_other: { type: "string", title: "Target (Other)" },
    } },
  } as unknown as LaneHookRequest;
}

function mount(row: LaneHookRequest, sendLateAnswer?: (text: string) => Promise<void>) {
  const rows = [row];
  const reply = vi.fn().mockResolvedValue(undefined);
  const store = { forLane: () => rows, watchLane: () => () => {}, subscribe: () => () => {}, reply, alwaysAllow: vi.fn() };
  function Bar() {
    const controls = usePermissionControls(store, lane, "Agent", true, sendLateAnswer);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "t", scope: "primary", sessionId: "s" },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: { controlRequests: { requests: controls?.requests ?? [], ...(controls?.settledNotice ? { settledNotice: controls.settledNotice } : {}) } },
    });
    return <ChatContractProvider contract={contract}><AuxiliaryChatBar /></ChatContractProvider>;
  }
  return { reply, view: render(<Bar />) };
}

it("keeps the card as 'Codex gave up waiting' and sends a late answer as a message", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const { reply } = mount(gaveUpRow(), send);
  expect(screen.getByText("Codex gave up waiting")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("production"));
  fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toBe('Your question "Deploy target" timed out before I answered. My answer: Target: production');
  expect(reply).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByText("Codex gave up waiting")).toBeNull());
});

it("a secret question can only be answered in the terminal", async () => {
  const send = vi.fn();
  mount(gaveUpRow({ secret: true }), send);
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
  expect(screen.getByText("Codex gave up waiting · answer in the terminal")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.queryByText(/Codex gave up waiting/)).toBeNull());
  expect(send).not.toHaveBeenCalled();
});

it("without a way to send, the card still says so and points to the terminal", () => {
  mount(gaveUpRow());
  expect(screen.getByText("Codex gave up waiting · answer in the terminal")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
});

it("other expiries and terminal answers stay ordinary settled notices", () => {
  for (const row of [gaveUpRow({ harness: "claude" }), gaveUpRow({ state: "dismissed", resolvedBy: "tui" })]) {
    mount(row, vi.fn());
    expect(screen.queryByText(/Codex gave up waiting/)).toBeNull();
    cleanup();
  }
});

it("a typed Other answer wins over the choice in the late message", () => {
  const row = gaveUpRow() as unknown as Parameters<typeof lateAnswerText>[0];
  expect(lateAnswerText(row, { question_0: "staging", question_0_other: "canary" })).toBe(
    'Your question "Deploy target" timed out before I answered. My answer: Target: canary',
  );
});
