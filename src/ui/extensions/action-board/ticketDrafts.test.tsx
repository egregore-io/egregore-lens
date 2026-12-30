// @vitest-environment jsdom
// Text typed on a ticket and not saved outlives the view it was typed in: the
// ticket window and the ticket's tab, over the real store, comments and overlay host.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionSurfaceRenderProps, RegisteredExtension } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { registerBundledExtension } from "@/ui/extensions/host";
import "@/ui/workbench/frame/surfaceHeader";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { EMPTY_DRAFT } from "./actionBoardModel";
import { closeTicketPopup, openTicketPopup } from "./actionBoardTicketOpen";
import { refreshActionBoardItems } from "./actionBoardStore";
import { ACTION_BOARD_EXTENSION_META, registerActionBoardExtension } from "./register";

const backend = createFakeActionItemsBackend();
const pier = { ...EMPTY_DRAFT, id: "pier", ref: "T-12", title: "Mend the pier", description: "Loose planks", createdAt: 1, updatedAt: 1 };
const crane = { ...pier, id: "crane", ref: "T-31", title: "Oil the crane", description: "It squeaks" };
let extension: RegisteredExtension;
const COMMENT = "Comment, or @ someone";
/** The page says so where the text was left. */
const UNSAVED = "What you wrote here is not saved.";

const newLens = () => createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() });

// Lens has the dialog loaded long before anybody opens one.
beforeAll(() => import("./ActionBoardTicketPopup"));
beforeEach(() => {
  backend.reset();
  window.localStorage.clear();
  backend.install();
  installLensRuntime(newLens());
  backend.table.set(pier.id, pier);
  backend.table.set(crane.id, crane);
  extension = registerBundledExtension(ACTION_BOARD_EXTENSION_META, registerActionBoardExtension, { source: "legacy-builtin" });
});

afterEach(async () => {
  act(() => closeTicketPopup({ restoreFocus: false }));
  cleanup();
  await act(async () => undefined);
  await extension.dispose();
  delete window.lensElectron;
});

/** The ticket's own tab in the side panel. */
function openTab(ref: string) {
  const surface = extension.surfaces.find((entry) => entry.id === "action-board-task")!;
  const props = {
    extension, surface, updateParams: () => undefined,
    pane: { chatBinding: { resolverId: "lens.comments.task-thread", target: { taskRef: ref } } },
    contract: {
      identity: { surfaceId: "tab" }, params: { taskRef: ref }, title: ref,
      actions: { close: () => undefined, focus: () => undefined, updateParams: () => undefined },
    },
  } as unknown as ExtensionSurfaceRenderProps;
  const Render = surface.Render;
  const view = render(
    <SurfaceFrame frameKey="tab" placement="main" title={ref} policy={() => ({ placement: "main", title: ref, handlers: {} })}>
      <Render {...props} />
    </SurfaceFrame>,
  );
  return { ...view, box: () => within(view.container) };
}

async function openWindow(ticket = pier) {
  act(() => void openTicketPopup(ticket));
  const dialog = await screen.findByRole("dialog", { name: ticket.ref });
  await within(dialog).findByPlaceholderText(COMMENT);
  return within(dialog);
}

type Box = ReturnType<typeof within>;
const value = (field: HTMLElement) => (field as HTMLTextAreaElement).value;
const edit = async (box: Box) => {
  fireEvent.click(box.getByRole("button", { name: /^Edit( task)?$/ }));
  await box.findByRole("textbox", { name: "Description" });
};
const write = (box: Box, name: string, text: string) => fireEvent.change(box.getByRole("textbox", { name }), { target: { value: text } });
const comment = (box: Box) => box.findByPlaceholderText(COMMENT);

describe("a ticket's unsaved title and description", () => {
  it("are there, marked, when the closed window is opened again, and Cancel drops them", async () => {
    render(<OverlayHost />);
    let box = await openWindow();
    await edit(box);
    write(box, "Title", "Mend the long pier");
    write(box, "Description", "Two loose planks");
    fireEvent.click(box.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    box = await openWindow();
    expect(box.getByText(UNSAVED)).toBeTruthy();
    await edit(box);
    expect(value(box.getByRole("textbox", { name: "Title" }))).toBe("Mend the long pier");
    expect(value(box.getByRole("textbox", { name: "Description" }))).toBe("Two loose planks");
    fireEvent.click(box.getByRole("button", { name: "Cancel" }));
    fireEvent.click(box.getByRole("button", { name: "Discard" }));
    expect(box.queryByText(UNSAVED)).toBeNull();
    fireEvent.click(box.getByRole("button", { name: "Close" }));

    box = await openWindow();
    expect(box.queryByText(UNSAVED)).toBeNull();
    expect(backend.table.get(pier.id)?.title).toBe("Mend the pier");
  });

  it("are one text in the tab and in the window over it, so neither view replaces the other's", async () => {
    render(<OverlayHost />);
    const tab = openTab(pier.ref);
    await comment(tab.box());
    await edit(tab.box());
    write(tab.box(), "Title", "Typed in the tab");
    const box = await openWindow();
    await edit(box);
    expect(value(box.getByRole("textbox", { name: "Title" }))).toBe("Typed in the tab");
    write(box, "Description", "Typed in the window");
    act(() => closeTicketPopup({ restoreFocus: false }));
    expect(value(tab.box().getByRole("textbox", { name: "Title" }))).toBe("Typed in the tab");
    expect(value(tab.box().getByRole("textbox", { name: "Description" }))).toBe("Typed in the window");
  });

  it("say what changed elsewhere while the ticket was closed", async () => {
    const tab = openTab(pier.ref);
    await comment(tab.box());
    await edit(tab.box());
    write(tab.box(), "Description", "Two loose planks");
    tab.unmount();
    await act(async () => {
      backend.table.set(pier.id, { ...pier, description: "Three loose planks", updatedAt: 2 });
      await refreshActionBoardItems();
    });
    const again = openTab(pier.ref);
    await comment(again.box());
    await edit(again.box());
    expect(value(again.box().getByRole("textbox", { name: "Description" }))).toBe("Two loose planks");
    expect(again.box().getByRole("status", { name: "Changed elsewhere" }).textContent).toContain("Three loose planks");
  });

  it("belong to their ticket and to the Lens they were typed in", async () => {
    const tab = openTab(pier.ref);
    await comment(tab.box());
    await edit(tab.box());
    write(tab.box(), "Title", "Mend the long pier");
    tab.unmount();
    const other = openTab(crane.ref);
    await comment(other.box());
    expect(other.box().queryByText(UNSAVED)).toBeNull();
    other.unmount();
    installLensRuntime(newLens());
    const elsewhere = openTab(pier.ref);
    await comment(elsewhere.box());
    expect(elsewhere.box().queryByText(UNSAVED)).toBeNull();
  });
});

describe("a comment being written on a ticket", () => {
  it("is there when the ticket is opened again, in the window and in the tab", async () => {
    render(<OverlayHost />);
    let box = await openWindow();
    fireEvent.change(await comment(box), { target: { value: "Which planks" } });
    act(() => closeTicketPopup({ restoreFocus: false }));

    box = await openWindow(crane);
    expect(value(await comment(box))).toBe("");
    act(() => closeTicketPopup({ restoreFocus: false }));

    const tab = openTab(pier.ref);
    await waitFor(async () => expect(value(await comment(tab.box()))).toBe("Which planks"));
    fireEvent.change(await comment(tab.box()), { target: { value: "Which planks?" } });
    tab.unmount();
    box = await openWindow();
    expect(value(await comment(box))).toBe("Which planks?");
  });

  it("is not shown in another Lens", async () => {
    const tab = openTab(pier.ref);
    fireEvent.change(await comment(tab.box()), { target: { value: "Which planks" } });
    tab.unmount();
    installLensRuntime(newLens());
    expect(value(await comment(openTab(pier.ref).box()))).toBe("");
  });
});

describe("an update being written on a ticket", () => {
  const openUpdates = async (box: Box) => {
    await comment(box);
    fireEvent.click(box.getByRole("button", { name: "Updates" }));
  };

  it("is there when the ticket is opened again, only on its own ticket, and gone once it is posted", async () => {
    render(<OverlayHost />);
    let box = await openWindow();
    await openUpdates(box);
    write(box, "Add progress", "Half the planks are in");
    act(() => closeTicketPopup({ restoreFocus: false }));

    box = await openWindow(crane);
    await openUpdates(box);
    expect(value(box.getByRole("textbox", { name: "Add progress" }))).toBe("");
    act(() => closeTicketPopup({ restoreFocus: false }));

    const tab = openTab(pier.ref);
    await openUpdates(tab.box());
    const field = tab.box().getByRole("textbox", { name: "Add progress" });
    expect(value(field)).toBe("Half the planks are in");
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(value(tab.box().getByRole("textbox", { name: "Add progress" }))).toBe(""));
    expect(await tab.box().findByText("Half the planks are in")).toBeTruthy();
    tab.unmount();
    box = await openWindow();
    await openUpdates(box);
    expect(value(box.getByRole("textbox", { name: "Add progress" }))).toBe("");
  });
});
