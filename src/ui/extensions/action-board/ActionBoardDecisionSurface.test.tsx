// @vitest-environment jsdom
// The right-panel tab a decision's comment tile opens: the decision named by
// `D-<n>`, its comment threads with the requested one expanded and a live
// composer, through the real runtime bindings and the fake backend.
import { act, cleanup, render, screen, within } from "@testing-library/react";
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
  render(<Render {...props} />);
  return { close, updateParams };
}

it("registers an independent right-panel tab addressed by the decision and thread", () => {
  expect(extension.surfaces.find((entry) => entry.id === "action-board-decision")).toMatchObject({
    preferredSlot: "right", regionClaim: "shared", listed: false,
    restorableParams: ["decisionRef", "threadRef"],
  });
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
  expect(updateParams).toHaveBeenCalledWith({}, { title: `${decision.ref} · Pick a database` });
  const discussion = await screen.findByRole("article", { name: `Comment thread ${thread.ref}` });
  expect(discussion.querySelector("details")?.open).toBe(true);
  expect(within(discussion).getByRole("textbox", { name: `Comment on ${thread.ref}` })).toBeTruthy();
  expect(screen.getAllByRole("article").map((node) => node.getAttribute("aria-label")).sort()).toEqual(
    [`Comment thread ${earlier.ref}`, `Comment thread ${thread.ref}`].sort(),
  );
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
