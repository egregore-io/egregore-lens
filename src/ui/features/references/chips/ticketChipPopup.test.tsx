// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
import { __resetOverlaysForTest } from "@/stores/workbench/overlays/overlayStore";
import { OverlayHost } from "@/ui/workbench/overlays/OverlayHost";
import { registerBundledExtension } from "@/ui/extensions/host";
import {
  ACTION_BOARD_EXTENSION_META,
  registerActionBoardExtension,
} from "@/ui/extensions/action-board/register";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { readActionBoardItems, refreshActionBoardItems } from "@/ui/extensions/action-board/actionBoardStore";
import { getTicketByIdOrRef } from "@/stores/entities/boardEntityStore";
import {
  openLinkedTicketPopup,
  openTicketPopup,
  readTicketPopup,
  resetTicketOpenForTest,
} from "@/ui/extensions/action-board/actionBoardTicketOpen";
import { registerTicketPopupOverlay } from "@/ui/extensions/action-board/ActionBoardTicketPopup";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { ReferenceScope } from "../ReferenceScope";
import { registerScopedReferenceKind } from "../references";
import { resetReferenceDataForTests } from "./referenceData";
import { resetReferenceOverlayForTests } from "./referenceOverlay";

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
  assignee: { type: "profile" as const, id: "navigator" },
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
  assignee: { type: "profile" as const, id: "verifier" },
  project: "Nexus",
  egregoreProjectId: "p1",
  createdAt: 1500,
  updatedAt: 2500,
};

const chip = (kind: string, index = 0) =>
  document.querySelectorAll<HTMLElement>(`.lens-refchip--${kind}`)[index]!;

describe("ticket chip click outside Action Board opens ActionBoardTicketPopup", () => {
  const disposers: Array<() => void> = [];
  const scopedOpened: unknown[] = [];
  let layout!: ReturnType<typeof useLayoutPort>;
  let extensionDispose: (() => Promise<void>) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    __resetOverlaysForTest();
    resetReferenceDataForTests();
    resetReferenceOverlayForTests();
    resetTicketOpenForTest();
    registerTicketPopupOverlay();
    navToSpy.mockClear();
    scopedOpened.length = 0;
    for (const [kind, grammar, names] of [
      ["t.nexus/agent", { type: "sigil-name", sigil: "@" }, { navigator: "a_navigator" }],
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
    vi.unstubAllGlobals();
    for (const dispose of disposers.splice(0)) dispose();
    cleanup();
    if (extensionDispose) {
      await extensionDispose();
      extensionDispose = null;
    }
    __resetOverlaysForTest();
    resetReferenceDataForTests();
    resetReferenceOverlayForTests();
    resetTicketOpenForTest();
    await act(async () => undefined);
  });

  function mountHarness({
    lookupRef,
    keepListPending = false,
    failList = false,
    seedTable = true,
  }: {
    lookupRef: (ref: string) => Promise<unknown>;
    keepListPending?: boolean;
    failList?: boolean;
    seedTable?: boolean;
  }) {
    const backend = createFakeActionItemsBackend();
    backend.install();
    if (seedTable) {
      backend.table.set(task242.id, task242);
      backend.table.set(task243.id, task243);
    }
    const pendingLists: Array<() => void> = [];
    let released = false;
    const actionItemsDomain = domainActionItemsRuntime();
    const runtime = createTestRuntime({
      actionItems: keepListPending
        ? {
            ...actionItemsDomain,
            list: () =>
              released
                ? actionItemsDomain.list()
                : new Promise((resolve, reject) => {
                    pendingLists.push(() => {
                      void actionItemsDomain.list().then(resolve, reject);
                    });
                  }),
          }
        : failList
          ? {
              ...actionItemsDomain,
              list: () => Promise.reject(new Error("offline")),
              get: () => Promise.reject(new Error("offline")),
              getBatch: () => Promise.reject(new Error("offline")),
            }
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
    extensionDispose = async () => {
      released = true;
      for (const release of pendingLists.splice(0)) release();
      await refreshActionBoardItems().catch(() => undefined);
      await extension.dispose();
    };

    function CaptureLayout({ children }: { children: ReactNode }) {
      layout = useLayoutPort();
      return <>{children}</>;
    }

    const mounted = render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <CaptureLayout>
            <ReferenceScope value={{ gateway: "g" }}>
              <OverlayHost />
              <StreamdownMarkdown content="Check T-242 with @navigator in &Nexus and T-243 and T-999" />
            </ReferenceScope>
          </CaptureLayout>
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
    return { ...mounted, backend };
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
    const dialog = await screen.findByRole("dialog", { name: "T-242" }, { timeout: 5000 });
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
    expect(scopedOpened).toEqual([{ target: "navigator" }, { target: "Nexus" }]);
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
    const dialog = await screen.findByRole("dialog", { name: "T-242" }, { timeout: 5000 });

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
    // (main design; was: the ticket in the right rail): the ticket opens as a tab in the
    // top pane, beside the board.
    expect(layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""]?.params?.taskRef).toBe("T-242");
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
    const dialog = await screen.findByRole("dialog", { name: "T-242" }, { timeout: 5000 });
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
    // Click (slow), then immediately click (faster).
    fireEvent.click(chip("ticket", 0));
    fireEvent.click(chip("ticket", 1));

    act(() => {
      resolveFast({ ref: "T-243", kind: "task", task: task243 });
    });
    expect(await screen.findByRole("dialog", { name: "T-243" })).toBeTruthy();

    // Resolving the stale request later must NOT replace.
    act(() => {
      resolveSlow({ ref: "T-242", kind: "task", task: task242 });
    });
    await act(async () => undefined);
    expect(screen.getByRole("dialog", { name: "T-243" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(1);

    // If a missing/failed ticket opens while popup is open, closes so no popup stacks behind the error overlay.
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

  it("contains keyboard focus inside the open ticket modal including background focus attempts and Shift+Tab", async () => {
    mountHarness({
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket", 0));
    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    expect(dialog).toBe(document.activeElement);

    // Attempting to focus a background chat chip while open pulls focus back inside the modal.
    act(() => chip("ticket", 1).focus());
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Reverse Tab from the dialog loops focus inside the modal.
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("retires the initial lookup snapshot on authoritative deletion or empty read, but not on refresh failure", async () => {
    const { backend } = mountHarness({
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket", 0));
    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    await waitFor(() => expect(getTicketByIdOrRef(task242.id)?.id).toBe(task242.id));

    await act(async () => {
      backend.table.delete(task242.id);
      await refreshActionBoardItems();
    });
    await waitFor(() => expect(getTicketByIdOrRef(task242.id)).toBeNull());
    expect(within(dialog).getByText("This ticket is no longer on the board.")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Edit ticket" })).toBeNull();
  });

  it("keeps initialTask visible when a cold-start board refresh fails", async () => {
    mountHarness({
      failList: true,
      seedTable: false,
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket", 0));
    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    await act(async () => {
      await refreshActionBoardItems();
    });
    expect(dialog.textContent).toContain("Depends on T-243 for final polish.");
    expect(within(dialog).queryByText("This ticket is no longer on the board.")).toBeNull();
  });

  it("retires initialTask on an authoritative empty board read", async () => {
    mountHarness({
      seedTable: false,
      lookupRef: async (ref) => {
        if (ref === "T-242") return { ref, kind: "task", task: task242 };
        throw new Error("reference not found");
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));
    fireEvent.click(chip("ticket", 0));
    const emptyDialog = await screen.findByRole("dialog", { name: "T-242" });
    await waitFor(() => {
      expect(within(emptyDialog).getByText("This ticket is no longer on the board.")).toBeTruthy();
    });
    expect(within(emptyDialog).queryByRole("button", { name: "Edit ticket" })).toBeNull();
  });

  it("cancels a pending ticket lookup if its originating chip is unmounted, and restores focus to the surviving chat chip after a failed nested lookup", async () => {
    let resolvePending!: (value: unknown) => void;
    const task242WithMissingChild = { ...task242, description: "See T-999 missing child." };
    const mounted = mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242WithMissingChild });
        if (ref === "T-243") return new Promise((resolve) => { resolvePending = resolve; });
        return Promise.reject(new Error("reference not found"));
      },
    });
    mounted.backend.table.set(task242.id, task242WithMissingChild);
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    // Click then click missing nested inside the popup -> closing the error shell returns focus to the surviving chat chip.
    const originalChip = chip("ticket", 0);
    act(() => originalChip.focus());
    fireEvent.click(originalChip);
    const parentDialog = await screen.findByRole("dialog", { name: "T-242" });
    const missingNested = await within(parentDialog).findByRole("button", { name: "T-999" });
    fireEvent.click(missingNested);
    const errorDialog = await screen.findByRole("dialog", { name: "Ticket T-999" });
    expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    fireEvent.click(within(errorDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Ticket T-999" })).toBeNull());
    expect(document.activeElement).toBe(originalChip);

    // Clicking and then detaching its originating chip before lookup resolves cancels opening.
    const secondChip = chip("ticket", 1);
    fireEvent.click(secondChip);
    secondChip.remove();
    act(() => {
      resolvePending({ ref: "T-243", kind: "task", task: task243 });
    });
    await act(async () => undefined);
    expect(screen.queryByRole("dialog", { name: "T-243" })).toBeNull();
    expect(readTicketPopup()).toBeNull();
    mounted.unmount();
  });

  it("allows keyboard entry into a nested ticket preview inside the popup while keeping background focus trapped", async () => {
    mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242 });
        if (ref === "T-243") return Promise.resolve({ ref, kind: "task", task: task243 });
        return Promise.reject(new Error("reference not found"));
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    fireEvent.click(chip("ticket", 0));
    const parentDialog = await screen.findByRole("dialog", { name: "T-242" });
    const nestedChip = await within(parentDialog).findByRole("button", { name: "T-243" });

    // Focusing the nested chip opens its portaled preview; ArrowDown enters its Go to Action Board button.
    act(() => nestedChip.focus());
    const preview = await screen.findByRole("dialog", { name: "T-243 preview" }, { timeout: 2000 });
    const previewButton = await within(preview).findByRole("button", { name: "Go to Action Board" });
    fireEvent.keyDown(nestedChip, { key: "ArrowDown" });
    expect(document.activeElement).toBe(previewButton);

    // Tab inside the owned preview is NOT hijacked back into T-42.
    fireEvent.keyDown(previewButton, { key: "Tab" });
    expect(preview.contains(document.activeElement)).toBe(true);

    // Background chat chips outside the popup remain trapped out.
    act(() => chip("ticket", 1).focus());
    expect(parentDialog.contains(document.activeElement)).toBe(true);
  });

  it("cancels a late failed lookup after its originating chip detaches, and cancels a slow nested lookup if the popup switches to another ticket", async () => {
    let rejectDetached!: (error: unknown) => void;
    let resolveSlowNested!: (value: unknown) => void;
    const task245 = {
      ...task243,
      id: "task-245",
      ref: "T-245",
      title: "Slow nested ticket",
      description: "Nested lookup that resolves after a direct switch.",
    };
    const task242WithNested245 = {
      ...task242,
      description: "Inspect T-245 from inside this popup.",
    };
    const task244 = {
      ...task243,
      id: "task-244",
      ref: "T-244",
      title: "Direct replacement ticket",
      description: "Opened directly while nested lookup was in flight.",
    };
    const mounted = mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242WithNested245 });
        if (ref === "T-243") {
          return new Promise((_resolve, reject) => {
            rejectDetached = reject;
          });
        }
        if (ref === "T-245") {
          return new Promise((resolve) => {
            resolveSlowNested = resolve;
          });
        }
        return Promise.reject(new Error("reference not found"));
      },
    });
    mounted.backend.table.set(task242.id, task242WithNested245);
    mounted.backend.table.set(task244.id, task244);
    mounted.backend.table.set(task245.id, task245);
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    // 1) Click from chat, detach chip, then reject lookup -> NO error dialog opens.
    const secondChip = chip("ticket", 1);
    fireEvent.click(secondChip);
    secondChip.remove();
    act(() => {
      rejectDetached(new Error("reference not found"));
    });
    await act(async () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("dialog", { name: "Ticket T-243" })).toBeNull();
    expect(readTicketPopup()).toBeNull();

    // 2) Inside popup click slow nested (independent promise), then replace popup with before resolves -> stays intact.
    fireEvent.click(chip("ticket", 0));
    const parentDialog = await screen.findByRole("dialog", { name: "T-242" });
    const nestedChip = await within(parentDialog).findByRole("button", { name: "T-245" });
    fireEvent.click(nestedChip);
    act(() => {
      openLinkedTicketPopup(task244, null);
    });
    await screen.findByRole("dialog", { name: "T-244" });
    act(() => {
      resolveSlowNested({ ref: "T-245", kind: "task", task: task245 });
    });
    await act(async () => undefined);
    expect(screen.getByRole("dialog", { name: "T-244" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "T-245" })).toBeNull();
    mounted.unmount();
  });

  it("recovers a failed nested ticket lookup on Retry and opens the recovered ticket", async () => {
    let attempts = 0;
    const mounted = mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242 });
        if (ref === "T-243") {
          attempts += 1;
          if (attempts === 1) return Promise.reject(new Error("temporary network error"));
          return Promise.resolve({ ref, kind: "task", task: task243 });
        }
        return Promise.reject(new Error("reference not found"));
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    fireEvent.click(chip("ticket", 0));
    const parentDialog = await screen.findByRole("dialog", { name: "T-242" });
    const nestedChip = await within(parentDialog).findByRole("button", { name: "T-243" });
    fireEvent.click(nestedChip);

    const errorDialog = await screen.findByRole("dialog", { name: "Ticket T-243" });
    expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    fireEvent.click(within(errorDialog).getByRole("button", { name: "Retry T-243" }));

    const recovered = await screen.findByRole("dialog", { name: "T-243" });
    expect(recovered).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Ticket T-243" })).toBeNull();
    expect(attempts).toBe(2);
    mounted.unmount();
  });

  it("prevents a late mounted chat lookup from replacing a newer direct ticket popup", async () => {
    let resolveSlowChat!: (value: unknown) => void;
    const mounted = mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242 });
        if (ref === "T-243") {
          return new Promise((resolve) => {
            resolveSlowChat = resolve;
          });
        }
        return Promise.reject(new Error("reference not found"));
      },
    });
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    // Start slow lookup from connected chat chip, then open directly.
    fireEvent.click(chip("ticket", 1));
    act(() => {
      openLinkedTicketPopup(task242, null);
    });
    await screen.findByRole("dialog", { name: "T-242" });

    // Resolving slow must NOT replace even though 's chat chip is still mounted.
    act(() => {
      resolveSlowChat({ ref: "T-243", kind: "task", task: task243 });
    });
    await act(async () => undefined);
    expect(screen.getByRole("dialog", { name: "T-242" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "T-243" })).toBeNull();
    mounted.unmount();
  });

  it("suspends the ticket popup focus trap when a Decision overlay opens from a D-### chip inside the ticket and closes the full popup stack on Go to board", async () => {
    const task242WithDecision = {
      ...task242,
      description: "Check decision D-7 and D-8 before proceeding.",
    };
    const mounted = mountHarness({
      lookupRef: (ref) => {
        if (ref === "T-242") return Promise.resolve({ ref, kind: "task", task: task242WithDecision });
        if (ref === "D-7") {
          return Promise.resolve({
            ref,
            kind: "decision",
            decision: {
              id: "dec-7",
              ref: "D-7",
              project_id: "p1",
              title: "Approve rollout",
              state: "open",
              question: "Proceed with rollout?",
              options: [{ id: "opt-1", label: "Yes" }],
            },
          });
        }
        if (ref === "D-8") {
          return Promise.resolve({
            ref,
            kind: "decision",
            decision: {
              id: "dec-8",
              ref: "D-8",
              title: "Unscoped decision",
              state: "open",
              question: "No project?",
              options: [{ id: "opt-1", label: "Yes" }],
            },
          });
        }
        return Promise.reject(new Error("reference not found"));
      },
    });
    mounted.backend.table.set(task242.id, task242WithDecision);
    await waitFor(() => expect(chip("ticket", 0).dataset.chipState).toBe("ready"));

    fireEvent.click(chip("ticket", 0));
    const ticketDialog = await screen.findByRole("dialog", { name: "T-242" });

    // A decision with no project_id must not offer a dead "Go to board" handoff action.
    const unscopedDecisionChip = await within(ticketDialog).findByRole("button", { name: "D-8" });
    fireEvent.click(unscopedDecisionChip);
    const unscopedDialog = await screen.findByRole("dialog", { name: "Decision D-8" });
    await waitFor(() => expect(unscopedDialog.textContent).toContain("Unscoped decision"));
    expect(within(unscopedDialog).queryByRole("button", { name: "Go to board" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Decision D-8" })).toBeNull());

    const decisionChip = await within(ticketDialog).findByRole("button", { name: "D-7" });
    act(() => decisionChip.focus());
    expect(document.activeElement).toBe(decisionChip);
    fireEvent.click(decisionChip);

    const decisionDialog = await screen.findByRole("dialog", { name: "Decision D-7" });
    await waitFor(() => {
      expect(decisionDialog.contains(document.activeElement)).toBe(true);
    });

    // While Decision owns the top layer, background chat chips cannot steal focus.
    act(() => chip("ticket", 1).focus());
    expect(decisionDialog.contains(document.activeElement)).toBe(true);

    // Tab and Shift+Tab loop cleanly within the top Decision dialog.
    const decisionButtons = within(decisionDialog).getAllByRole("button");
    const firstBtn = decisionButtons[0]!;
    const lastBtn = decisionButtons[decisionButtons.length - 1]!;
    act(() => lastBtn.focus());
    expect(document.activeElement).toBe(lastBtn);
    fireEvent.keyDown(lastBtn, { key: "Tab" });
    expect(document.activeElement).toBe(firstBtn);
    fireEvent.keyDown(firstBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);

    // Closing the Decision via Escape restores focus directly to the D-7 chip inside
    // and 's focus trap resumes cleanly.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Decision D-7" })).toBeNull());
    expect(document.activeElement).toBe(decisionChip);
    act(() => chip("ticket", 1).focus());
    expect(ticketDialog.contains(document.activeElement)).toBe(true);

    // Re-open D-7 and verify clicking Go to board navigates to p1's Action Board
    // AND closes the full popup stack (both Decision D-7 and originating).
    navToSpy.mockClear();
    act(() => decisionChip.focus());
    fireEvent.click(decisionChip);
    const reopenedDecision = await screen.findByRole("dialog", { name: "Decision D-7" });
    const goToBoardBtn = await within(reopenedDecision).findByRole("button", { name: "Go to board" });
    fireEvent.click(goToBoardBtn);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Decision D-7" })).toBeNull();
      expect(screen.queryByRole("dialog", { name: "T-242" })).toBeNull();
    });
    expect(document.querySelectorAll(".lens-ticket-popup-layer")).toHaveLength(0);
    expect(readTicketPopup()).toBeNull();
    await waitFor(() => {
      expect(navToSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "extension-surface",
          params: expect.objectContaining({
            projectId: "p1",
            tab: "action-board",
            decisionRef: "D-7",
          }),
        }),
      );
    });
    expect(document.activeElement).not.toBe(decisionChip);
    mounted.unmount();
  });

  it("clicking a T-### chip inside a chat message surface opens a non-collapsing.lens-ticket-popup with frame and content", async () => {
    const backend = createFakeActionItemsBackend();
    backend.install();
    backend.table.set(task242.id, task242);
    backend.table.set(task243.id, task243);
    installLensRuntime(
      createTestRuntime({
        actionItems: domainActionItemsRuntime(),
        comments: domainCommentsRuntime(),
        projects: {
          lookupRef: async (ref: string) => {
            if (ref === "T-242") return { ref, kind: "task", task: task242 };
            if (ref === "T-243") return { ref, kind: "task", task: task243 };
            throw new Error("reference not found");
          },
          list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
          get: async () => ({ resources: [] }),
        } as never,
      }),
    );

    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const message = { id: "reply", role: "assistant" as const, content: "Please inspect T-242 in the popup.", timestamp: 1 };
    const mounted = render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <ReferenceScope value={{ gateway: "g" }}>
            <OverlayHost />
            <div data-testid="chat-message-surface">
              <ChatPanel surfaceId="chat" contract={createChatPlaneContract().buildConversation({
                identity: { chatId: "chat", scope: "primary", surfaceId: "chat" },
                transcript: {
                  messages: [message],
                  rows: [{ ...message, kind: "message" }],
                },
                composer: { submit: async () => undefined },
              })} />
            </div>
          </ReferenceScope>
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    const chatSurface = screen.getByTestId("chat-message-surface");
    const ticketChip = await within(chatSurface).findByRole("button", { name: "T-242" });
    await waitFor(() => expect(ticketChip.dataset.chipState).toBe("ready"));

    fireEvent.click(ticketChip);

    const dialog = await screen.findByRole("dialog", { name: "T-242" });
    expect(dialog.classList.contains("lens-ticket-popup")).toBe(true);
    expect(dialog.closest(".lens-ticket-popup-layer")).toBeTruthy();
    expect(dialog.querySelector(".lens-ticket-popup-frame")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^More for/ })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Close" })).toBeTruthy();
    expect(dialog.querySelector("[data-floating-resize-handle]")).toBeNull();
    expect(dialog.querySelector(".lens-floating-surface-bar")).toBeNull();
    expect(dialog.textContent).toContain("Ticket popup modal outside Action Board");
    expect(dialog.textContent).toContain("Depends on T-243 for final polish.");

    const listCss = readFileSync(
      resolve(process.cwd(), "src/ui/extensions/action-board/action-board-list.css"),
      "utf8",
    );
    const layerRule = listCss.match(/\.lens-ticket-popup-layer\s*\{([^}]*)\}/s)?.[1] ?? "";
    const popupRule = listCss.match(/\.lens-ticket-popup\s*\{([^}]*)\}/s)?.[1] ?? "";
    expect(popupRule).toContain("container: rt / inline-size");
    expect(popupRule).toContain("inline-size: min(860px, 100%)");
    expect(layerRule).toMatch(/display:\s*flex|grid-template-columns:\s*minmax\(/);

    mounted.unmount();
  });
});
