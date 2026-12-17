// @vitest-environment jsdom
// The right-panel tab a decision's comment tile opens: the decision named by
// `D-<n>`, its comment threads with the requested one expanded and a live
// composer, through the real runtime bindings and the fake backend.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionSurfaceRenderProps, RegisteredExtension } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import * as domain from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { registerBundledExtension } from "@/ui/extensions/host";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";

const backend = createFakeActionItemsBackend();
let extension: RegisteredExtension;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(),
    projects: { lookupRef: domain.lookupRef } as never,
  }));
  extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
  await extension.dispose();
  delete window.lensElectron;
});

function decisionTab(params: Record<string, string>) {
  const surface = extension.surfaces.find((entry) => entry.id === "action-board-decision")!;
  const close = vi.fn();
  const updateParams = vi.fn();
  const props = {
    extension, surface, updateParams, pane: {},
    contract: { params, title: params.decisionRef, actions: { close, updateParams } },
  } as unknown as ExtensionSurfaceRenderProps;
  const Render = surface.Render;
  const view = render(<Render {...props} />);
  const navigate = (next: Record<string, string>) =>
    view.rerender(<Render {...props} contract={{ ...props.contract, params: next }} />);
  return { close, updateParams, navigate };
}

it("registers an independent right-panel tab addressed by the decision and thread", () => {
  expect(extension.surfaces.find((entry) => entry.id === "action-board-decision")).toMatchObject({
    preferredSlot: "right", regionClaim: "shared", listed: false,
    restorableParams: ["decisionRef", "threadRef"],
  });
});

it("uses the resolved decision project default and clears it on a projectless retarget", async () => {
  const get = vi.fn(async (id: string) => ({
    project: { id, metadata: { appearance: {
      defaults: { accent: "Coral" },
      board: { accent: "Gold", finish: "Solid", layout: "cards" },
    } } },
  }));
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(),
    projects: { lookupRef: domain.lookupRef, get } as never,
  }));
  const owned = backend.seedDecision({ project_id: "p1", title: "Owned" });
  const loose = backend.seedDecision({ title: "Loose" });
  const { navigate } = decisionTab({ decisionRef: owned.ref, projectId: "untrusted" });
  const section = await screen.findByRole("region", { name: `Decision ${owned.ref}` });
  await waitFor(() => expect(section.dataset.pcAccent).toBe("Coral"));
  expect(get).toHaveBeenCalledWith("p1");
  navigate({ decisionRef: loose.ref });
  const next = await screen.findByRole("region", { name: `Decision ${loose.ref}` });
  expect(next.dataset.pcAccent).toBeUndefined();
  expect(get).not.toHaveBeenCalledWith("untrusted");
});

it("opens the decision at its comment thread, with its title and a live composer", async () => {
  const decision = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
  const earlier = await domain.openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
  await domain.appendComment(earlier.id, { kind: "note", body: "Earlier topic" });
  const thread = await domain.openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
  await domain.appendComment(thread.id, { kind: "note", body: "Postgres or SQLite?" });
  await domain.openCommentThread({ kind: "decision", v: 1, decisionId: backend.seedDecision({ title: "Other" }).id });

  const { updateParams } = decisionTab({ decisionRef: decision.ref, threadRef: thread.ref });

  expect(await screen.findByRole("heading", { name: "Pick a database" })).toBeTruthy();
  await waitFor(() => expect(updateParams).toHaveBeenCalledWith({}, { title: `${decision.ref} · Pick a database` }));
  const discussion = await screen.findByRole("article", { name: `Comment thread ${thread.ref}` });
  expect(discussion.querySelector("details")?.open).toBe(true);
  expect(within(discussion).getByRole("textbox", { name: `Comment on ${thread.ref}` })).toBeTruthy();
  expect(screen.getAllByRole("article").map((node) => node.getAttribute("aria-label")).sort()).toEqual(
    [`Comment thread ${earlier.ref}`, `Comment thread ${thread.ref}`].sort(),
  );
});

it("keeps each unsent reply with its decision thread across explicit address changes", async () => {
  const decision = backend.seedDecision({ title: "Choose a release" });
  const subject = { kind: "decision" as const, v: 1 as const, decisionId: decision.id };
  const alpha = await domain.openCommentThread(subject);
  const beta = await domain.openCommentThread(subject);
  const address = (threadRef: string) => ({ decisionRef: decision.ref, threadRef });
  const composer = (ref: string) => screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Comment on ${ref}` });
  const { navigate } = decisionTab(address(alpha.ref));
  fireEvent.change(await composer(alpha.ref), { target: { value: "Draft for Alpha" } });

  navigate(address(beta.ref));
  const second = await composer(beta.ref);
  expect(second.value).toBe("");
  fireEvent.change(second, { target: { value: "Draft for Beta" } });
  navigate(address(alpha.ref));
  expect((await composer(alpha.ref)).value).toBe("Draft for Alpha");
  navigate(address(beta.ref));
  expect((await composer(beta.ref)).value).toBe("Draft for Beta");
  expect((await domain.listCommentEntries(alpha.id)).entries).toEqual([]);
  expect((await domain.listCommentEntries(beta.id)).entries).toEqual([]);
});

it("separates drafts when the runtime serving the same aliases and opaque ids changes", async () => {
  const decision = backend.seedDecision({ title: "Choose a release" });
  const thread = await domain.openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
  const address = { decisionRef: decision.ref, threadRef: thread.ref };
  const { navigate } = decisionTab(address);
  const composer = () => screen.findByRole<HTMLTextAreaElement>("textbox", { name: `Comment on ${thread.ref}` });
  fireEvent.change(await composer(), { target: { value: "Private to original runtime" } });

  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime(),
    projects: { lookupRef: domain.lookupRef } as never,
  }));
  navigate(address);
  expect((await composer()).value).toBe("");
});

it("reveals manually folded history on a new request for that address", async () => {
  const decision = backend.seedDecision({ title: "Choose a release" });
  const thread = await domain.openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
  await domain.appendComment(thread.id, { kind: "note", body: "Reason to ship" });
  const address = { decisionRef: decision.ref, threadRef: thread.ref };
  const { navigate } = decisionTab(address);
  const discussion = await screen.findByRole("article", { name: `Comment thread ${thread.ref}` });
  const history = discussion.querySelector("details")!;
  const input = within(discussion).getByRole<HTMLTextAreaElement>("textbox");
  expect(history.open).toBe(true);
  fireEvent.click(history.querySelector("summary")!);
  fireEvent.change(input, { target: { value: "Unsent" } });
  expect(history.open).toBe(false);
  navigate({ ...address, threadOpenRequest: "clicked-again" });
  expect(discussion.querySelector("details")?.open).toBe(true);
  expect(within(discussion).getByRole<HTMLTextAreaElement>("textbox").value).toBe("Unsent");
  fireEvent.click(history.querySelector("summary")!);
  navigate({ ...address, threadOpenRequest: "clicked-again" });
  expect(history.open).toBe(false);
});

it("says a decision that cannot be found is unavailable, with no composer", async () => {
  decisionTab({ decisionRef: "D-99", threadRef: "TH-1" });
  // "Loading decision" is a status too until the lookup answers.
  expect((await screen.findByText("Decision D-99 is unavailable.")).getAttribute("role")).toBe("status");
  expect(screen.queryByRole("textbox")).toBeNull();
});

it.each([
  [{ decisionRef: "T-12", threadRef: "TH-1" }],
  [{ decisionRef: "D-1", threadRef: "nope" }],
  [{ threadRef: "TH-1" }],
])("refuses an address that is not a decision discussion: %o", async (params) => {
  decisionTab(params as Record<string, string>);
  expect((await screen.findByRole("alert")).textContent).toBe("Decision discussion unavailable.");
  expect(screen.queryByRole("textbox")).toBeNull();
});
