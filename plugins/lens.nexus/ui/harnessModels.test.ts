// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refusedModel, resolveModel, useFirstModel } from "./harnessModels";
import type { HarnessModel, HarnessModels } from "./model";
import type { NexusUi } from "./runtime";

const model = (id: string, more: Partial<HarnessModel> = {}): HarnessModel =>
  ({ id, name: id, free: false, requiresSignIn: false, efforts: [], ...more });
const list = (more: Partial<HarnessModels> = {}): HarnessModels => ({
  kind: "opencode", status: "ok", refreshing: false, suggestedModel: "pickle",
  models: [model("pickle", { free: true }), model("opus", { efforts: ["low", "high"], defaultEffort: "low" })], ...more,
});
const uiWith = (invoke: ReturnType<typeof vi.fn>) => ({ ctx: { backend: { invoke } } }) as unknown as NexusUi;
const start = (invoke: ReturnType<typeof vi.fn>) => {
  const ui = uiWith(invoke);
  return renderHook(() => useFirstModel(ui, "opencode", "s", true));
};

beforeEach(() => localStorage.clear());
afterEach(() => { vi.useRealTimers(); });

it("takes the person's choice, then the program's own, then the suggestion", () => {
  expect(resolveModel(list(), undefined).current?.id).toBe("pickle");
  expect(resolveModel(list({ defaultModel: "opus" }), undefined)).toMatchObject({ current: { id: "opus" }, effort: "low" });
  expect(resolveModel(list({ defaultModel: "opus" }), { model: "pickle" }).current?.id).toBe("pickle");
  expect(resolveModel(list(), { model: "opus", effort: "high" }).effort).toBe("high");
  // An effort the model no longer has, and a model that is gone.
  expect(resolveModel(list(), { model: "opus", effort: "max" }).effort).toBe("low");
  expect(resolveModel(list(), { model: "gone" }).current?.id).toBe("pickle");
  expect(resolveModel(list(), { model: null }).current).toBeNull();
});

it("sends a suggestion or a choice, and leaves a configured default to the program", async () => {
  const invoke = vi.fn().mockResolvedValue(list());
  const view = start(invoke);
  await waitFor(() => expect(view.result.current?.launch).toEqual({ model: "pickle" }));
  act(() => view.result.current!.choose({ model: "opus" }));
  expect(view.result.current?.launch).toEqual({ model: "opus" });
  act(() => view.result.current!.choose({ model: "opus", effort: "high" }));
  expect(view.result.current?.launch).toEqual({ model: "opus", effort: "high" });
  view.unmount();
  // The next page starts where this one ended.
  const next = start(invoke);
  await waitFor(() => expect(next.result.current?.launch).toEqual({ model: "opus", effort: "high" }));
  localStorage.clear();
  invoke.mockResolvedValue(list({ defaultModel: "opus", suggestedModel: null }));
  const configured = start(invoke);
  await waitFor(() => expect(configured.result.current?.current?.id).toBe("opus"));
  expect(configured.result.current?.launch).toEqual({});
});

it("asks again while Nexus is still reading, and not at all when it is off", async () => {
  vi.useFakeTimers();
  const invoke = vi.fn().mockResolvedValueOnce(list({ status: "unavailable", refreshing: true, models: [], suggestedModel: null })).mockResolvedValue(list());
  const ui = uiWith(invoke);
  const view = renderHook(({ on }) => useFirstModel(ui, "opencode", "s", on), { initialProps: { on: false } });
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(invoke).not.toHaveBeenCalled();
  view.rerender({ on: true });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(view.result.current).toMatchObject({ current: null, launch: {}, choosable: true });
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(view.result.current?.current?.id).toBe("pickle");
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("has no model to name when the list cannot be read or the program is missing", async () => {
  for (const answer of [null, list({ status: "not_installed", models: [] })]) {
    const view = start(vi.fn().mockResolvedValue(answer));
    await act(async () => {});
    expect(view.result.current).toBeNull();
  }
});

it("has Nexus read the program again after a sign-in, once", async () => {
  const invoke = vi.fn().mockResolvedValue(list({ status: "sign_in_required", models: [], suggestedModel: null }));
  const ui = uiWith(invoke);
  const view = renderHook(({ signIns }) => useFirstModel(ui, "opencode", "s", true, signIns), { initialProps: { signIns: 0 } });
  await waitFor(() => expect(view.result.current?.list.status).toBe("sign_in_required"));
  invoke.mockResolvedValue(list());
  view.rerender({ signIns: 1 });
  await waitFor(() => expect(view.result.current?.current?.id).toBe("pickle"));
  expect(invoke.mock.calls.map(([, args]) => args)).toEqual([{ kind: "opencode" }, { kind: "opencode", refresh: true }]);
  view.rerender({ signIns: 1 });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("lets a single model with several efforts be opened", async () => {
  const one = start(vi.fn().mockResolvedValue(list({ models: [model("opus", { efforts: ["low", "high"] })], suggestedModel: "opus" })));
  await waitFor(() => expect(one.result.current?.choosable).toBe(true));
  const plain = start(vi.fn().mockResolvedValue(list({ models: [model("pickle")] })));
  await waitFor(() => expect(plain.result.current?.choosable).toBe(false));
});

it("shows the configured effort for the configured model only", () => {
  const configured = list({ defaultModel: "opus", defaultEffort: "high" });
  expect(resolveModel(configured, undefined)).toMatchObject({ current: { id: "opus" }, effort: "high" });
  expect(resolveModel({ ...configured, defaultModel: "pickle" }, { model: "opus" }).effort).toBe("low");
});

it("ignores a damaged saved choice", async () => {
  for (const saved of ["{", "[]", '{"opencode":{"model":3}}', '{"opencode":null}']) {
    localStorage.setItem("lens.first-chat.models.v1", saved);
    const view = start(vi.fn().mockResolvedValue(list()));
    await waitFor(() => expect(view.result.current?.current?.id).toBe("pickle"));
  }
});

it("reads which half Nexus refused", () => {
  const refusal = (code: string) => new Error(`nexus gateway 400 on /api/v1/agents: {"error":{"code":"${code}","message":"no"}}`);
  expect(refusedModel(refusal("model_refused"))).toBe("model");
  expect(refusedModel(refusal("effort_unsupported"))).toBe("effort");
  expect(refusedModel(refusal("name_taken"))).toBeNull();
  expect(refusedModel(undefined)).toBeNull();
});
