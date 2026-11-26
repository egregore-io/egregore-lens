// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ActionDecision, ActionDecisionWriteResult } from "@/runtime/types/projects";
import { DecisionChip } from "./kindChips";
import { resetReferenceDataForTests } from "./referenceData";
import PeekCard from "./peekCards";

const question = {
  id: "decision-7", ref: "D-7", revision: 3, state: "open", title: "When?", context: "", created_at: 1,
  options: [{key: "a", label: "Now", description: ""}, {key: "b", label: "Later", description: ""}],
  recommended_key: "a", answer: null,
} as ActionDecision;
const decided = {
  ...question, revision: 4, state: "decided", answer: { option_key: "b", option_label: "Later" },
} as ActionDecision;
const reopened = { ...question, revision: 5 };

function setup(initial = question) {
  let stored = initial;
  const lookupRef = vi.fn(async () => ({ ref: stored.ref, kind: "decision", decision: stored }));
  const answer = vi.fn(async (): Promise<ActionDecisionWriteResult> => {
    stored = decided;
    return { status: "ok", decision: stored };
  });
  const reopen = vi.fn(async (): Promise<ActionDecisionWriteResult> => {
    stored = reopened;
    return { status: "ok", decision: stored };
  });
  const runtime = createTestRuntime({
    projects: {lookupRef}, actionItems: { answerDecision: answer, reopenDecision: reopen, listDecisions: vi.fn(), withdrawDecision: vi.fn() },
  } as never);
  installLensRuntime(runtime);
  return { runtime, answer, reopen, lookupRef, set: (value: ActionDecision) => {stored = value;} };
}

function View() {
  return <><DecisionChip alias="D-7" /><DecisionChip alias="D-7" />
    <PeekCard target={{kind: "decision", alias: "D-7"}} actions={{}} expanded={false} onExpand={() => {}} />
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

it("retires the displayed options and writer when a replacement runtime reuses their keys", async () => {
  const secondQuestion = {
    ...question, options: [{ key: "b", label: "Cancel permanently", description: "" }],
  };
  const first = setup();
  const second = setup(secondQuestion);
  let release!: () => void;
  second.lookupRef.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ref: "D-7", kind: "decision", decision: secondQuestion});
  }));
  const view = render(<LensRuntimeProvider runtime={first.runtime}><View /></LensRuntimeProvider>);
  const oldOption = await screen.findByRole("button", {name: /Later/});
  view.rerender(<LensRuntimeProvider runtime={second.runtime}><View /></LensRuntimeProvider>);
  fireEvent.click(oldOption);
  expect(second.answer).not.toHaveBeenCalled();
  expect(first.answer).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", {name: /Later/})).toBeNull();
  await waitFor(() => expect(second.lookupRef).toHaveBeenCalledWith("D-7"));
  await act(async () => release());
  fireEvent.click(await screen.findByRole("button", {name: /Cancel permanently/}));
  expect(second.answer).toHaveBeenCalledWith("decision-7", 3, {via: "change", option_key: "b"});
});

it("uses the acknowledged revision on all chips before the follow-up read settles", async () => {
  const api = setup();
  render(<View />);
  const oldOption = await screen.findByRole("button", {name: /Later/});
  let release!: () => void;
  api.lookupRef.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ref: "D-7", kind: "decision", decision: decided});
  }));
  await act(async () => fireEvent.click(oldOption));
  fireEvent.click(oldOption);
  expect(api.answer).toHaveBeenCalledTimes(1);
  expect(oldOption.getAttribute("aria-pressed")).toBe("true");
  expect(marks()).toHaveLength(2);
  await act(async () => release());
});

it("discards a late acknowledgement after leaving and returning to the same runtime", async () => {
  const first = setup();
  const second = setup({ ...question, options: [{key: "b", label: "Cancel permanently", description: ""}] });
  let acknowledge!: (value: ActionDecisionWriteResult) => void;
  first.answer.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  const view = render(<LensRuntimeProvider runtime={first.runtime}><View /></LensRuntimeProvider>);
  fireEvent.click(await screen.findByRole("button", {name: /Later/}));
  view.rerender(<LensRuntimeProvider runtime={second.runtime}><View /></LensRuntimeProvider>);
  await screen.findByRole("button", {name: /Cancel permanently/});
  first.set(reopened);
  view.rerender(<LensRuntimeProvider runtime={first.runtime}><View /></LensRuntimeProvider>);
  await screen.findByRole("button", {name: /Later/});
  expect(first.lookupRef).toHaveBeenCalledTimes(2);
  await act(async () => acknowledge({status: "ok", decision: decided}));
  expect(first.lookupRef).toHaveBeenCalledTimes(2);
  expect(marks()).toHaveLength(0);
  expect(screen.queryByRole("button", {name: /Reopen the decision/})).toBeNull();
});
