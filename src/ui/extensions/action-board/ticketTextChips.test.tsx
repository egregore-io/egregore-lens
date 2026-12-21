// @vitest-environment jsdom
// ticket text (activity notes, the latest update, status changes)
// renders through the shared reference renderer: Markdown links, bare paths
// and lens:// links are chips; a status change is two status chips.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import type { ActionItemUpdate } from "@/runtime/types/projects";
import { fireEvent } from "@testing-library/react";
import { ReferenceText } from "@/ui/extensions/host";
import { updateLine } from "./actionBoardListModel";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { TicketActivity } from "./TicketActivity";
import { TicketPage } from "./TicketPage";
import { statusChangeOf } from "./ticketEvents";

afterEach(cleanup);

const item: ActionItem = {
  ...EMPTY_DRAFT,
  id: "board-1632",
  ref: "T-1632",
  title: "Wire Lens analytics UI surfaces",
  status: "in_progress",
  priority: "medium",
  egregoreProjectId: "",
  createdAt: 1_000,
  updatedAt: 2_000,
};

const update = (over: Partial<ActionItemUpdate>): ActionItemUpdate => ({
  itemId: item.id, id: "u", kind: "note", body: "", findings: [], author: "observer",
  source: "cli", auto: false, createdAt: 5_000, ...over,
});

function runtime(updates: ActionItemUpdate[]) {
  return {
    actionItems: {
      listUpdates: async () => ({ updates }),
      listBoardEvents: async () => ({ events: [] }),
      listBoardActivity: async () => ({ events: [], nextCursor: null }),
    },
    comments: { listThreads: async () => ({ threads: [] }) },
  } as unknown as LensRuntimeContract;
}

describe("ReferenceText: one renderer for ticket text", () => {
  it("[label](absolute path) is a file chip labelled with the label that opens the path", async () => {
    const { container } = render(<ReferenceText
      text="Build [Analytics v4](/home/operator/Downloads/temp/mocks/checker-v4.html) next." projectId={null} />);
    await waitFor(() => expect(container.querySelector("a.lens-refchip--file")).not.toBeNull());
    const chip = container.querySelector("a.lens-refchip--file")!;
    expect(chip.textContent).toBe("Analytics v4");
    expect(chip.getAttribute("href")).toContain("/home/operator/Downloads/temp/mocks/checker-v4.html");
    expect(container.textContent).not.toContain("](");
    expect(container.textContent).toBe("Build Analytics v4 next.");
  });

  it("a bare absolute path and a lens:// link are chips without a project", async () => {
    const { container } = render(<ReferenceText
      text="See /home/operator/Downloads/temp/mocks/ and lens://project/p1/plans/rollout.md today." projectId={null} />);
    const chips = () => [...container.querySelectorAll("a[class*='lens-refchip']")].map(chip => chip.textContent ?? "");
    await waitFor(() => expect(chips()).toHaveLength(2));
    expect(chips().some(text => text.includes("mocks"))).toBe(true);
    expect(container.querySelector("a[data-lens-project-page-link='lens://project/p1/plans/rollout']")).not.toBeNull();
  });

  it("[label](lens://...) shows the label", async () => {
    const { container } = render(<ReferenceText text="Read [the rollout](lens://project/p1/plans/rollout.md)." projectId={null} />);
    await waitFor(() => expect(container.textContent).toContain("the rollout"));
    expect(container.textContent).not.toContain("lens://");
  });

  it("plain text is unchanged", () => {
    const { container } = render(<ReferenceText text="Plain words (no links) here." projectId={null} />);
    expect(container.innerHTML).toBe("Plain words (no links) here.");
  });
});

describe("web links open as in chat", () => {
  it("[label](https://…) is chat's web link with the label; a click opens the in-app browser, not the page", () => {
    const { container } = render(<ReferenceText text="Spec: [Analytics docs](https://docs.example.org/analytics)." projectId={null} />);
    const web = screen.getByRole("link", { name: "Analytics docs" });
    expect(web.getAttribute("href")).toBe("https://docs.example.org/analytics");
    expect(web.classList.contains("lens-markdown-link-web")).toBe(true);
    expect(container.textContent).toBe("Spec: Analytics docs.");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    fireEvent(web, click);
    expect(click.defaultPrevented).toBe(true);
  });

  it("a bare http(s) address is a web link; trailing punctuation stays outside", () => {
    const { container } = render(<ReferenceText text="See https://example.org/a?b=1, and http://localhost:1463/x." projectId={null} />);
    const links = [...container.querySelectorAll("a.lens-markdown-link-web")].map(a => a.getAttribute("href"));
    expect(links).toEqual(["https://example.org/a?b=1", "http://localhost:1463/x"]);
    expect(container.textContent).toBe("See https://example.org/a?b=1, and http://localhost:1463/x.");
  });

  it("javascript:, data: and other schemes are never links", () => {
    const text = "[x](javascript:alert(1)) [y](data:text/html,hi) [z](ftp://example.org/a) javascript:alert(2) data:text/html,hi";
    const { container } = render(<ReferenceText text={text} projectId={null} />);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe(text);
  });
});

describe("latest update keeps link targets and paths intact", () => {
  it("keeps __ inside [x](/tmp/a__b.py) and a bare /tmp/a__b.py, strips **bold** and __bold__ elsewhere", () => {
    const latestUpdate = update({ body: "**Done** see [x](/tmp/a__b.py) and /tmp/a__b.py, __also__ https://e.org/a__b" });
    expect(updateLine({ latestUpdate }, { keepLinks: true }))
      .toBe("Done see [x](/tmp/a__b.py) and /tmp/a__b.py, also https://e.org/a__b");
    expect(updateLine({ latestUpdate })).toMatch(/^Done see x and /);
  });
});

describe("statusChangeOf", () => {
  it("reads labels and ids, both arrow forms", () => {
    expect(statusChangeOf("Todo → In Progress", "")).toEqual({ from: "todo", to: "in_progress" });
    expect(statusChangeOf("Status: todo -> in_review", "")).toEqual({ from: "todo", to: "in_review" });
    expect(statusChangeOf("Moved to Done", "")).toEqual({ from: null, to: "done" });
    expect(statusChangeOf("something else", "")).toBeNull();
    expect(statusChangeOf("Todo → Nowhere", "")).toBeNull();
  });
});

describe("TicketActivity rows", () => {
  it("a status change renders two status chips", async () => {
    render(<LensRuntimeProvider runtime={runtime([
      update({ id: "s", kind: "status_change", body: "Todo → In Progress", auto: true, source: "auto" }),
    ])}><TicketActivity item={item} /></LensRuntimeProvider>);
    const change = await screen.findByLabelText("Todo → In Progress");
    const chips = change.querySelectorAll(".lens-board-status-chip");
    expect([...chips].map(chip => chip.textContent)).toEqual(["Todo", "In Progress"]);
    expect([...chips].map(chip => chip.getAttribute("data-status"))).toEqual(["todo", "in_progress"]);
    expect(chips[0]!.querySelector(".lens-board-status-ring")).not.toBeNull();
  });

  it("a note's Markdown link is a labelled chip", async () => {
    const { container } = render(<LensRuntimeProvider runtime={runtime([
      update({ id: "n", body: "Host approved. Build [Analytics v4](/home/operator/Downloads/temp/mocks/checker-v4.html)." }),
    ])}><TicketActivity item={item} /></LensRuntimeProvider>);
    await waitFor(() => expect(container.querySelector("a.lens-refchip--file")?.textContent).toBe("Analytics v4"));
    expect(container.textContent).not.toContain("](/home");
  });
});

describe("TicketPage latest update", () => {
  it("renders chips for its paths and Markdown links", async () => {
    const latestUpdate = update({ id: "l",
      body: "Host approved ([mocks](/home/operator/Downloads/temp/mocks/)). Building /home/operator/Downloads/temp/x.html" });
    const { container } = render(<LensRuntimeProvider runtime={runtime([])}>
      <TicketPage item={{ ...item, latestUpdate }} editing={false} story="Story" subtasks={null} comments={null} related={null} />
    </LensRuntimeProvider>);
    const aside = within(container.querySelector(".ticket-aside") as HTMLElement);
    const small = aside.getByText(/Latest update/);
    await waitFor(() => expect(small.querySelectorAll("a.lens-refchip--file").length).toBe(2));
    expect(small.textContent).toContain("mocks");
    expect(small.textContent).not.toContain("](");
  });
});
