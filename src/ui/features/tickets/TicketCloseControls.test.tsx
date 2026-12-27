// @vitest-environment jsdom
import { forwardRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { PersistedActionItem, ProjectRuntimeLink } from "@/runtime/types/projects";
import { __actionColumnsTest, builtInColumns } from "@/stores/actionColumns";
import {
  resolveTicketOwnerTarget,
  sanitizeTicketCloseNote,
  ticketLifecycleIdempotencyKey,
} from "@/stores/extensions/ticketClose";
import { ActionDetail } from "@/ui/extensions/action-board/ActionBoardDetail";
import { ActionBoardList } from "@/ui/extensions/action-board/ActionBoardList";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { TickTickActionList } from "@/ui/extensions/action-board/ActionBoardViews";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { ReferencePeek, usePeekPopout } from "@/ui/features/references/chips/ReferencePeek";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";

const deliveryMocks = vi.hoisted(() => ({
  send: vi.fn(),
  links: [] as ProjectRuntimeLink[],
  fleetRows: [] as Array<{ linkId: string; label: string; state: "online" | "offline" | "unresolved" }>,
}));

vi.mock("@/stores/extensions/extensionHost", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/stores/extensions/extensionHost")>();
  return {
    ...original,
    listRegisteredProjectIntegrations: () => [
      {
        extension: { id: "nexus-test", name: "Nexus Test" },
        integration: {
          id: "nexus-chat",
          fleetDeclaration: { kinds: ["nexus-agent"] },
          fleet: {
            getSnapshot: () => deliveryMocks.fleetRows,
            subscribe: () => () => undefined,
            refresh: async () => undefined,
          },
          commentDelivery: {
            send: (args: { link: ProjectRuntimeLink; message: string; idempotencyKey: string }) =>
              deliveryMocks.send(args),
          },
        },
      },
    ],
  };
});

const C35_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function makeTarget(id: string, label: string, targetId = `a_${id}`): CommentDeliveryTarget {
  return {
    linkId: `link-${id}`,
    label,
    recipient: {
      projectId: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:4100",
      targetId,
    },
    state: "online",
  };
}

function makeLink(id: string, label: string, targetId = `a_${id}`): ProjectRuntimeLink {
  return {
    id: `link-${id}`,
    project_id: "p1",
    kind: "nexus-agent",
    source: "http://127.0.0.1:4100",
    target_id: targetId,
    provider_id: null,
    integration_id: null,
    metadata: { label },
    created_at: 1000,
    updated_at: 1000,
  } as unknown as ProjectRuntimeLink;
}

function makeTicket(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "t-42",
    ref: "T-42",
    title: "Fix login timeout",
    description: "**Now:** Investigate timeout handling.",
    status: "in_progress",
    // the owner is stored by its exact id (names never match).
    assignee: { type: "user", id: "a_bot" },
    egregoreProjectId: "p1",
    project: "Lens",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_050_000,
    statusChangedAt: 1_700_000_050_000,
    completedAt: null,
    ...patch,
  };
}

let updateMock: ReturnType<typeof vi.fn>;
let closeMock: ReturnType<typeof vi.fn>;
let lookupRefMock: ReturnType<typeof vi.fn>;
let storedTickets: Record<string, PersistedActionItem>;

function installRuntime(options: { omitUpdate?: boolean } = {}) {
  closeMock = vi.fn(async ({itemId, reason}: {itemId: string; reason?: string}) => {
    const current = storedTickets[itemId];
    const canonicalItem = { ...current, status: "done", updatedAt: current.updatedAt + 100,
      ...(reason ? {latestUpdate: {id:"close", kind:"note" as const, body:reason, author:"user", auto:false, createdAt:current.updatedAt + 100}} : {}) };
    storedTickets[itemId] = canonicalItem;
    return {ok: true, canonicalItem};
  });
  updateMock = vi.fn(
    async (
      id: string,
      patch: Partial<PersistedActionItem>,
      opts: { expectedProjectId?: string; expectedUpdatedAt?: number; updateNote?: string } = {},
    ) => {
      const current = storedTickets[id] ?? (makeTicket({ id }) as PersistedActionItem);
      const next: PersistedActionItem = {
        ...current,
        ...patch,
        updatedAt: current.updatedAt + 100,
        ...(opts.updateNote
          ? {
              latestUpdate: {
                id: "upd-1",
                kind: "note",
                body: opts.updateNote,
                author: "user",
                auto: false,
                createdAt: current.updatedAt + 100,
              },
              updateCount: (current.updateCount ?? 0) + 1,
            }
          : {}),
      };
      storedTickets[id] = next;
      return next;
    },
  );

  lookupRefMock = vi.fn(async (ref: string) => {
    const match = Object.values(storedTickets).find((item) => item.ref === ref);
    if (!match) throw new Error("reference not found");
    return { ref, kind: "task" as const, task: match };
  });

  const base = createTestRuntime();
  const runtime = {
    ...base,
    projects: {
      ...base.projects,
      get: vi.fn(async (projectId: string) => ({
        project: { id: projectId, name: "Lens" },
        runtime_links: deliveryMocks.links,
      })),
      getManager: vi.fn(async (projectId: string) => ({
        project_id: projectId,
        status: "unset" as const,
        link: null,
      })),
      lookupRef: lookupRefMock,
    },
    comments: {
      ...base.comments,
      listThreads: vi.fn(async () => ({ threads: [], threads_before: null, last_sent: null })),
      listTaskSummaries: vi.fn(async () => []),
    },
    actionItems: {
      ...base.actionItems,
      list: vi.fn(async () => ({ items: Object.values(storedTickets) })),
      listColumns: vi.fn(async (scope: string) => builtInColumns(scope)),
      listUpdates: vi.fn(async () => ({ updates: [] })),
      update: options.omitUpdate ? undefined : updateMock,
      closeBoardItem: options.omitUpdate ? undefined : closeMock,
    },
  };
  installLensRuntime(runtime as never);
}

beforeEach(() => {
  storedTickets = { "t-42": makeTicket() as PersistedActionItem };
  deliveryMocks.send.mockReset();
  deliveryMocks.send.mockResolvedValue({ status: "accepted", messageId: "msg-1" });
  deliveryMocks.links = [makeLink("bot", "Bot", "a_bot"), makeLink("triage", "triage", "a_triage")];
  deliveryMocks.fleetRows = [
    { linkId: "link-bot", label: "Bot", state: "online" },
    { linkId: "link-triage", label: "triage", state: "online" },
  ];
  __actionColumnsTest.reset();
  __actionColumnsTest.publish(builtInColumns("p1"));
  __actionColumnsTest.publish(builtInColumns(""));
  resetReferenceDataForTests();
  window.localStorage.clear();
  installRuntime();
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

describe("ticket close helpers & owner resolution", () => {
  it("sanitizes closing notes to single line and produces C35-valid idempotency keys", () => {
    expect(sanitizeTicketCloseNote("   \n\t  ")).toBeUndefined();
    expect(sanitizeTicketCloseNote("Shipped\nin\tr5\x07  ")).toBe("Shipped in r5");
    const key = ticketLifecycleIdempotencyKey("task with spaces / #1 " + "x".repeat(120), 1700000100000, "abandoned");
    expect(key).toMatch(C35_KEY_RE);
  });

  // (Operator): exact target id only; a name (even a unique linked label) is no owner.
  it("matches the exact targetId only, never a label, never guesses between links or falls back to PM", () => {
    const worker = makeTarget("bot", "Bot", "a_bot");
    const coordinator = makeTarget("triage", "triage", "a_triage");
    const workerTwin = makeTarget("bot2", "Bot", "a_bot");
    const baseDelivery: CommentDelivery = {
      loading: false,
      targets: [worker, coordinator],
      projectManagerLinkId: coordinator.linkId,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    };

    expect(resolveTicketOwnerTarget("a_bot", baseDelivery)).toMatchObject({ status: "ready", target: worker });
    expect(resolveTicketOwnerTarget("Bot", baseDelivery)).toMatchObject({ status: "unavailable", owner: "Bot" });
    expect(resolveTicketOwnerTarget("operator", baseDelivery)).toMatchObject({ status: "person" });
    expect(resolveTicketOwnerTarget("", baseDelivery)).toMatchObject({ status: "none" });
    // Unlinked owner must NEVER fall back to PM (manager)
    expect(resolveTicketOwnerTarget("verifier", baseDelivery)).toMatchObject({ status: "unavailable", owner: "verifier" });
    // Two links to the same id must NEVER guess
    expect(
      resolveTicketOwnerTarget("a_bot", { ...baseDelivery, targets: [worker, workerTwin, coordinator] }),
    ).toMatchObject({ status: "ambiguous", owner: "a_bot" });
  });
});

// (Operator): owners are exact ids only, never matched by name: a ticket whose stored
// owner is only a name is not notified on close, even when one linked agent has that name.
describe("ticket close: a stored name is no owner", () => {
  it("a unique linked label does not resolve the owner; the exact id does", () => {
    const worker = makeTarget("bot", "Bot", "a_bot");
    const delivery: CommentDelivery = {
      loading: false, targets: [worker], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn(),
    };
    expect(resolveTicketOwnerTarget("Bot", delivery)).toMatchObject({ status: "unavailable", owner: "Bot" });
    expect(resolveTicketOwnerTarget("bot", delivery)).toMatchObject({ status: "unavailable" });
    expect(resolveTicketOwnerTarget("a_bot", delivery)).toMatchObject({ status: "ready", target: worker });
  });
});

describe("Seat 1: Ticket Card (ActionDetail)", () => {
  function renderCard(item: ActionItem, onLifecycleUpdate?: (id: string, patch: Partial<PersistedActionItem>, opts: Record<string, unknown>) => Promise<PersistedActionItem>) {
    return render(
      <ActionDetail
        selected={item}
        stored={item}
        draft={item}
        editing={false}
        pendingSave={false}
        changingStatus={false}
        dirty={false}
        projects={[]}
        projectNameById={new Map([["p1", "Lens"]])}
        onEdit={vi.fn()}
        onCancel={vi.fn()}
        onChange={vi.fn()}
        onClose={vi.fn()}
        onDelete={vi.fn()}
        onSave={vi.fn()}
        onStatusChange={vi.fn()}
        onLifecycleUpdate={onLifecycleUpdate}
      />,
    );
  }

  it("closes an open ticket as Done with an optional note and notifies the owner agent", async () => {
    const item = makeTicket();
    renderCard(item);

    fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(screen.getByText("Notifies Bot")).toBeTruthy());

    const noteInput = screen.getByLabelText("Closing note (optional)");
    fireEvent.change(noteInput, { target: { value: "Merged and verified in r5" } });
    fireEvent.click(screen.getByRole("button", { name: "Close as Done" }));

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(closeMock).toHaveBeenCalledWith({
      itemId: "t-42", expectedProjectId: "p1", expectedUpdatedAt: item.updatedAt, reason: "Merged and verified in r5",
    });
    expect(updateMock).not.toHaveBeenCalled();

    await waitFor(() => expect(deliveryMocks.send).toHaveBeenCalledTimes(1));
    const sent = deliveryMocks.send.mock.calls[0][0];
    expect(sent.link.target_id).toBe("a_bot");
    expect(sent.idempotencyKey).toMatch(C35_KEY_RE);
    expect(sent.message).toBe("T-42: Merged and verified in r5");
  });

  it("sends the agent nothing in the person's name when no note was typed", async () => {
    renderCard(makeTicket());
    fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(screen.getByText("Notifies Bot")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Close as Done" }));
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    expect(deliveryMocks.send).not.toHaveBeenCalled();
  });

  it("abandons an open ticket (status cancelled) with a note and notifies the owner agent", async () => {
    const item = makeTicket();
    renderCard(item);

    fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(screen.getByText("Notifies Bot")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Abandon" }));
    fireEvent.change(screen.getByLabelText("Closing note (optional)"), {
      target: { value: "Superseded by T-99" },
    });
    const form = screen.getByRole("form", { name: /Close T-42/i });
    fireEvent.click(within(form).getByRole("button", { name: "Abandon ticket" }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(
      "t-42",
      expect.objectContaining({ status: "cancelled", completedAt: null }),
      {
        expectedProjectId: "p1",
        expectedUpdatedAt: item.updatedAt,
        updateNote: "Superseded by T-99",
      },
    );

    await waitFor(() => expect(deliveryMocks.send).toHaveBeenCalledTimes(1));
    expect(deliveryMocks.send.mock.calls[0][0].message).toBe("T-42: Superseded by T-99");
  });

  it("shows Reopen on closed tickets, restores fallback open column, and writes nothing in the person's name", async () => {
    const closed = makeTicket({ status: "cancelled" });
    storedTickets["t-42"] = closed as PersistedActionItem;
    renderCard(closed);

    expect(screen.queryByRole("button", { name: "Close ticket" })).toBeNull();
    const reopen = screen.getByRole("button", { name: "Reopen ticket" });
    // Wait for project link load before clicking Reopen
    await waitFor(() => expect(reopen).toBeTruthy());
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(reopen);

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(
      "t-42",
      expect.objectContaining({ status: "todo", completedAt: null }),
      {
        expectedProjectId: "p1",
        expectedUpdatedAt: closed.updatedAt,
      },
    );
    await act(async () => { await Promise.resolve(); });
    expect(deliveryMocks.send).not.toHaveBeenCalled();
  });

  it("refuses notification when update fails, and offers idempotent Retry notify when DM is refused", async () => {
    const item = makeTicket();
    const failUpdate = vi.fn().mockRejectedValue(new Error("This ticket changed."));
    const { unmount } = renderCard(item, failUpdate);

    fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(screen.getByText("Notifies Bot")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Close as Done" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("This ticket changed."));
    expect(deliveryMocks.send).not.toHaveBeenCalled();
    unmount();

    // Now status succeeds, but owner notification is refused -> Retry notify reuses the exact same key
    deliveryMocks.send
      .mockResolvedValueOnce({ status: "refused", reason: "Bus busy" })
      .mockResolvedValueOnce({ status: "accepted", messageId: "msg-2" });
    renderCard(item);
    fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(screen.getByText("Notifies Bot")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Closing note (optional)"), { target: { value: "Thanks" } });
    fireEvent.click(screen.getByRole("button", { name: "Close as Done" }));

    const retry = await screen.findByRole("button", { name: /Retry notify/i });
    expect(screen.getByRole("alert").textContent).toContain("Bus busy");
    fireEvent.click(retry);

    await waitFor(() => expect(deliveryMocks.send).toHaveBeenCalledTimes(2));
    expect(deliveryMocks.send.mock.calls[1][0].idempotencyKey).toBe(
      deliveryMocks.send.mock.calls[0][0].idempotencyKey,
    );
  });
});

describe("Seat 2: Board Row Menu (ActionBoardList & TickTickActionList)", () => {
  it("review control: row close dialog keeps keyboard focus and returns it to the menu trigger on Escape", async () => {
    const item = makeTicket();
    render(
      <>
        <button type="button">Outside action</button>
        <ActionBoardList items={[item]} scope="p1" openId={null} onOpen={vi.fn()} onMove={vi.fn()} />
      </>,
    );
    const menu = screen.getByRole("button", { name: "More actions for Fix login timeout" });
    menu.focus();
    fireEvent.keyDown(menu, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Close/i }));
    const dialog = await screen.findByRole("dialog", { name: /Close T-42/i });
    const note = within(dialog).getByLabelText("Closing note (optional)");
    act(() => note.focus());
    act(() => screen.getByRole("button", { name: "Outside action" }).focus());
    const contained = dialog.contains(document.activeElement);
    act(() => note.focus());
    fireEvent.keyDown(note, { key: "Escape" });
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect({ contained, returned: document.activeElement === menu }).toEqual({ contained: true, returned: true });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("opens Close dialog from ActionBoardList row menu without opening the row, saves Abandon + note + notifies owner", async () => {
    const item = makeTicket();
    const onOpen = vi.fn();
    render(
      <ActionBoardList
        items={[item]}
        scope="p1"
        openId={null}
        onOpen={onOpen}
        onMove={vi.fn()}
      />,
    );

    const menuBtn = screen.getByRole("button", { name: "More actions for Fix login timeout" });
    fireEvent.pointerDown(menuBtn, { button: 0, ctrlKey: false });
    fireEvent.click(menuBtn);
    expect(onOpen).not.toHaveBeenCalled();

    const closeItem = await screen.findByRole("menuitem", { name: /Close/i });
    fireEvent.click(closeItem);

    const dialog = await screen.findByRole("dialog", { name: /Close T-42/i });
    await waitFor(() => expect(within(dialog).getByText("Notifies Bot")).toBeTruthy());
    fireEvent.click(within(dialog).getByRole("button", { name: "Abandon" }));
    fireEvent.change(within(dialog).getByLabelText("Closing note (optional)"), {
      target: { value: "No longer needed" },
    });
    const form = within(dialog).getByRole("form", { name: /Close T-42/i });
    fireEvent.click(within(form).getByRole("button", { name: "Abandon ticket" }));

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(
      "t-42",
      expect.objectContaining({ status: "cancelled", completedAt: null }),
      expect.objectContaining({
        expectedProjectId: "p1",
        expectedUpdatedAt: item.updatedAt,
        updateNote: "No longer needed",
      }),
    );
    await waitFor(() => expect(deliveryMocks.send).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Close T-42/i })).toBeNull());
  });

  it("offers Reopen in ActionBoardList row menu for closed tickets and exposes row menu in TickTickActionList", async () => {
    const doneItem = makeTicket({ status: "done", completedAt: 1_700_000_050_000 });
    storedTickets["t-42"] = doneItem as PersistedActionItem;
    const { unmount } = render(
      <ActionBoardList
        items={[doneItem]}
        scope="p1"
        openId={null}
        onOpen={vi.fn()}
        onMove={vi.fn()}
      />,
    );

    // Unfold Done group so the row is mounted
    fireEvent.click(screen.getByRole("button", { name: "Unfold Done" }));
    const menuBtn = screen.getByRole("button", { name: "More actions for Fix login timeout" });
    fireEvent.pointerDown(menuBtn, { button: 0, ctrlKey: false });
    fireEvent.click(menuBtn);

    const reopenItem = await screen.findByRole("menuitem", { name: "Reopen" });
    fireEvent.click(reopenItem);

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenCalledWith(
      "t-42",
      expect.objectContaining({ status: "todo", completedAt: null }),
      expect.objectContaining({ expectedProjectId: "p1", expectedUpdatedAt: doneItem.updatedAt }),
    );
    await act(async () => { await Promise.resolve(); });
    expect(deliveryMocks.send).not.toHaveBeenCalled();
    unmount();

    // Global board TickTickActionList row also exposes the menu
    const openItem = makeTicket();
    render(
      <TickTickActionList
        items={[openItem]}
        projects={[]}
        selectedId={null}
        onMove={vi.fn()}
        onSelect={vi.fn()}
      />,
    );
    const triageMenu = screen.getByRole("button", { name: "More actions for Fix login timeout" });
    fireEvent.pointerDown(triageMenu, { button: 0, ctrlKey: false });
    fireEvent.click(triageMenu);
    expect(await screen.findByRole("menuitem", { name: /Close/i })).toBeTruthy();
  });
});

describe("Seat 3: Ticket Peek (ReferenceText -> TicketPeek)", () => {
  it("review control: Escape in the peek close panel cancels the form first and returns to Close", async () => {
    render(<ReferenceText text="See T-42" />);
    const chip = document.querySelector<HTMLElement>(".lens-refchip--ticket")!;
    act(() => chip.focus());
    const peek = await screen.findByRole("dialog", {}, { timeout: 2500 });
    const close = await within(peek).findByRole("button", { name: "Close ticket" });
    fireEvent.click(close);
    const note = within(peek).getByLabelText("Closing note (optional)");
    fireEvent.change(note, { target: { value: "Unsaved note" } });
    fireEvent.keyDown(note, { key: "Escape" });
    await waitFor(() => expect(within(peek).queryByLabelText("Closing note (optional)")).toBeNull());
    expect(peek.isConnected).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(updateMock).not.toHaveBeenCalled();

    // A second Escape dismisses the peek itself and returns focus to the chip.
    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(peek.isConnected).toBe(false));
  });

  it("Escape in a clicked Ticket Peek popout cancels the close form first without closing the popout", async () => {
    const PopoutTrigger = forwardRef<HTMLButtonElement>(function PopoutTrigger(_props, ref) {
      const popout = usePeekPopout();
      return (
        <button ref={ref} type="button" onClick={(event) => popout?.toggle(event.currentTarget)}>
          T-42 popout
        </button>
      );
    });
    render(
      <ReferencePeek target={{ kind: "ticket", alias: "T-42" }} actions={{}} label="T-42 preview" popoutOnClick>
        <PopoutTrigger />
      </ReferencePeek>,
    );
    const trigger = screen.getByRole("button", { name: "T-42 popout" });
    fireEvent.click(trigger);
    const peek = await screen.findByRole("dialog", {}, { timeout: 2500 });
    const close = await within(peek).findByRole("button", { name: "Close ticket" });
    fireEvent.click(close);
    const note = within(peek).getByLabelText("Closing note (optional)");
    fireEvent.change(note, { target: { value: "Draft in popout" } });
    fireEvent.keyDown(note, { key: "Escape" });
    await waitFor(() => expect(within(peek).queryByLabelText("Closing note (optional)")).toBeNull());
    expect(peek.isConnected).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(updateMock).not.toHaveBeenCalled();

    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(peek.isConnected).toBe(false));
    expect(document.activeElement).toBe(trigger);
  });

  it("closes as Done with optional note from Ticket Peek, updates peek to Reopen, and reopens back to Todo", async () => {
    render(<ReferenceText text="See T-42" />);
    const chip = document.querySelector<HTMLElement>(".lens-refchip--ticket")!;
    act(() => chip.focus());

    const peek = await screen.findByRole("dialog", {}, { timeout: 2500 });
    await waitFor(() => expect(peek.textContent).toContain("Fix login timeout"));

    fireEvent.click(within(peek).getByRole("button", { name: "Close ticket" }));
    await waitFor(() => expect(within(peek).getByText("Notifies Bot")).toBeTruthy());

    fireEvent.change(within(peek).getByLabelText("Closing note (optional)"), {
      target: { value: "Fixed via peek" },
    });
    fireEvent.click(within(peek).getByRole("button", { name: "Close as Done" }));

    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(closeMock).toHaveBeenCalledWith(expect.objectContaining({itemId: "t-42", reason: "Fixed via peek"}));
    expect(updateMock).not.toHaveBeenCalled();
    await waitFor(() => expect(deliveryMocks.send).toHaveBeenCalledTimes(1));

    // Peek refreshes immediately to Done + Reopen button
    const reopenBtn = await within(peek).findByRole("button", { name: "Reopen ticket" });
    fireEvent.click(reopenBtn);

    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    expect(updateMock).toHaveBeenLastCalledWith(
      "t-42",
      expect.objectContaining({ status: "todo", completedAt: null }),
      expect.objectContaining({ expectedProjectId: "p1" }),
    );
    await act(async () => { await Promise.resolve(); });
    expect(deliveryMocks.send).toHaveBeenCalledTimes(1);
    expect(await within(peek).findByRole("button", { name: "Close ticket" })).toBeTruthy();
  });

  it("hides Close/Reopen in Ticket Peek when operator write capability is absent", async () => {
    installRuntime({ omitUpdate: true });
    resetReferenceDataForTests();

    render(<ReferenceText text="See T-42" />);
    const chip = document.querySelector<HTMLElement>(".lens-refchip--ticket")!;
    act(() => chip.focus());

    const peek = await screen.findByRole("dialog", {}, { timeout: 2500 });
    await waitFor(() => expect(peek.textContent).toContain("Fix login timeout"));
    expect(within(peek).queryByRole("button", { name: "Close ticket" })).toBeNull();
    expect(within(peek).queryByRole("button", { name: "Reopen ticket" })).toBeNull();
  });

  it("refuses Close and Reopen BEFORE any writer call when the runtime visit switches during awaited column read", async () => {
    for (const mode of ["close", "reopen"] as const) {
      cleanup();
      __actionColumnsTest.reset();
      deliveryMocks.send.mockReset();

      let resolveColumns!: (res: ReturnType<typeof builtInColumns>) => void;
      const heldColumns = new Promise<ReturnType<typeof builtInColumns>>((resolve) => {
        resolveColumns = resolve;
      });
      const updateVisitA = vi.fn(async () => makeTicket({ status: mode === "close" ? "done" : "todo" }));
      const baseA = createTestRuntime();
      installLensRuntime({
        ...baseA,
        projects: {
          ...baseA.projects,
          get: vi.fn(async (projectId: string) => ({
            project: { id: projectId, name: "Lens A" },
            runtime_links: deliveryMocks.links,
          })),
          getManager: vi.fn(async (projectId: string) => ({
            project_id: projectId,
            status: "unset" as const,
            link: null,
          })),
        },
        comments: {
          ...baseA.comments,
          listThreads: vi.fn(async () => ({ threads: [], threads_before: null, last_sent: null })),
          listTaskSummaries: vi.fn(async () => ({ summaries: [] })),
        },
        actionItems: {
          ...baseA.actionItems,
          list: vi.fn(async () => ({ items: [] })),
          listColumns: vi.fn(() => heldColumns),
          listUpdates: vi.fn(async () => ({ updates: [] })),
          update: updateVisitA,
        },
      } as never);

      const item = makeTicket(
        mode === "reopen" ? { status: "done", completedAt: 1_700_000_050_000 } : {},
      );
      const view = render(
        <ActionDetail
          selected={item}
          stored={item}
          draft={item}
          editing={false}
          pendingSave={false}
          changingStatus={false}
          dirty={false}
          projects={[]}
          projectNameById={new Map([["p1", "Lens"]])}
          onEdit={vi.fn()}
          onCancel={vi.fn()}
          onChange={vi.fn()}
          onClose={vi.fn()}
          onDelete={vi.fn()}
          onSave={vi.fn()}
          onStatusChange={vi.fn()}
        />,
      );

      if (mode === "close") {
        fireEvent.click(screen.getByRole("button", { name: "Close ticket" }));
        fireEvent.click(await screen.findByRole("button", { name: "Close as Done" }));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Reopen ticket" }));
      }

      // Switch to runtime visit B while visit A's listColumns read is still held!
      const updateVisitB = vi.fn(async () => makeTicket({ status: mode === "close" ? "done" : "todo" }));
      const baseB = createTestRuntime();
      installLensRuntime({
        ...baseB,
        actionItems: {
          ...baseB.actionItems,
          list: vi.fn(async () => ({ items: [] })),
          listColumns: vi.fn(async (scope: string) => builtInColumns(scope)),
          listUpdates: vi.fn(async () => ({ updates: [] })),
          update: updateVisitB,
        },
      } as never);

      await act(async () => {
        resolveColumns(builtInColumns("p1"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateVisitA).not.toHaveBeenCalled();
      expect(updateVisitB).not.toHaveBeenCalled();
      expect(deliveryMocks.send).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});
