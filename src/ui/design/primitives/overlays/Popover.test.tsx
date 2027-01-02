// @vitest-environment jsdom
// The Popover trigger wrapper forwards its DOM ref. React 18 drops a ref given
// to a plain function component, so a Slot that wraps the trigger (a tooltip
// trigger, as in the comments provenance icons) would never reach the button:
// the tooltip could show its text without being anchored to it.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { Slot } from "radix-ui";
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Button } from "../controls/Button";
import { ModalDialog } from "../../patterns/frames/ModalDialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./ContextMenu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./DropdownMenu";
import { Popover, PopoverContent, PopoverTrigger } from "./Popover";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "./Tooltip";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const REF_WARNING = /cannot be given refs|forwardRef/i;

function refWarnings(spy: MockInstance<(...args: unknown[]) => void>) {
  return spy.mock.calls.filter((args) =>
    args.some((arg) => typeof arg === "string" && REF_WARNING.test(arg)),
  );
}

describe("PopoverTrigger ref forwarding", () => {
  // First in this file on purpose: React reports a dropped ref once per site.
  it("anchors a wrapping tooltip to the actual button (the comments composition), with no React ref warning", async () => {
    const errors = vi.spyOn(console, "error");
    render(
      <TooltipProvider>
        <Popover>
          <TooltipRoot>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button aria-label="Explain">i</Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>Explains</TooltipContent>
          </TooltipRoot>
          <PopoverContent>Details</PopoverContent>
        </Popover>
      </TooltipProvider>,
    );
    const button = screen.getByRole("button", { name: "Explain" });
    act(() => button.focus());
    const wrapper = (await screen.findByRole("tooltip")).closest<HTMLElement>(
      "[data-radix-popper-content-wrapper]",
    );
    // Unanchored popper content stays parked off screen at this transform.
    await waitFor(() => expect(wrapper?.style.transform).not.toBe("translate(0, -200%)"));
    expect(refWarnings(errors)).toEqual([]);
  });

  it("hands the ref of a wrapping Slot (what a tooltip trigger uses) to the actual button", () => {
    const errors = vi.spyOn(console, "error");
    const slotRef = createRef<HTMLButtonElement>();
    render(
      <Popover>
        <Slot.Root ref={slotRef}>
          <PopoverTrigger asChild>
            <Button aria-label="Explain">i</Button>
          </PopoverTrigger>
        </Slot.Root>
        <PopoverContent>Details</PopoverContent>
      </Popover>,
    );
    expect(slotRef.current).toBe(screen.getByRole("button", { name: "Explain" }));
    expect(refWarnings(errors)).toEqual([]);
  });

  it("forwards its own ref to the actual button", () => {
    const errors = vi.spyOn(console, "error");
    const ref = createRef<HTMLButtonElement>();
    render(
      <Popover>
        <PopoverTrigger ref={ref}>Open</PopoverTrigger>
        <PopoverContent>Details</PopoverContent>
      </Popover>,
    );
    expect(ref.current).toBe(screen.getByRole("button", { name: "Open" }));
    expect(ref.current?.tagName).toBe("BUTTON");
    expect(refWarnings(errors)).toEqual([]);
  });

  it("still opens on click, closes on Escape and returns focus to the trigger", async () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <Popover>
        <PopoverTrigger asChild ref={ref}>
          <Button>Open</Button>
        </PopoverTrigger>
        <PopoverContent>Details</PopoverContent>
      </Popover>,
    );
    const button = screen.getByRole("button", { name: "Open" });
    expect(ref.current).toBe(button);
    act(() => button.focus());
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await waitFor(() =>
      expect(document.getElementById(button.getAttribute("aria-controls") ?? "")?.textContent).toBe("Details"),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(button.getAttribute("aria-expanded")).toBe("false"));
    await waitFor(() => expect(document.activeElement).toBe(button));
  });
});

describe("Overlay containment and submenu portaling", () => {
  it("closes an open Popover on Escape without closing the ModalDialog underneath", async () => {
    const onCloseDialog = vi.fn();
    render(
      <ModalDialog title="Settings" onClose={onCloseDialog}>
        <Popover>
          <PopoverTrigger asChild>
            <Button>Options</Button>
          </PopoverTrigger>
          <PopoverContent>Popover body</PopoverContent>
        </Popover>
      </ModalDialog>,
    );
    const trigger = screen.getByRole("button", { name: "Options" });
    fireEvent.click(trigger);
    expect(await screen.findByText("Popover body")).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByText("Popover body")).toBeNull());
    expect(onCloseDialog).not.toHaveBeenCalled();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onCloseDialog).toHaveBeenCalledTimes(1);
  });

  it("closes an open DropdownMenu on Escape without closing the ModalDialog underneath", async () => {
    const onCloseDialog = vi.fn();
    render(
      <ModalDialog title="Confirm" onClose={onCloseDialog}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger asChild>
            <Button>Actions</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Rename</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ModalDialog>,
    );
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeTruthy();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull());
    expect(onCloseDialog).not.toHaveBeenCalled();
  });

  it("portals DropdownMenuSubContent outside the parent scrollable menu", async () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger asChild>
          <Button>Actions</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>Role</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Reviewer</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const subItem = await screen.findByRole("menuitem", { name: "Reviewer" });
    const subMenu = subItem.closest('[data-slot="dropdown-menu-sub-content"]');
    const allMenus = screen.getAllByRole("menu");
    const parentMenu = allMenus.find((menu) => menu !== subMenu);
    expect(subMenu).not.toBeNull();
    expect(parentMenu).toBeTruthy();
    expect(parentMenu?.contains(subMenu)).toBe(false);
    expect(document.body.contains(subMenu)).toBe(true);
  });

  it("portals ContextMenuSubContent outside the parent scrollable context menu", async () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger>
          <div>Row</div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuSub open>
            <ContextMenuSubTrigger>Move</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Top</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText("Row"));
    const subItem = await screen.findByRole("menuitem", { name: "Top" });
    const subMenu = subItem.closest('[role="menu"]');
    const allMenus = screen.getAllByRole("menu");
    const parentMenu = allMenus.find((menu) => menu !== subMenu);
    expect(parentMenu).toBeTruthy();
    expect(parentMenu?.contains(subMenu)).toBe(false);
    expect(document.body.contains(subMenu)).toBe(true);
  });
});
