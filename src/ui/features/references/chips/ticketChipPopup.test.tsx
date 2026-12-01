// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { buildEscapeCoordinator } from "@/ui/workbench/overlays/escapeCoordinator";
import { registerBundledExtension } from "@/ui/extensions/host";
import {
  ACTION_BOARD_EXTENSION_META,
  registerActionBoardExtension,
} from "@/ui/extensions/action-board/register";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { readActionBoardItems } from "@/ui/extensions/action-board/actionBoardStore";
import {
  openTicketPopup,
  readTicketPopup,
  resetTicketOpenForTest,
} from "@/ui/extensions/action-board/actionBoardTicketOpen";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceScope } from "../ReferenceLink";
import { registerScopedReferenceKind } from "../references";
import { resetReferenceDataForTests } from "./referenceData";
import { ReferenceOverlayRoot, resetReferenceOverlayForTests } from "./referenceOverlay";

const navToSpy = vi.hoisted(() => vi.fn());

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({
  ...(await original<object>()),
  useNavigationOptional: () => ({ to: navToSpy }),
}));

const task242 = {
  ...EMPTY_DRAFT,
  id: "task-242",
  ref: "T-242",
  title: "Ticket popup modal outside Action Board",
  description: "Depends on T-243 for final polish.",
  status: "in_progress" as const,
  priority: "high" as const,
  assignee: { type: "profile" as const, id: "neon" },
  project: "Nexus",
  egregoreProjectId: "p1",
  createdAt: 1000,
  updatedAt: 2000,
};

const task243 = {
  ...EMPTY_DRAFT,
  id: "task-243",
  ref: "T-243",
  title: "Follow-up modal polish",
  description: "Standalone detail body.",
  status: "todo" as const,
  priority: "medium" as const,
  assignee: { type: "profile" as const, id: "vega" },
  project: "Nexus",
  egregoreProjectId: "p1",
  createdAt: 1500,
  updatedAt: 2500,
};

const chip = (kind: string, index = 0) =>
  document.querySelectorAll<HTMLElement>(`.lens-refchip--${kind}`)[index]!;

describe("T-510 ticket chip click outside Action Board opens ActionBoardTicketPopup", () => {
  const disposers: Array<() => void> = [];
  const scopedOpened: unknown[] = [];
  let layout!: ReturnType<typeof useLayoutPort>;
  let extensionDispose: (() => Promise<void>) | null = null;
  let teardownEscape: (() => void) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    resetReferenceDataForTests();
    resetReferenceOverlayForTests();
    resetTicketOpenForTest();
    navToSpy.mockClear();
    scopedOpened.length = 0;
    teardownEscape = buildEscapeCoordinator();
    for (const [kind, grammar, names] of [
      ["t.nexus/agent", { type: "sigil-name", sigil: "@" }, { neon: "a_neon" }],
      ["t.nexus/channel", { type: "sigil-name", sigil: "#" }, { Nexus: "g\n#Nexus" }],
    ] as const) {
      disposers.push(
        registerScopedReferenceKind({
          id: kind,
          grammar: grammar as never,
          provider: {
            index: () => new Map(Object.entries(names).map(([token, entry]) => [token, { id: entry, label: token }])),
            confirm: (token) => ({ target: token }),
          },
          open: (params) => {
            scopedOpened.push(params);
            return true;
          },
        }),
      );
    }
  });

  afterEach(async () => {
    for (const dispose of disposers.splice(0)) dispose();
    cleanup();
    if (extensionDispose) {
      await extensionDispose();
      extensionDispose = null;
    }
    teardownEscape?.();
    teardownEscape = null;
    resetReferenceDataForTests();
    resetReferenceOverlayForTests();
    resetTicketOpenForTest();
    await act(async () => undefined);
  });

  function mountHarness({
    lookupRef,
    keepListPending = false,
  }: {
    lookupRef: (ref: string) => Promise<unknown>;
    keepListPending?: boolean;
  }) {
    const backend = createFakeActionItemsBackend();
    backend.install();
    backend.table.set(task242.id, task242);
    backend.table.set(task243.id, task243);
    const actionItemsDomain = domainActionItemsRuntime();
    const runtime = createTestRuntime({
      actionItems: keepListPending
        ? { ...actionItemsDomain, list: () => new Promise(() => undefined) }
        : actionItemsDomain,
      comments: domainCommentsRuntime(),
      projects: {
        lookupRef,
        list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
        get: async () => ({ resources: [] }),
      } as never,
    });
    installLensRuntime(runtime);
    const extension = registerBundledExtension(
      ACTION_BOARD_EXTENSION_META,
      registerActionBoardExtension,
      { source: "legacy-builtin" },
    );
    extensionDispose = () => extension.dispose();

    function CaptureLayout({ children }: { children: ReactNode }) {
      layout = useLayoutPort();
      return <>{children}</>;
    }

    return render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <CaptureLayout>
            <ReferenceScope value={{ gateway: "g" }}>
              <ReferenceOverlayRoot />
              <StreamdownMarkdown content="Check T-242 with @neon in &Nexus and T-243 and T-999" />
            </ReferenceScope>
          </CaptureLayout>
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
  }

  it("cold start: hover shows ReferencePeek, click dismisses peek and opens real ActionBoardTicketPopup without board mounted, and @agent/#channel remain untouched", async () => {
    expect(readActionBoardItems()).toEqual([]);
    mountHarness({
      keepListPending: true,
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        if (ref === "T-243") return { ref, kind: "task", task: task243 };
        throw new Error("reference not found");
      },
    });

    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    const trigger = chip("ticket", 0);

    // Hover/focus still opens ReferencePeek preview.
    act(() => trigger.focus());
    expect(await screen.findByRole("dialog", { name: "T-242 preview" }, { timeout: 2000 })).toBeTruthy();

    // Clicking dismisses the hover peek (never pins it) and opens the real ActionBoardTicketPopup modal.
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    expect(screen.queryByRole("dialog", { name: "T-242 preview" })).toBeNull();
    expect(dialog.textContent).toContain("Depends on T-243 for final polish.");
    expect(dialog.textContent).not.toContain("This ticket is no longer on the board.");
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);

    // Go to Action Board button is present in the header when opened outside Action Board.
    expect(within(dialog).getByRole("button", { name: "Go to Action Board" })).toBeTruthy();

    // Close via Escape restores focus to the originating chip.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull());
    expect(document.activeElement).toBe(trigger);

    // @agent and #channel chips still behave identically without opening any modal.
    fireEvent.click(chip("agent"));
    fireEvent.click(chip("channel"));
    expect(scopedOpened).toEqual([{ target: "neon" }, { target: "Nexus" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Go to Action Board closes the popup without restoring focus to trigger and navigates to the board", async () => {
    mountHarness({
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });

    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    const trigger = chip("ticket", 0);
    act(() => trigger.focus());
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "T-242" });

    fireEvent.click(within(dialog).getByRole("button", { name: "Go to Action Board" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull());
    expect(document.activeElement).not.toBe(trigger);

    await waitFor(() => expect(navToSpy).toHaveBeenCalledTimes(1));
    expect(navToSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionSurfaceId: "projects-dashboard",
        params: expect.objectContaining({ projectId: "p1", tab: "action-board" }),
      }),
    );
    expect(layout.state.surfaces[layout.state.regions.right.activeSurfaceId ?? ""]?.params?.taskRef).toBe("T-242");
  });

  it("supports backdrop pointerDown and Close button dismissal, while rail-originated pop-out keeps returning to rail without Go to Action Board", async () => {
    mountHarness({
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });

    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    const trigger = chip("ticket", 0);

    // Backdrop click closes and restores focus.
    act(() => trigger.focus());
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "T-242" });
    const layer = document.querySelector<HTMLElement>(".lens-ticket-popup-layer")!;
    fireEvent.pointerDown(layer);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull());
    expect(document.activeElement).toBe(trigger);

    // Header Close button closes and restores focus.
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull());
    expect(document.activeElement).toBe(trigger);

    // Rail-originated pop-out has NO "Go to Action Board" and returns focus to origin.
    const originFocus = vi.fn();
    act(() => {
      expect(openTicketPopup(task242, { surfaceId: "rail-1", focus: originFocus })).toBe(true);
    });
    const railDialog = await screen.findByRole("dialog", { name: "T-242" });
    expect(within(railDialog).queryByRole("button", { name: "Go to Action Board" })).toBeNull();
    fireEvent.click(within(railDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(readTicketPopup()).toBeNull());
    expect(originFocus).toHaveBeenCalledOnce();
  });

  it("guards rapid clicks across two chips with a monotonic epoch and closes an existing popup when a subsequent ticket fails", async () => {
    let resolveSlow!: (value: unknown) => void;
    let resolveFast!: (value: unknown) => void;
    mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") {
          return new Promise((resolve) => {
            resolveSlow = resolve;
          });
        }
        if (ref === "T-243") {
          return new Promise((resolve) => {
            resolveFast = resolve;
          });
        }
        return Promise.reject(new Error("reference not found"));
      },
    });

    await waitFor(() => expect(chip("ticket", 2)).toBeTruthy());
    // Click T-242 (slow), then immediately click T-243 (faster).
    fireEvent.click(chip("ticket", 0));
    fireEvent.click(chip("ticket", 1));

    act(() => {
      resolveFast({ ref: "T-243", kind: "task", task: task243 });
    });
    expect(await screen.findByRole("dialog", { name: "T-243" })).toBeTruthy();

    // Resolving the stale T-242 request later must NOT replace T-243.
    act(() => {
      resolveSlow({ ref: "T-242", kind: "task", task: task242 });
    });
    await act(async () => undefined);
    expect(screen.getByRole("dialog", { name: "T-243" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);

    // If a missing/failed ticket opens while T-243 popup is open, T-243 closes so no popup stacks behind the error overlay.
    fireEvent.click(chip("ticket", 2));
    expect(await screen.findByRole("dialog", { name: "Ticket T-999" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "T-243" })).toBeNull();
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(0);
    expect(document.querySelectorAll(".lens-refoverlay-layer")).toHaveLength(1);
  });

  it("clicking a T-### link inside an outside-board ActionBoardTicketPopup switches the popup cleanly with outsideBoard preserved and 1 backdrop", async () => {
    mountHarness({
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        if (ref === "T-243") return { ref, kind: "task", task: task243 };
        throw new Error("reference not found");
      },
    });

    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    const originalTrigger = chip("ticket", 0);
    act(() => originalTrigger.focus());
    fireEvent.click(originalTrigger);

    const dialog242 = await screen.findByRole("dialog", { name: "T-242" });
    const innerLink = await within(dialog242).findByRole("button", { name: "T-243" });
    fireEvent.click(innerLink);

    const dialog243 = await screen.findByRole("dialog", { name: "T-243" });
    expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);
    expect(within(dialog243).getByRole("button", { name: "Go to Action Board" })).toBeTruthy();
    expect(readTicketPopup()?.outsideBoard).toBe(true);

    // Closing after navigating inside the popup returns focus to the original trigger outside the modal.
    fireEvent.click(within(dialog243).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "T-243" })).toBeNull());
    expect(document.activeElement).toBe(originalTrigger);
  });
});
