// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HarnessModel, HarnessModels } from "../model";
import { resolveModel, type FirstModel as Model, type ModelPick } from "../harnessModels";
import { FirstModel } from "./FirstModel";

afterEach(cleanup);
const row = (id: string, more: Partial<HarnessModel> = {}): HarnessModel =>
  ({ id, name: id, free: false, requiresSignIn: false, efforts: [], ...more });
const many = [
  row("zen/big-pickle", { name: "Big Pickle Free", free: true }), row("zen/hy", { name: "Hy4 flash Free", free: true }),
  row("go/glm", { name: "GLM-5.4", efforts: ["low", "high"], defaultEffort: "low" }),
  ...["Opus", "Sonnet", "Haiku", "Sol", "Astra", "Grok", "Kimi"].map(name => row(`paid/${name}`, { name, requiresSignIn: true })),
];
function show(more: Partial<HarnessModels> = {}, pick?: ModelPick, onSignIn?: () => void) {
  const list: HarnessModels = { kind: "opencode", status: "ok", refreshing: false, suggestedModel: "zen/big-pickle", models: many, ...more };
  const choose = vi.fn();
  const model: Model = {
    kind: list.kind, list, launch: {}, choose, settling: false, ...resolveModel(list, pick),
    choosable: list.status !== "unsupported" && !(list.status === "ok" && list.models.length === 1),
    effort: resolveModel(list, pick).effort,
  };
  render(<FirstModel model={model} why="" disabled={false} onSignIn={onSignIn} />);
  return { choose, open: () => fireEvent.keyDown(screen.getByRole("button", { name: /^Model:/ }), { key: "ArrowDown" }) };
}

it("starts on the free suggestion and lists what is ready before what needs a sign-in", async () => {
  const { choose, open } = show();
  expect(screen.getByRole("button").textContent).toBe("Big PickleFree");
  open();
  const groups = (await screen.findAllByRole("group")).map(group => [group.getAttribute("aria-label"), within(group).getAllByRole("menuitemcheckbox").length]);
  expect(groups).toEqual([["Free, ready now", 2], ["Signed in", 1], ["With your sign-in", 7]]);
  expect(screen.getByRole("menuitemcheckbox", { name: "Big Pickle" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Opus" }));
  expect(choose).toHaveBeenCalledWith({ model: "paid/Opus" });
});

it("finds a model by typing and takes the first one with Enter", async () => {
  const { choose, open } = show();
  open();
  const field = await screen.findByLabelText("Search models");
  fireEvent.change(field, { target: { value: "zzz" } });
  expect(screen.getByText("No models match “zzz”.")).toBeTruthy();
  fireEvent.change(field, { target: { value: "hy4" } });
  expect(screen.getAllByRole("menuitemcheckbox")).toHaveLength(1);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(choose).toHaveBeenCalledWith({ model: "zen/hy" });
});

it("sets the effort only for a model that has one", async () => {
  const { choose, open } = show({}, { model: "go/glm" });
  expect(screen.getByRole("button").textContent).toBe("GLM-5.4Low");
  open();
  fireEvent.change(await screen.findByLabelText("Effort"), { target: { value: "1" } });
  expect(choose).toHaveBeenCalledWith({ model: "go/glm", effort: "high" });
  cleanup();
  show().open();
  await screen.findByLabelText("Search models");
  expect(screen.queryByLabelText("Effort")).toBeNull();
});

it("says that a sign-in comes with the message", () => {
  show({}, { model: "paid/Opus" });
  expect(screen.getByRole("button").textContent).toBe("OpusSign in when you send");
});

it("offers the program's own model when Nexus suggests none", async () => {
  const { choose, open } = show({ kind: "claude", suggestedModel: null, models: [row("opus"), row("sonnet")] }, { model: "opus" });
  open();
  expect(screen.queryByLabelText("Search models")).toBeNull();
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Default model/ }));
  expect(choose).toHaveBeenCalledWith({ model: null });
});

it("explains an empty list: still reading, failed, or signed out", async () => {
  show({ status: "unavailable", refreshing: true, models: [], suggestedModel: null }).open();
  expect(await screen.findByText("Looking for models. You can send already.")).toBeTruthy();
  cleanup();
  show({ status: "unavailable", models: [], suggestedModel: null }).open();
  expect(await screen.findByText(/could not read the models/)).toBeTruthy();
  cleanup();
  const signIn = vi.fn();
  show({ kind: "claude", status: "sign_in_required", models: [], suggestedModel: null }, undefined, signIn).open();
  fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
  expect(signIn).toHaveBeenCalledOnce();
});

it("looks the same and opens when there is nothing to choose", async () => {
  show({ models: [many[0]!] }).open();
  expect(await screen.findAllByRole("menuitemcheckbox")).toHaveLength(1);
  cleanup();
  const { open } = show({ kind: "hermes", status: "unsupported", models: [], suggestedModel: null });
  expect(screen.getByRole("button").textContent).toBe("Default model");
  open();
  expect((await screen.findByRole("status")).textContent).toBe("Hermes picks the model by itself.");
});

it("claims no model without a list, and opens to say why", async () => {
  const why = "Lens is still asking OpenCode for its models.";
  const view = render(<FirstModel why={why} disabled={false} />);
  const button = screen.getByRole("button", { name: "Model: Default model" });
  fireEvent.keyDown(button, { key: "ArrowDown" });
  expect((await screen.findByRole("status")).textContent).toBe(why);
  const list: HarnessModels = { kind: "opencode", status: "ok", refreshing: false, suggestedModel: many[0]!.id, models: many };
  view.rerender(<FirstModel why={why} disabled={false} model={{ kind: "opencode", list, launch: {}, choose: vi.fn(), settling: false, choosable: true, ...resolveModel(list, undefined), effort: undefined }} />);
  // The same button takes the name on, open or not.
  expect(screen.getByRole("button", { hidden: true, name: "Model: Big Pickle" })).toBe(button);
});
