// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraChip } from "./JiraChip";
import { keepJiraTicketSync, readJiraTicketSync } from "./jiraTicketSync";
import { normalizeActionItem } from "../actionBoardModel";

const runtime = vi.hoisted(() => ({ open: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => ({ workspace: { openDefaultApplication: runtime.open } }),
}));

const URL_45 = "https://fake-demo.example.invalid/browse/DEMO-45";
const meta = (jira: unknown) => ({ metadata: { jira } });

afterEach(() => {
  cleanup();
  runtime.open.mockClear();
});

describe("readJiraTicketSync", () => {
  it("reads linked, syncing and absent", () => {
    expect(readJiraTicketSync(meta({ issueKey: "DEMO-45", url: URL_45, syncState: "synced" })))
      .toEqual({ state: "linked", link: { issueKey: "DEMO-45", url: URL_45, syncState: "synced" } });
    expect(readJiraTicketSync(meta({ issueKey: "", url: "", syncState: "pending" }))).toEqual({ state: "syncing" });
    expect(readJiraTicketSync(meta({ issueKey: "", url: "", syncState: "error", error: "HTTP 500" }))).toEqual({ state: "failed", error: "HTTP 500" });
    expect(readJiraTicketSync(meta({ issueKey: "", url: "", syncState: "synced" }))).toBeNull();
    expect(readJiraTicketSync({ metadata: {} })).toBeNull();
    expect(readJiraTicketSync(null)).toBeNull();
    expect(keepJiraTicketSync({ state: "linked", link: { issueKey: "DEMO-1", url: "javascript:alert(1)", syncState: "synced" } })).toBeNull();
  });

  it("the action item normalizer keeps the nested link out of flat metadata, and survives a second pass", () => {
    const item = normalizeActionItem({ id: "a1", title: "T", metadata: { jira: { issueKey: "DEMO-45", url: URL_45, syncState: "pending" }, k: "v" } });
    expect(item?.metadata).toEqual({ k: "v" });
    expect(item?.jira).toEqual({ state: "linked", link: { issueKey: "DEMO-45", url: URL_45, syncState: "pending" } });
    expect(normalizeActionItem(item)?.jira).toEqual(item?.jira);
    expect(normalizeActionItem({ id: "a2", title: "T", metadata: {} })?.jira).toBeUndefined();
  });
});

describe("JiraChip", () => {
  it("no link: renders nothing", () => {
    const { container } = render(<JiraChip sync={null} />);
    expect((container).innerHTML).toBe("");
    const again = render(<JiraChip sync={readJiraTicketSync({ metadata: {} })} />);
    expect((again.container).innerHTML).toBe("");
  });

  it("synced: the key opens the issue through the external opener", () => {
    render(<JiraChip sync={{ state: "linked", link: { issueKey: "DEMO-45", url: URL_45, syncState: "synced" } }} />);
    const chip = screen.getByRole("link", { name: "Open DEMO-45 in Jira" });
    expect((chip)?.textContent).toContain("DEMO-45");
    expect((chip)?.getAttribute("data-state")).toBe("synced");
    expect((chip)?.getAttribute("href")).toBe(URL_45);
    expect(screen.queryByText("Syncing…")).toBeNull();
    const click = fireEvent.click(chip);
    expect(click).toBe(false); // default navigation prevented
    expect(runtime.open).toHaveBeenCalledWith(URL_45);
  });

  it("pending with a key: dashed chip plus Syncing…", () => {
    render(<JiraChip sync={{ state: "linked", link: { issueKey: "DEMO-45", url: URL_45, syncState: "pending" } }} />);
    expect((screen.getByRole("link", { name: "Open DEMO-45 in Jira" }))?.getAttribute("data-state")).toBe("pending");
    expect((screen.getByRole("status"))?.textContent).toContain("Syncing…");
  });

  it("pending with no key yet: Syncing… only, no chip", () => {
    render(<JiraChip sync={{ state: "syncing" }} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect((screen.getByRole("status"))?.textContent).toContain("Syncing…");
  });

  it("error: amber dot, reason on hover and as accessible text", () => {
    const reason = "Jira has no move from To Do to In Review for DEMO-45.";
    const { container } = render(<JiraChip sync={{ state: "linked", link: { issueKey: "DEMO-45", url: URL_45, syncState: "error", error: reason } }} />);
    const chip = screen.getByRole("link", { name: `DEMO-45, Not synced: ${reason}` });
    expect((chip)?.getAttribute("title")).toBe(`Not synced: ${reason}`);
    expect((chip)?.getAttribute("data-state")).toBe("error");
    expect(container.querySelector(".lens-jira-dot[data-tone=warn]")).not.toBeNull();
  });

  it("create failed (no key): amber dot, Not synced, reason as hover and accessible text", () => {
    const { container } = render(<JiraChip sync={{ state: "failed", error: "Jira API error (HTTP 500)" }} />);
    const note = screen.getByRole("img", { name: "Not synced to Jira: Jira API error (HTTP 500)" });
    expect(note.getAttribute("title")).toBe("Not synced to Jira: Jira API error (HTTP 500)");
    expect(note.textContent).toBe("Not synced");
    expect(screen.queryByRole("link")).toBeNull();
    expect(container.querySelector(".lens-jira-dot[data-tone=warn]")).not.toBeNull();
  });

  it("compact (board cards) drops the external-link glyph but keeps the key", () => {
    const { container } = render(<JiraChip compact sync={{ state: "linked", link: { issueKey: "DEMO-7", url: URL_45, syncState: "synced" } }} />);
    expect((screen.getByRole("link"))?.textContent).toContain("DEMO-7");
    expect(container.querySelector("svg")).toBeNull();
  });
});
