// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { MockupApproveControl, type MockupApproveProps } from "./MockupApproveControl";

afterEach(() => {
  cleanup();
});

function ticket(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: "uuid-1040",
    ref: "T-1040",
    title: "Mockups approval",
    egregoreProjectId: "proj-1",
    updatedAt: 100,
    metadata: {},
    ...overrides,
  } as unknown as PersistedActionItem;
}

function props(overrides: Partial<MockupApproveProps> = {}): MockupApproveProps {
  return {
    name: "notify-settings",
    versionLabel: "v2",
    sourceHash: "h2",
    openNotes: 0,
    reviewState: "in-review",
    approval: null,
    linkedTicket: ticket(),
    availableTickets: [ticket()],
    canRecord: true,
    onApprove: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("MockupApproveControl", () => {
  it("opens popover with version, linked ticket, and confirms approval", async () => {
    const onApprove = vi.fn(async () => undefined);
    const linked = ticket();
    render(<MockupApproveControl {...props({ linkedTicket: linked, onApprove })} />);

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByText("Approve v2 of notify-settings?")).toBeTruthy();
    expect(screen.getByText("T-1040 · Mockups approval")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve v2" }));
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith(linked));
  });

  it("warns about open notes and still allows approval", async () => {
    const onApprove = vi.fn(async () => undefined);
    const linked = ticket();
    render(<MockupApproveControl {...props({ openNotes: 3, linkedTicket: linked, onApprove })} />);

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("3 open notes on this mock-up. You can still approve — open notes stay saved.");

    const confirm = screen.getByRole("button", { name: "Approve v2" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith(linked));
  });

  it("requires picking a ticket when unlinked, and blocks approval when no tickets exist", async () => {
    const t2 = ticket({ id: "uuid-1041", ref: "T-1041", title: "Pick me" });
    const onApprove = vi.fn(async () => undefined);
    const { rerender } = render(
      <MockupApproveControl {...props({ linkedTicket: null, availableTickets: [t2], onApprove })} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const confirm = screen.getByRole("button", { name: "Approve v2" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Ticket"), { target: { value: "uuid-1041" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith(t2));

    rerender(<MockupApproveControl {...props({ linkedTicket: null, availableTickets: [] })} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByText("Link a ticket to record approval.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Approve v2" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders Approved state and recorded summary in popover", () => {
    render(
      <MockupApproveControl
        {...props({
          reviewState: "approved",
          approval: {
            path: "/work/mockups/notify-settings.html",
            version: "v2",
            hash: "h2",
            approvedAt: "2026-12-06T09:00:00.000Z",
          },
        })}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Approved" });
    expect(trigger.getAttribute("data-state")).toBe("approved");
    fireEvent.click(trigger);
    expect(screen.getByText("Approved v2 of notify-settings")).toBeTruthy();
    expect(screen.getByText("T-1040 · Mockups approval")).toBeTruthy();
    expect(screen.getByText("Recorded 2026-12-06")).toBeTruthy();
  });

  it("shows an alert if recording approval fails", async () => {
    const onApprove = vi.fn(async () => {
      throw new Error("Ticket was updated elsewhere.");
    });
    render(<MockupApproveControl {...props({ onApprove })} />);

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve v2" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Ticket was updated elsewhere.");
  });

  it("clears a prior approval error when the user chooses a different ticket", async () => {
    const first = ticket({ id: "item-1", ref: "ITEM-A", title: "First" });
    const second = ticket({ id: "item-2", ref: "ITEM-B", title: "Second" });
    const onApprove = vi.fn(async () => {
      throw new Error("Ticket was updated elsewhere.");
    });
    render(
      <MockupApproveControl
        {...props({ linkedTicket: null, availableTickets: [first, second], onApprove })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const select = screen.getByLabelText("Ticket");
    fireEvent.change(select, { target: { value: "item-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve v2" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Ticket was updated elsewhere.");

    fireEvent.change(select, { target: { value: "item-2" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
