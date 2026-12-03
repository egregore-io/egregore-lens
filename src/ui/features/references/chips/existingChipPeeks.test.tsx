// @vitest-environment jsdom
// Owner 2026-11-25: "hover should work for every chip too". The chips the
// app already draws (a ticket or decision number, the owner on a task, a
// recipient, a channel row) show the same peek on hover; a chip that is a
// control keeps its own click (copy, open a menu) and is never blocked.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { CopyAlias } from "@/ui/extensions/action-board/ActionBoardShared";
import { registerScopedReferenceKind } from "../references";
import { PeekFor } from "./kindChips";
import { resetReferenceDataForTests } from "./referenceData";

const task = {
  id: "task-242", ref: "T-242", title: "Message to an agy agent refused", description: "**Now:** PASSED",
  status: "in_review", assignee: { type: "profile", id: "nimbus" }, project: "Nexus", egregoreProjectId: "", updatedAt: Date.now(),
};
const lookupRef = vi.fn(async (ref: string): Promise<unknown> => {
  if (ref === "T-242") return { ref, kind: "task", task };
  throw new Error("reference not found");
});
const disposers: Array<() => void> = [];

beforeEach(() => {
  resetReferenceDataForTests();
  lookupRef.mockClear();
  installLensRuntime(createTestRuntime({ projects: { lookupRef: (ref: string) => lookupRef(ref) } } as never));
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

function hover(element: Element) {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
}

describe("existing chips peek on hover, keeping their own click", () => {
  it("a board alias (the copy control) shows the ticket's peek and still copies on click", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<CopyAlias alias="T-242" what="task" />);
    const control = screen.getByRole("button", { name: "Copy task alias T-242" });
    hover(control);
    const peek = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.textContent).toContain("Message to an agy agent refused"));
    fireEvent.click(control);
    expect(writeText).toHaveBeenCalledWith("T-242");
  });

  it("a menu button (the task owner) opens its menu on click; hovering it shows no peek, only the owner's name", async () => {
    const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } = await import("@/ui/design/primitives");
    render(
      <DropdownMenu>
        <PeekFor person={{ name: "nimbus", role: "Owner of this task" }} anchor="inline">
          <DropdownMenuTrigger asChild>
            <button type="button">neon</button>
          </DropdownMenuTrigger>
        </PeekFor>
        <DropdownMenuContent><DropdownMenuItem>paul</DropdownMenuItem></DropdownMenuContent>
      </DropdownMenu>,
    );
    const trigger = screen.getByRole("button", { name: "nimbus" });
    expect(trigger.getAttribute("title")).toBe("nimbus");
    hover(trigger);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    expect(await screen.findByRole("menuitem", { name: "prism" })).toBeTruthy();
  });

  it("a channel row on the connected Gateway peeks at the channel's latest messages", async () => {
    disposers.push(registerScopedReferenceKind({
      id: "test.nexus/channel",
      grammar: { type: "sigil-name", sigil: "#" },
      provider: {
        index: (scope) => (scope.gateway === "http://g" ? new Map([["Nexus", { id: "g\n#Nexus", label: "# Nexus" }]]) : null),
        confirm: (token) => ({ target: token }),
        peek: () => ({ type: "channel", name: "Nexus", members: 6, messages: [{ from: "triage", when: Date.now(), text: "Right. Ticket hover: the full title" }] }),
      },
      open: () => true,
    }));
    render(<PeekFor channel="Nexus" scope={{ gateway: "http://g" }}><button type="button"># Nexus</button></PeekFor>);
    hover(screen.getByRole("button", { name: "# Nexus" }));
    const peek = await screen.findByRole("tooltip", { name: "#Nexus preview" }, { timeout: 2000 });
    await waitFor(() => expect(peek.textContent).toMatch(/6 members.*trisha.*Right\. Ticket hover/));
    expect(peek.querySelector('.lens-peek-lead[data-lead="channel"] svg.lens-refchip-icon')).not.toBeNull();
    expect(peek.querySelector(".lens-refchip-amp")).toBeNull();
  });
});
