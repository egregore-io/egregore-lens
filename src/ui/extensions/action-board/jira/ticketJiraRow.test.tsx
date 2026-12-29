// @vitest-environment jsdom
// the Jira row in Ticket details and the chip on board cards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import type { LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import * as host from "@/ui/extensions/host";
import { EMPTY_DRAFT, normalizeActionItem, type ActionItem } from "../actionBoardModel";
import type { ListSignals } from "../actionBoardListModel";
import { ActionDetail } from "../ActionBoardDetail";
import { TicketPage } from "../TicketPage";
import { BoardTicketCard } from "../ActionBoardTicketCard";
import { TicketOwnerMenu } from "../TicketStanding";
import { fakeJiraDoor } from "./jiraFakeDoor.testkit";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const URL_45 = "https://fake-demo.example.invalid/browse/DEMO-45";
const base: ActionItem = {
  ...EMPTY_DRAFT, id: "board-1802", ref: "T-1802", title: "Checkout button stays disabled",
  status: "in_progress", priority: "high", egregoreProjectId: "", createdAt: 1_000, updatedAt: 2_000,
};
const withJira = (jira: unknown) => normalizeActionItem({ ...base, metadata: { jira } })!;

const resolveConflictMock = vi.fn(async () => ({ ok: true, resolved: true, pushed: false }));
const runtime = {
  actionItems: {
    listUpdates: async () => ({ updates: [] }),
    listBoardEvents: async () => ({ events: [] }),
    listBoardActivity: async () => ({ events: [], nextCursor: null }),
    jiraResolveConflict: resolveConflictMock,
  },
  comments: { listThreads: async () => ({ threads: [] }) },
} as unknown as LensRuntimeContract;

function aside(item: ActionItem) {
  const { container } = render(<LensRuntimeProvider runtime={runtime}>
    <TicketPage item={item} editing={false} story="Story" subtasks={null} comments={null} related={null} />
  </LensRuntimeProvider>);
  return container.querySelector(".ticket-aside") as HTMLElement;
}
const jiraRow = (el: HTMLElement) => [...el.querySelectorAll("dl > div")].find(row => row.querySelector("dt")?.textContent === "Jira") as HTMLElement | undefined;

describe("Ticket details: Jira row", () => {
  it("linked and synced: a DEMO-45 chip after Project", () => {
    const el = aside(withJira({ issueKey: "DEMO-45", url: URL_45, syncState: "synced" }));
    const row = jiraRow(el)!;
    expect(row).toBeDefined();
    expect(row.previousElementSibling?.querySelector("dt")?.textContent).toBe("Project");
    expect((within(row).getByRole("link", { name: "Open DEMO-45 in Jira" }))?.getAttribute("href")).toBe(URL_45);
  });

  it("pending without a key: Syncing… only", () => {
    const row = jiraRow(aside(withJira({ issueKey: "", url: "", syncState: "pending" })))!;
    expect(within(row).queryByRole("link")).toBeNull();
    expect((row)?.textContent).toContain("Syncing…");
  });

  it("error: the reason is accessible text", () => {
    const row = jiraRow(aside(withJira({ issueKey: "DEMO-45", url: URL_45, syncState: "error", error: "HTTP 400" })))!;
    expect(within(row).getByRole("link", { name: "DEMO-45, Not synced: HTTP 400" })).toBeTruthy();
  });

  it("not linked: no row", () => {
    expect(jiraRow(aside(base))).toBeUndefined();
  });

  it("shows external Jira reporter as '<name>, Jira' and deleted Jira link notice", () => {
    const item = normalizeActionItem({
      ...base,
      metadata: {
        externalReporterSource: "jira",
        externalReporterSite: "https://fake-demo.example.invalid",
        externalReporterAccountId: "acct-77",
        externalReporterName: "Alex Rivera",
        externalReporterAvatarUrl: "https://avatar.example.invalid/alex.png",
        jiraDeletedKey: "DEMO-45",
        jiraDeletedAt: 5_000,
      },
    })!;
    const el = aside(item);
    const repRow = [...el.querySelectorAll("dl > div")].find(row => row.querySelector("dt")?.textContent === "Reported by")!;
    expect(repRow.textContent).toContain("Alex Rivera, Jira");
    const jRow = jiraRow(el)!;
    expect(jRow.textContent).toContain("Removed from Jira (DEMO-45)");
  });

  it("renders sync conflict panel showing both versions and resolves on click", () => {
    resolveConflictMock.mockClear();
    const conflicted = withJira({
      issueKey: "DEMO-45",
      url: URL_45,
      syncState: "error",
      error: "Sync conflict with Jira DEMO-45 on title",
      conflict: {
        detectedAt: 4_000,
        issueKey: "DEMO-45",
        fields: {
          title: { local: "Lens edited title", remote: "Jira edited title" },
        },
      },
    });
    const { container } = render(<LensRuntimeProvider runtime={runtime}>
      <TicketPage item={conflicted} editing={false} story="Story" subtasks={null} comments={null} related={null} />
    </LensRuntimeProvider>);
    const panel = container.querySelector(".lens-jira-conflict") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain("Lens edited title");
    expect(panel.textContent).toContain("Jira edited title");
    fireEvent.click(within(panel).getByRole("button", { name: "Use Jira" }));
    expect(resolveConflictMock).toHaveBeenCalledWith({
      itemId: "board-1802",
      choices: { title: "remote" },
    });
  });

  it("renders Owner conflict with faces and resolves on Keep Lens", () => {
    resolveConflictMock.mockClear();
    const conflicted = withJira({
      issueKey: "DEMO-45",
      url: URL_45,
      syncState: "error",
      conflict: {
        detectedAt: 4_000,
        issueKey: "DEMO-45",
        fields: {
          assignee: { local: "Jordan Lee", remote: "Devon Brooks", localOwnerId: "p_1", remoteOwnerId: "p_2" },
        },
      },
    });
    const { container } = render(<LensRuntimeProvider runtime={runtime}>
      <TicketPage item={conflicted} editing={false} story="Story" subtasks={null} comments={null} related={null} />
    </LensRuntimeProvider>);
    const panel = container.querySelector(".lens-jira-conflict") as HTMLElement;
    expect(panel.textContent).toContain("Owner");
    expect(panel.textContent).toContain("Jordan Lee");
    expect(panel.textContent).toContain("Devon Brooks");
    fireEvent.click(within(panel).getByRole("button", { name: "Keep Lens" }));
    expect(resolveConflictMock).toHaveBeenCalledWith({
      itemId: "board-1802",
      choices: { assignee: "local" },
    });
  });

  it("shows unknown Jira assignee with from Jira badge and Link menu, and You/People/Agents in owner menu", async () => {
    const { door } = fakeJiraDoor();
    const extItem = normalizeActionItem({
      ...base,
      egregoreProjectId: "a",
      assignee: { type: "user", id: "" },
      metadata: {
        jira: {
          issueKey: "DEMO-45",
          url: URL_45,
          syncState: "synced",
          externalAssignee: { source: "jira", accountId: "acc-1", displayName: "Jordan Lee" },
        },
      },
    })!;
    const assign = vi.fn();
    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <TicketOwnerMenu
          item={extItem}
          name=""
          owner={{
            candidates: [{ id: "a_s_builder", label: "Builder" }],
            you: { id: "you", label: "You", jiraLinked: false },
            people: [{ id: "p_2", label: "Avery Quinn", jiraLinked: false }],
            jiraConnected: true,
            busy: false,
            assign,
          }}
          jiraDoor={door}
        />
      </LensRuntimeProvider>,
    );
    expect(container.textContent).toContain("Jordan Lee");
    expect(container.textContent).toContain("from Jira");
    const linkBtn = within(container).getByRole("button", { name: "Link Jordan Lee from Jira" });
    expect(linkBtn).toBeTruthy();

    // Open owner menu and verify You / People / Agents headings + "not in Jira" tag.
    const trigger = within(container).getByRole("button", { name: "Change owner: Jordan Lee" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    const search = await within(document.body).findByRole("searchbox", { name: "Search owner" });
    expect(search).toBeTruthy();
    expect(document.body.textContent).toContain("People");
    expect(document.body.textContent).toContain("Agents");
    expect(document.body.textContent).toContain("not in Jira");
    fireEvent.change(search, { target: { value: "Avery" } });
    fireEvent.click(await within(document.body).findByRole("menuitem", { name: /Avery Quinn/ }));
    expect(assign).toHaveBeenCalledWith("p_2");
  });

  it("keeps the current person owner in the menu with a tick and matching face", async () => {
    const ownedItem = normalizeActionItem({
      ...base,
      egregoreProjectId: "a",
      assignee: { type: "user", id: "p_1" },
    })!;
    const assign = vi.fn();
    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <TicketOwnerMenu
          item={ownedItem}
          name="Jordan Lee"
          owner={{
            candidates: [{ id: "a_s_builder", label: "Builder" }],
            you: { id: "you", label: "Samira Patel", jiraLinked: true },
            people: [
              { id: "p_1", label: "Jordan Lee", jiraLinked: true },
              { id: "p_2", label: "Avery Quinn", jiraLinked: false },
            ],
            jiraConnected: true,
            busy: false,
            assign,
          }}
        />
      </LensRuntimeProvider>,
    );
    const trigger = within(container).getByRole("button", { name: "Change owner: Jordan Lee" });
    const triggerFaceHtml = trigger.querySelector(".lens-task-owner-mark")?.innerHTML;
    expect(triggerFaceHtml).toBeTruthy();

    fireEvent.keyDown(trigger, { key: "Enter" });
    const currentItem = await within(document.body).findByRole("menuitem", { name: /Jordan Lee/ });
    expect(currentItem.getAttribute("data-selected")).toBe("");
    expect(currentItem.querySelector(".lens-owner-menu-check")).toBeTruthy();
    expect(currentItem.querySelector(".lens-task-owner-mark")?.innerHTML).toBe(triggerFaceHtml);
  });

  it("shows async Link failure outside the closed dropdown and ticks the current agent in ActionDetail", async () => {
    const { door } = fakeJiraDoor();
    door.jiraLinkPerson.mockRejectedValueOnce(new Error("HTTP 503 upstream timeout"));
    const extItem = normalizeActionItem({
      ...base,
      egregoreProjectId: "a",
      assignee: { type: "user", id: "" },
      metadata: {
        jira: {
          issueKey: "DEMO-45",
          url: URL_45,
          syncState: "synced",
          externalAssignee: { source: "jira", accountId: "acc-9", displayName: "Riley Chen" },
        },
      },
    })!;
    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <TicketOwnerMenu item={extItem} name="" owner={null} jiraDoor={door} />
      </LensRuntimeProvider>,
    );
    const linkBtn = within(container).getByRole("button", { name: "Link Riley Chen from Jira" });
    fireEvent.keyDown(linkBtn, { key: "Enter" });
    fireEvent.click(await within(document.body).findByRole("menuitem", { name: /Add Riley Chen to project/ }));
    const alert = await within(container).findByRole("alert");
    expect(alert.textContent).toContain("Jira can't be reached right now.");
    expect(alert.textContent).not.toContain("503");

    // Real ActionDetail path must retain the currently assigned agent in ownerControl.candidates so the menu ticks it.
    cleanup();
    vi.spyOn(host, "useProjectCommentDelivery").mockReturnValue({
      targets: [
        { label: "Builder", recipient: { targetId: "a_s_builder" } },
        { label: "Reviewer", recipient: { targetId: "a_s_reviewer" } },
      ],
      projectManagerLinkId: null,
      ownerLinkId: null,
      unavailableReason: null,
      send: vi.fn(),
    } as unknown as ReturnType<typeof host.useProjectCommentDelivery>);
    const agentItem = normalizeActionItem({
      ...base,
      egregoreProjectId: "a",
      project: "Atlas",
      assignee: { type: "profile", id: "a_s_builder" },
    })!;
    const detailRuntime = {
      ...runtime,
      actionItems: {
        ...runtime.actionItems,
        listBoardLinks: async () => ({ links: [] }),
        jiraListPeople: door.jiraListPeople,
      },
    } as unknown as LensRuntimeContract;
    const { container: detailEl } = render(
      <LensRuntimeProvider runtime={detailRuntime}>
        <ActionDetail
          selected={agentItem}
          stored={agentItem}
          draft={agentItem}
          editing={false}
          pendingSave={false}
          changingStatus={false}
          dirty={false}
          projectNameById={new Map([["a", "Atlas"]])}
          projects={[]}
          onAssign={vi.fn()}
          onChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
          onClose={vi.fn()}
          onStatusChange={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          deleteState={{ phase: "idle", error: null }}
        />
      </LensRuntimeProvider>,
    );
    const ownerTrigger = within(detailEl).getByRole("button", { name: "Change owner: Builder" });
    fireEvent.keyDown(ownerTrigger, { key: "Enter" });
    const builderMenuItem = await within(document.body).findByRole("menuitem", { name: /Builder/ });
    expect(builderMenuItem.getAttribute("data-selected")).toBe("");
    expect(builderMenuItem.querySelector(".lens-owner-menu-check")).toBeTruthy();
  });
});

describe("Board card: Jira chip", () => {
  const signals = { needsYou: () => null, stale: () => false } as unknown as ListSignals;
  const card = (item: ActionItem) => render(<LensRuntimeProvider runtime={runtime}>
    <BoardTicketCard item={item} subtasks={[]} signals={signals} discussion={null} now={3_000} selected={false}
      dragProps={{}} onOpen={() => {}} />
  </LensRuntimeProvider>).container;

  it("sits right after the T- ref", () => {
    const top = card(withJira({ issueKey: "DEMO-45", url: URL_45, syncState: "synced" })).querySelector(".lens-abc-top")!;
    const chip = top.querySelector("a.lens-jira-chip")!;
    expect(chip.textContent).toBe("DEMO-45");
    expect(chip.previousElementSibling?.textContent).toBe("T-1802");
  });

  it("no link, no chip", () => {
    expect(card(base).querySelector(".lens-jira-chip, .lens-jira-note")).toBeNull();
  });
});
