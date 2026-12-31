// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachPlainActionError,
  containsTechnicalLeak,
  formatAgentActionError,
  PLAIN_ACTION_ERROR_SYMBOL,
  redactSecrets,
  type AgentActionKind,
} from "./lifecycleErrors";
import { formatAgentLifecycleStatus, type AgentLifecycleOperation } from "./agentLifecycle";
import { dismissToast, toast } from "@/stores/toasts";
import { ToastHost } from "@/ui/features/notifications/ToastHost";

const activeToastIds: string[] = [];
afterEach(() => {
  while (activeToastIds.length) {
    dismissToast(activeToastIds.pop()!);
  }
  vi.useRealTimers();
  cleanup();
});

describe("plain-language agent lifecycle and account switch errors", () => {
  it.each<{
    label: string;
    action: AgentActionKind;
    agentName: string;
    error: unknown;
    expectedSummary: RegExp;
    expectedNextStep: RegExp;
    expectedRetry: string | null;
    expectedUncertain?: boolean;
  }>([
    {
      label: "program not installed (claude: command not found)",
      action: "start",
      agentName: "Scout",
      error: new Error("spawn claude ENOENT: claude: command not found"),
      expectedSummary: /Could not start Scout\. The agent's program is not installed/,
      expectedNextStep: /Install it, then start again/,
      expectedRetry: "Start again",
    },
    {
      label: "provider account signed out (distinct from Nexus sign-in)",
      action: "start",
      agentName: "Scout",
      error: new Error("HarnessId(\"agy\") operator action required (Your Antigravity key has expired; auth_reason=expired)"),
      expectedSummary: /Could not start Scout\. The agent's account is signed out/,
      expectedNextStep: /Sign in to its account in Accounts/,
      expectedRetry: "Start again",
    },
    {
      label: "resume with no saved login for the assigned account",
      action: "resume",
      agentName: "Scout",
      error: "[-32602] invalid request: fail-closed plugin 'accounts' on 'session.credentials': not found: account 'acc_example' has no harness credential store file and no sealed API key",
      expectedSummary: /Could not resume Scout\. The agent's account is signed out/,
      expectedNextStep: /Sign in to its account in Accounts/,
      expectedRetry: "Start again",
    },
    {
      label: "no Nexus permission / operator lifecycle authority",
      action: "restart",
      agentName: "Scout",
      error: new Error("Operator lifecycle authority required (verified human admin with agent:lifecycle scope)."),
      expectedSummary: /Could not restart Scout\. You do not have permission to do this/,
      expectedNextStep: /Check your Nexus permissions/,
      expectedRetry: "Restart again",
    },
    {
      label: "remote watch-only computer",
      action: "resume",
      agentName: "Scout",
      error: new Error("Remote agent lifecycle actions require an Owner peer link."),
      expectedSummary: /Could not resume Scout\. This agent runs on a computer that Lens may only watch/,
      expectedNextStep: /Ask the owner of that computer/,
      expectedRetry: "Start again",
    },
    {
      label: "gateway 413 payload too large with agent ID and JSON",
      action: "resume",
      agentName: "Scout",
      error: new Error('nexus gateway 413 on /api/v1/agents/a_s_436c4b27e16f/lifecycle: {"error":"payload_too_large"}'),
      expectedSummary: /Could not resume Scout\. The request was too large for Nexus/,
      expectedNextStep: /Open a new session/,
      expectedRetry: "Start again",
    },
    {
      label: "timeout while starting -> uncertain, NO Start again button",
      action: "start",
      agentName: "Scout",
      error: new Error("nexus gateway 504 on /api/v1/agents: request timed out"),
      expectedSummary: /Could not confirm whether Scout started/,
      expectedNextStep: /Check whether the agent is already running/,
      expectedRetry: null,
      expectedUncertain: true,
    },
    {
      label: "unrecognized error -> no guessed cause",
      action: "start",
      agentName: "Scout",
      error: new Error("unexpected widget failure 9001"),
      expectedSummary: /^Could not start Scout\.$/,
      expectedNextStep: /Try again, or open Details/,
      expectedRetry: "Start again",
    },
  ])("classifies $label without leaking IDs or JSON", ({
    action,
    agentName,
    error,
    expectedSummary,
    expectedNextStep,
    expectedRetry,
    expectedUncertain = false,
  }) => {
    const formatted = formatAgentActionError({ action, agentName, error });
    expect(formatted.summary).toMatch(expectedSummary);
    expect(formatted.nextStep).toMatch(expectedNextStep);
    expect(formatted.retryLabel).toBe(expectedRetry);
    expect(formatted.uncertain).toBe(expectedUncertain);
    expect(containsTechnicalLeak(formatted.message)).toBe(false);
  });

  it("scrubs API keys and bearer tokens inside JSON bodies before putting them in Details", () => {
    const raw =
      'nexus gateway 400 on /api/v1/agents: {"error":"invalid","api_key":"sk-ant-verysecret123456","token":"nx_op_topsecret999","authorization":"Bearer eyJhbGciOiJIUzI1NiJ9.payload"}';
    const formatted = formatAgentActionError({
      action: "start",
      agentName: "Scout",
      error: new Error(raw),
    });
    expect(formatted.technicalDetail).toBeTruthy();
    expect(formatted.technicalDetail).not.toContain("sk-ant-verysecret123456");
    expect(formatted.technicalDetail).not.toContain("nx_op_topsecret999");
    expect(formatted.technicalDetail).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(formatted.technicalDetail).toContain("[redacted]");
    expect(redactSecrets("Bearer abcdefgh12345678")).toBe("Bearer [redacted]");
  });

  it("formats 413 Resume outcome unknown via formatAgentLifecycleStatus without leaking IDs or JSON", () => {
    const raw =
      'nexus gateway 413 on /api/v1/agents/a_s_436c4b27e16f4767ab3ae8e5a93310e1/lifecycle: {"error":"payload_too_large"}';
    const op: AgentLifecycleOperation = {
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_s_436c4b27e16f4767ab3ae8e5a93310e1",
      sessionId: "s_436c4b27e16f4767ab3ae8e5a93310e1",
      action: "resume",
      idempotencyKey: "k-1",
      commandId: "cmd-1",
      receiptStatus: null,
      phase: "unknown",
      reason: null,
      revision: 1,
      submitting: false,
      error: raw,
      updatedAt: 1,
    };

    const display = formatAgentLifecycleStatus(op, null, "Scout");
    expect(display).toBeTruthy();
    expect(display!.detailLabel).toContain("Could not confirm whether Scout resumed.");
    expect(containsTechnicalLeak(display!.detailLabel)).toBe(false);
    expect(display!.retryLabel).toBeNull();
    expect(display!.technicalDetail).toBe(raw);
  });

  it("holds a toast open while Details are expanded and does not truncate its message", () => {
    vi.useFakeTimers();
    const raw = 'nexus gateway 413 on /api/v1/agents/a_s_99999999/lifecycle: {"error":"too_large"}';
    const formatted = formatAgentActionError({
      action: "start",
      agentName: "Scout",
      error: new Error(raw),
    });
    const wrapped = attachPlainActionError(new Error(raw), formatted);
    const attached = (wrapped as unknown as Record<symbol, unknown>)[PLAIN_ACTION_ERROR_SYMBOL] as {
      message: string;
      technicalDetail: string;
    };

    const id = toast({
      kind: "error",
      message: attached.message,
      details: attached.technicalDetail,
      durationMs: 8000,
    });
    activeToastIds.push(id);

    render(<ToastHost />);
    const msgEl = screen.getByText(formatted.message);
    expect(msgEl.classList.contains("u-truncate")).toBe(false);

    const detailsEl = screen.getByText("Details").closest("details")!;
    detailsEl.open = true;
    fireEvent(detailsEl, new Event("toggle"));

    // Past 8s while Details is open -> toast must stay visible!
    act(() => { vi.advanceTimersByTime(15_000); });
    expect(screen.getByText(formatted.message)).toBeTruthy();

    // Close Details -> toast expires cleanly after durationMs.
    detailsEl.open = false;
    fireEvent(detailsEl, new Event("toggle"));
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(screen.queryByText(formatted.message)).toBeNull();
  });

  it("does not call an account signed out because an error names its provider", () => {
    const overloaded = formatAgentActionError({ action: "start", agentName: "Scout", error: "anthropic: overloaded_error" });
    expect(overloaded.message).not.toContain("signed out");
    const limited = formatAgentActionError({ action: "start", agentName: "Scout", error: "openai: 429 too many requests" });
    expect(limited.message).toContain("rate limit");
  });
});
