// @vitest-environment jsdom
/**
 * T-1431: Decision chip quick answers deliver C43 outcomes to the requester.
 * Covers confirmed answers (linked + T-1438 direct roster), unreachable askers,
 * revision conflicts, peek close during write, failed notifications + retry
 * without double sends, runtime replacement, and reopen.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ActionDecision, ActionDecisionWriteResult } from "@/runtime/types/projects";
import { DecisionChip } from "./kindChips";
import PeekCard from "./peekCards";
import { resetReferenceDataForTests } from "./referenceData";

const deliveryState = vi.hoisted(() => ({ current: null as CommentDelivery | null }));
vi.mock("@/stores/extensions/commentDelivery", () => ({
  useProjectCommentDelivery: () => deliveryState.current,
}));

const linkedTarget = {
  linkId: "lnk-triage",
  label: "triage",
  state: "online" as const,
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "triage" },
};

const directReviewerTarget = {
  linkId: '["direct-agent:lens.nexus","http://127.0.0.1:4100","[\\"agt_rover\\",null]"]',
  label: "rover",
  state: "online" as const,
  unlinked: true,
  direct: { providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:4100", agentId: "agt_rover", node: null },
  recipient: { projectId: "", kind: "direct-agent:lens.nexus", source: "http://127.0.0.1:4100", targetId: '["agt_rover",null]' },
};

const baseDecision = {
  id: "decision-31",
  ref: "D-31",
  project_id: "p1",
  revision: 3,
  state: "open",
  title: "Ship option?",
  context: "",
  created_at: 1,
  asker: { kind: "agent" as const, id: "triage" },
  options: [
    { key: "a", label: "Ship now", description: "" },
    { key: "b", label: "Wait", description: "" },
  ],
  recommended_key: "a",
  answer: null,
} as ActionDecision;

function decidedOf(base: ActionDecision, optionKey = "b", optionLabel = "Wait"): ActionDecision {
  return {
    ...base,
    revision: base.revision + 1,
    state: "decided",
    answer: { option_key: optionKey, option_label: optionLabel },
  } as ActionDecision;
}

function setupRuntime(initial = baseDecision) {
  let stored = initial;
  const lookupRef = vi.fn(async () => ({ ref: stored.ref, kind: "decision", decision: stored }));
  const answerDecision = vi.fn(async (_id: string, _rev: number, input: { option_key?: string }): Promise<ActionDecisionWriteResult> => {
    const chosen = initial.options.find((o) => o.key === input.option_key) ?? initial.options[0];
    stored = decidedOf(stored, chosen.key, chosen.label);
    return { status: "ok", decision: stored };
  });
  const reopenDecision = vi.fn(async (): Promise<ActionDecisionWriteResult> => {
    stored = { ...initial, revision: stored.revision + 1, state: "open", answer: null } as ActionDecision;
    return { status: "ok", decision: stored };
  });
  const prepareDecisionOutcome = vi.fn(async () => ({
    id: "out-31",
    decision_id: initial.id,
    answer_id: "ans-31",
    status: "pending",
    recipient: { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "triage" },
    body: `Decided ${initial.ref}: Wait`,
    delivery_key: "lens-decision-outcome:out-31",
  }));
  const recordDecisionOutcome = vi.fn(async (_id: string, receipt: { status: string; detail?: string }) => ({
    id: "out-31",
    decision_id: initial.id,
    answer_id: "ans-31",
    status: receipt.status,
    detail: receipt.detail ?? "",
    body: `Decided ${initial.ref}: Wait`,
    delivery_key: "lens-decision-outcome:out-31",
  }));

  const runtime = createTestRuntime({
    projects: { lookupRef },
    actionItems: {
      answerDecision,
      reopenDecision,
      listDecisions: vi.fn(),
      withdrawDecision: vi.fn(),
      prepareDecisionOutcome,
      recordDecisionOutcome,
    },
  } as never);
  installLensRuntime(runtime);
  return {
    runtime,
    lookupRef,
    answerDecision,
    reopenDecision,
    prepareDecisionOutcome,
    recordDecisionOutcome,
    setStored: (d: ActionDecision) => {
      stored = d;
    },
  };
}

function makeDelivery(
  send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" })),
  overrides: Partial<CommentDelivery> = {},
): CommentDelivery {
  return {
    targets: [linkedTarget],
    projectManagerLinkId: null,
    ownerLinkId: linkedTarget.linkId,
    unavailableReason: null,
    send,
    ...overrides,
  };
}

function PeekView({ open = true, alias = "D-31" }: { open?: boolean; alias?: string }) {
  return (
    <>
      <DecisionChip alias={alias} />
      {open ? (
        <PeekCard target={{ kind: "decision", alias }} actions={{}} expanded={false} onExpand={() => {}} />
      ) : null}
    </>
  );
}

afterEach(() => {
  cleanup();
  deliveryState.current = null;
  resetReferenceDataForTests();
  vi.clearAllMocks();
});

describe("decision chip quick-answer outcome delivery", () => {
  it("prepares, sends, and records C43 outcome after a confirmed answer and never double-sends", async () => {
    const api = setupRuntime();
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-ok" }));
    deliveryState.current = makeDelivery(send);

    render(<PeekView />);
    const waitBtn = await screen.findByRole("button", { name: /Wait/ });
    fireEvent.click(waitBtn);
    fireEvent.click(waitBtn);

    await waitFor(() => expect(screen.getByText("Sent to triage.")).toBeTruthy());
    expect(api.answerDecision).toHaveBeenCalledTimes(1);
    expect(api.prepareDecisionOutcome).toHaveBeenCalledTimes(1);
    expect(api.prepareDecisionOutcome).toHaveBeenCalledWith(
      "decision-31",
      4,
      { project_id: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", target_id: "triage" },
      undefined,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(linkedTarget, {
      text: "Decided D-31: Wait",
      key: "lens-decision-outcome:out-31",
    });
    expect(api.recordDecisionOutcome).toHaveBeenCalledWith(
      "out-31",
      expect.objectContaining({ status: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m-ok" }),
    );
  });

  it("delivers unlinked live rosterTargets and reports unreachable askers without calling prepare", async () => {
    // 1. Live unlinked headed agent in rosterTargets
    const reviewerDecision = { ...baseDecision, id: "decision-32", ref: "D-32", asker: { kind: "agent" as const, id: "rover" } };
    const api1 = setupRuntime(reviewerDecision);
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-rover" }));
    deliveryState.current = makeDelivery(send, { targets: [], rosterTargets: [directReviewerTarget], ownerLinkId: directReviewerTarget.linkId });

    const view = render(<PeekView alias="D-32" />);
    fireEvent.click(await screen.findByRole("button", { name: /Ship now/ }));
    await waitFor(() => expect(screen.getByText("Sent to rover.")).toBeTruthy());
    expect(send).toHaveBeenCalledWith(directReviewerTarget, expect.objectContaining({ key: "lens-decision-outcome:out-31" }));
    expect(api1.prepareDecisionOutcome).toHaveBeenCalledTimes(1);
    view.unmount();
    resetReferenceDataForTests();

    // 2. Unreachable asker records answer cleanly and shows non-blocking notice without calling prepare/send
    const ghostDecision = { ...baseDecision, id: "decision-33", ref: "D-33", asker: { kind: "agent" as const, id: "ghost" } };
    const api2 = setupRuntime(ghostDecision);
    const ghostSend = vi.fn();
    deliveryState.current = makeDelivery(ghostSend, { targets: [], rosterTargets: [], ownerLinkId: null });

    render(<PeekView alias="D-33" />);
    fireEvent.click(await screen.findByRole("button", { name: /Ship now/ }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Recorded\. Not sent:.*ghost/i));
    expect(api2.answerDecision).toHaveBeenCalledTimes(1);
    expect(api2.prepareDecisionOutcome).not.toHaveBeenCalled();
    expect(ghostSend).not.toHaveBeenCalled();
  });

  it("never prepares or sends an outcome on revision conflict or reopen", async () => {
    const api = setupRuntime();
    const send = vi.fn();
    deliveryState.current = makeDelivery(send);

    api.answerDecision.mockImplementationOnce(async () => {
      const latest = decidedOf(baseDecision, "a", "Ship now");
      api.setStored(latest);
      return { status: "conflict", decision: latest };
    });

    render(<PeekView />);
    fireEvent.click(await screen.findByRole("button", { name: /Wait/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/changed/i));
    expect(api.prepareDecisionOutcome).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    // Reopening also never sends an outcome.
    fireEvent.click(screen.getByRole("button", { name: /Reopen the decision/ }));
    await waitFor(() => expect(api.reopenDecision).toHaveBeenCalledTimes(1));
    expect(api.prepareDecisionOutcome).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("still delivers the C43 outcome when the peek closes while the answer write is in flight", async () => {
    const api = setupRuntime();
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-closed" }));
    deliveryState.current = makeDelivery(send);

    let resolveAnswer!: (value: ActionDecisionWriteResult) => void;
    api.answerDecision.mockImplementationOnce(() => new Promise((resolve) => { resolveAnswer = resolve; }));

    const view = render(<PeekView open={true} />);
    fireEvent.click(await screen.findByRole("button", { name: /Wait/ }));
    expect(api.answerDecision).toHaveBeenCalledTimes(1);

    // Close the peek card before the answer RPC resolves.
    view.rerender(<PeekView open={false} />);
    expect(screen.queryByRole("button", { name: /Wait/ })).toBeNull();

    const committed = decidedOf(baseDecision, "b", "Wait");
    await act(async () => {
      api.setStored(committed);
      resolveAnswer({ status: "ok", decision: committed });
    });

    await waitFor(() => expect(api.recordDecisionOutcome).toHaveBeenCalledTimes(1));
    expect(api.prepareDecisionOutcome).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.lens-refchip--decision [data-decision-mark="decided"]')).toHaveLength(1);
  });

  it("surfaces failed notification with single-flight retry using the same answer_id/delivery_key and survives peek reopen", async () => {
    const api = setupRuntime();
    let resolveRetrySend!: (value: { status: "accepted"; providerId: string; messageId: string }) => void;
    const send = vi.fn()
      .mockResolvedValueOnce({ status: "refused" as const, reason: "agent offline" })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetrySend = resolve; }));
    deliveryState.current = makeDelivery(send);

    const view = render(<PeekView open={true} />);
    fireEvent.click(await screen.findByRole("button", { name: /Wait/ }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Recorded, not sent:.*agent offline/i));
    expect(api.answerDecision).toHaveBeenCalledTimes(1);
    expect(api.recordDecisionOutcome).toHaveBeenLastCalledWith("out-31", expect.objectContaining({ status: "failed" }));

    // Close and reopen the peek card: failure and Retry notification button remain available.
    view.rerender(<PeekView open={false} />);
    view.rerender(<PeekView open={true} />);
    const retryBtn = await screen.findByRole("button", { name: /Retry notification/i });

    // Double-click Retry: strictly single-flight, never calls answerDecision again.
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(api.answerDecision).toHaveBeenCalledTimes(1);
    expect(api.prepareDecisionOutcome).toHaveBeenLastCalledWith(
      "decision-31",
      4,
      expect.objectContaining({ target_id: "triage" }),
      "ans-31",
    );

    await act(async () => {
      resolveRetrySend({ status: "accepted", providerId: "lens.nexus", messageId: "m-retry" });
    });
    await waitFor(() => expect(screen.getByText("Sent to triage.")).toBeTruthy());
    expect(send).toHaveBeenCalledTimes(2);
    expect(api.recordDecisionOutcome).toHaveBeenLastCalledWith(
      "out-31",
      expect.objectContaining({ status: "accepted_by_bus", message_id: "m-retry" }),
    );
  });

  it("discards a late answer acknowledgement and never sends an outcome after runtime replacement", async () => {
    const first = setupRuntime();
    const second = setupRuntime({ ...baseDecision, options: [{ key: "b", label: "Different runtime", description: "" }] });
    const send = vi.fn();
    deliveryState.current = makeDelivery(send);

    let resolveAnswer!: (value: ActionDecisionWriteResult) => void;
    first.answerDecision.mockImplementationOnce(() => new Promise((resolve) => { resolveAnswer = resolve; }));

    const view = render(
      <LensRuntimeProvider runtime={first.runtime}>
        <PeekView open={true} />
      </LensRuntimeProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /Wait/ }));

    // Switch runtime while answerDecision is in flight.
    view.rerender(
      <LensRuntimeProvider runtime={second.runtime}>
        <PeekView open={true} />
      </LensRuntimeProvider>,
    );
    await screen.findByRole("button", { name: /Different runtime/ });

    await act(async () => {
      resolveAnswer({ status: "ok", decision: decidedOf(baseDecision, "b", "Wait") });
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(first.prepareDecisionOutcome).not.toHaveBeenCalled();
    expect(second.prepareDecisionOutcome).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
