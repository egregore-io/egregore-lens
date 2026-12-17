// @vitest-environment jsdom
// T-1733: the Jira row in Ticket details and the chip on board cards.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, within } from "@testing-library/react";
import type { LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { EMPTY_DRAFT, normalizeActionItem, type ActionItem } from "../actionBoardModel";
import type { ListSignals } from "../actionBoardListModel";
import { TicketPage } from "../TicketPage";
import { BoardTicketCard } from "../ActionBoardTicketCard";

afterEach(cleanup);

const URL_45 = "https://fake-demo.example.invalid/browse/DEMO-45";
const base: ActionItem = {
  ...EMPTY_DRAFT, id: "board-1802", ref: "T-1802", title: "Checkout button stays disabled",
  status: "in_progress", priority: "high", egregoreProjectId: "", createdAt: 1_000, updatedAt: 2_000,
};
const withJira = (jira: unknown) => normalizeActionItem({ ...base, metadata: { jira } })!;

const runtime = {
  actionItems: {
    listUpdates: async () => ({ updates: [] }),
    listBoardEvents: async () => ({ events: [] }),
    listBoardActivity: async () => ({ events: [], nextCursor: null }),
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
