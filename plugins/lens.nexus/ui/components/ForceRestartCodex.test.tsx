// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBusyRestartConflict,
  type AgentLifecycleOperation,
  type AgentLifecycleTarget,
} from "../agentLifecycle";
import {
  ForceRestartConfirmDialog,
  forceRestartAgentSession,
} from "./AgentContextMenu";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";
const CODEX_TARGET: AgentLifecycleTarget = {
  gatewayUrl: GATEWAY,
  agentId: "a_implementer",
  sessionId: "s_implementer",
};

function failedRestartOp(
  overrides: Partial<AgentLifecycleOperation> = {},
): AgentLifecycleOperation {
  return {
    gatewayUrl: GATEWAY,
    agentId: "a_implementer",
    sessionId: "s_implementer",
    action: "restart",
    idempotencyKey: "idem_implementer_1",
    commandId: "cmd_implementer_1",
    receiptStatus: "done",
    phase: "failed",
    reason: "busy",
    memory: null,
    revision: 1,
    submitting: false,
    error: "cannot switch mode for s_implementer: active native turn in progress",
    updatedAt: 2,
    ...overrides,
  };
}

describe("Codex wedged mid-turn 'Restart now?' force path", () => {
  it("detects busy/stuck restart conflicts and ignores non-conflict failures", () => {
    // Wedged Codex mid-turn (reason=busy or wait_timed_out or conflict error text)
    expect(isBusyRestartConflict(failedRestartOp({ reason: "busy" }))).toBe(true);
    expect(isBusyRestartConflict(failedRestartOp({ reason: "wait_timed_out", error: null }))).toBe(true);
    expect(isBusyRestartConflict(failedRestartOp({ reason: "approval_pending", error: null }))).toBe(true);
    expect(isBusyRestartConflict(failedRestartOp({ reason: "subagents", error: null }))).toBe(true);
    expect(isBusyRestartConflict(failedRestartOp({ reason: "draft_present", error: null }))).toBe(true);
    expect(
      isBusyRestartConflict(
        failedRestartOp({ reason: null, error: "CONFLICT: active turn in progress" }),
      ),
    ).toBe(true);

    // Non-conflict or non-restart states must not trigger "Restart now?"
    expect(isBusyRestartConflict(failedRestartOp({ action: "stop", reason: "busy" }))).toBe(false);
    expect(isBusyRestartConflict(failedRestartOp({ phase: "waiting_for_idle" }))).toBe(false);
    expect(
      isBusyRestartConflict(
        failedRestartOp({ reason: "not_running", error: "runtime is not running" }),
      ),
    ).toBe(false);
    expect(
      isBusyRestartConflict(
        failedRestartOp({ reason: "invalid_native_identity", error: "missing native id" }),
      ),
    ).toBe(false);
    expect(isBusyRestartConflict(null)).toBe(false);
  });

  it("confirms 'Restart now?' on a wedged Codex agent, then kills and resumes the exact same session", async () => {
    const order: string[] = [];
    const killAgent = vi.fn(async (source: string) => {
      order.push(`kill:${source}`);
      return true;
    });
    const runAgentLifecycleAction = vi.fn(
      async (target: AgentLifecycleTarget, action: string) => {
        order.push(`${action}:${target.agentId}:${target.sessionId}`);
        return null;
      },
    );

    const onClose = vi.fn();
    render(
      <ForceRestartConfirmDialog
        open
        agentName="Implementer"
        sessionId="s_implementer"
        reasonDetail="active turn in progress"
        busy={false}
        error={null}
        onCancel={onClose}
        onConfirm={async () => {
          await forceRestartAgentSession({
            killAgent,
            runAgentLifecycleAction,
            source: "a_implementer",
            target: CODEX_TARGET,
            agentName: "Implementer",
          });
          onClose();
        }}
      />,
    );

    expect(screen.getByRole("heading", { name: "Restart Implementer now?" })).toBeTruthy();
    expect(screen.getByText(/s_implementer/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(order).toEqual(["kill:a_implementer", "resume:a_implementer:s_implementer"]);
  });

  it("does not resume if kill fails during force-restart", async () => {
    const killAgent = vi.fn(async () => {
      throw new Error("gateway rejected kill");
    });
    const runAgentLifecycleAction = vi.fn(async () => null);

    await expect(
      forceRestartAgentSession({
        killAgent,
        runAgentLifecycleAction,
        source: "a_implementer",
        target: CODEX_TARGET,
        agentName: "Implementer",
      }),
    ).rejects.toThrow("gateway rejected kill");
    expect(runAgentLifecycleAction).not.toHaveBeenCalled();
  });
});
