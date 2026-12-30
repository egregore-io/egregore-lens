// @vitest-environment jsdom
// An update that was being written on a ticket when Lens was closed: read once, when Lens starts.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExtensionSurfaceRenderProps, RegisteredExtension } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { registerBundledExtension } from "@/ui/extensions/host";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";

const backend = createFakeActionItemsBackend();
const task = {
  ...EMPTY_DRAFT, id: "pier", ref: "T-12", title: "Mend the pier", description: "Loose planks", status: "todo" as const, createdAt: 1, updatedAt: 1,
};
let extension: RegisteredExtension | null = null;

beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set(task.id, task);
});

afterEach(async () => {
  cleanup();
  await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
  await extension?.dispose();
  delete window.lensElectron;
});

const start = () => {
  extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
};
async function open() {
  const surface = extension!.surfaces.find((entry) => entry.id === "action-board-task")!;
  const params = { taskRef: task.ref };
  const props = {
    extension, surface, updateParams: () => {}, pane: { chatBinding: { resolverId: "lens.comments.task-thread", target: params } },
    contract: { identity: { surfaceId: "ticket-test" }, params, title: task.ref, actions: { close() {}, focus() {}, updateParams() {} } },
  } as unknown as ExtensionSurfaceRenderProps;
  render(<surface.Render {...props} />);
  await screen.findByRole("group", { name: "How it stands" });
}

it("has an update that was being written, in sight and not posted", async () => {
  window.localStorage.setItem("lens.unsent:update:pier@closed", JSON.stringify({ kind: "blocked", body: "Waiting for the planks", findings: "" }));
  start();
  await open();
  fireEvent.click(screen.getByRole("button", { name: "Updates" }));
  const field = await screen.findByRole("textbox", { name: "Add progress" }) as HTMLInputElement;
  expect(field.value).toBe("Waiting for the planks");
  expect(screen.getByRole("button", { name: "Kind of progress: Blocked" })).toBeTruthy();
  expect((await backend.invoke("projects.action_item_updates_list", { item_id: task.id }) as { updates: unknown[] }).updates).toEqual([]);
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(Object.keys(window.localStorage).filter((key) => key.startsWith("lens.unsent:"))).toEqual([]));
});
