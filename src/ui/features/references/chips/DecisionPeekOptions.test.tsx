// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ActionDecision, ActionDecisionWriteResult } from "@/runtime/types/projects";
import { DecisionChip } from "./kindChips";
import { aliasKey, aliasLoader, type AliasTarget } from "./referenceLoaders";
import { resetReferenceDataForTests, useReferenceData } from "./referenceData";
import { DecisionPeekOptions, DecisionReopen } from "./DecisionPeekOptions";

const question = {
  id: "decision-7", ref: "D-7", revision: 3, state: "open", title: "When?",
  options: [{key: "a", label: "Now", description: ""}, {key: "b", label: "Later", description: ""}],
  recommended_key: "a", answer: null,
} as ActionDecision;
const decided = {
  ...question, revision: 4, state: "decided", answer: { option_key: "b", option_label: "Later" },
} as ActionDecision;
const reopened = { ...question, revision: 5 };

function setup() {
  let stored = question;
  const lookupRef = vi.fn(async () => ({ ref: stored.ref, kind: "decision", decision: stored }));
  const answer = vi.fn(async (): Promise<ActionDecisionWriteResult> => {
    stored = decided;
    return { status: "ok", decision: stored };
  });
  const reopen = vi.fn(async (): Promise<ActionDecisionWriteResult> => {
    stored = reopened;
    return { status: "ok", decision: stored };
  });
  installLensRuntime(createTestRuntime({
    projects: {lookupRef}, actionItems: { answerDecision: answer, reopenDecision: reopen, listDecisions: vi.fn(), withdrawDecision: vi.fn() },
  } as never));
  return { answer, reopen, lookupRef, set: (value: ActionDecision) => {stored = value;} };
}

function View() {
  const cell = useReferenceData<AliasTarget>(aliasKey("D-7"), aliasLoader("D-7", "decision"));
  const row = cell?.status === "ready" && cell.data.kind === "decision" ? cell.data.decision : null;
  return <><DecisionChip alias="D-7" /><DecisionChip alias="D-7" />
    {row && <><DecisionPeekOptions decision={row} /><DecisionReopen decision={row} /></>}
  </>;
}

afterEach(() => { cleanup(); resetReferenceDataForTests(); });
const marks = () => document.querySelectorAll('.lens-refchip--decision [data-decision-mark="decided"]');

it("records only on acknowledgement and updates both references; reopen uses the new revision", async () => {
  const api = setup();
  let acknowledge!: (value: ActionDecisionWriteResult) => void;
  api.answer.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  render(<View />);
  const later = await screen.findByRole("button", { name: /Later/ });
  fireEvent.click(later);
  fireEvent.click(later);
  expect(api.answer.mock.calls).toEqual([["decision-7", 3, {via: "change", option_key: "b"}]]);
  expect(marks()).toHaveLength(0);
  expect(later.getAttribute("aria-pressed")).toBe("false");

  await act(async () => {
    api.set(decided);
    acknowledge({status: "ok", decision: decided});
  });
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(screen.getByRole("button", {name: /Later/}).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", {name: /Reopen the decision/}));
  await waitFor(() => expect(marks()).toHaveLength(0));
  expect(api.reopen.mock.calls).toEqual([["decision-7", 4]]);
});

it("shows a revision conflict with the stored selection and never writes a second answer", async () => {
  const api = setup();
  api.answer.mockImplementationOnce(async () => {
    api.set(decided);
    return {status: "conflict", decision: decided};
  });
  render(<View />);
  fireEvent.click(await screen.findByRole("button", {name: /Now/}));
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(screen.getByRole("button", {name: /Later/}).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("alert").textContent).toMatch(/changed/i);
  expect(api.answer).toHaveBeenCalledTimes(1);
});

it("keeps the decision open and allows retry after a refused write", async () => {
  const api = setup();
  api.answer.mockRejectedValueOnce(new Error("offline"));
  render(<View />);
  const later = await screen.findByRole("button", {name: /Later/});
  fireEvent.click(later);
  expect((await screen.findByRole("alert")).textContent).toMatch(/offline/i);
  expect(marks()).toHaveLength(0);
  fireEvent.click(later);
  await waitFor(() => expect(marks()).toHaveLength(2));
});

it("uses the board's decision change when a chip's initial lookup predates the commit", async () => {
  const api = setup();
  let finish!: () => void;
  api.lookupRef.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ref: question.ref, kind: "decision", decision: question });
  }));
  render(<View />);
  await waitFor(() => expect(api.lookupRef).toHaveBeenCalledTimes(1));
  api.set(decided);
  await act(async () => {
    window.dispatchEvent(new Event(LENS_ACTION_ITEMS_REFRESH_EVENT));
    finish();
  });
  await waitFor(() => expect(marks()).toHaveLength(2));
});
