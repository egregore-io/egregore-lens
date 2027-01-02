// @vitest-environment jsdom
// The project page's Threads tab replies in place: a row
// expands to its task's (or decision's) discussion, the shared CommentThreads
// panel, through the real comments port, runtime bindings and the fake
// backend; the task reference stays a separate link to the task. The host's
// project delivery is a test double.
import { expectDiscussionMarkdown, markdownFollowup, discussionVerification } from "@/runtime/agui/__tests__/discussionMarkdown";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  openCommentThread,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { ProjectCommentThreads, type CommentThreadRow, type ProjectDecisionThreads } from "./ProjectCommentThreads";

const host = vi.hoisted(() => ({ delivery: null as unknown, calls: [] as unknown[], operator: "" }));
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(),
  useOperatorIdentity: ({ projectId }: { projectId: string | null }) =>
    projectId === "p1" && host.operator ? { name: host.operator } : null,
  useProjectCommentDelivery: (args: unknown) => {
    host.calls.push(args);
    return host.delivery;
  },
}));

const backend = createFakeActionItemsBackend();

const COORDINATOR: CommentDeliveryTarget = {
  linkId: "link-t",
  label: "triage",
  recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_triage" },
  state: "online",
};

function task(id: string, ref: string, title: string): PersistedActionItem {
  return {
    id, ref, title, egregoreProjectId: "p1", assignee: { id: "a_triage" }, createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem;
}

const RELEASE = task("a1", "T-2", "Release notes");
const SHIP = task("a2", "T-113", "Ship it");

async function threadOn(item: PersistedActionItem, body: string, activityAt: number): Promise<CommentThreadRow> {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: item.id });
  const entry = await appendComment(thread.id, { kind: "note", body });
  return {
    taskId: item.id, threadId: thread.id, state: "open", count: 1, createdAt: thread.created_at,
    latest: { id: entry.id, preview: body, createdAt: entry.created_at, author: { kind: "user", label: "User" } },
    task: item, activityAt,
  };
}

function noDecisions(fields: Partial<ProjectDecisionThreads> = {}): ProjectDecisionThreads {
  return { rows: [], more: false, failed: false, retry: vi.fn(), ...fields };
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

function toggle(name: string) {
  return screen.getByRole("button", { name });
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set(RELEASE.id, RELEASE);
  backend.table.set(SHIP.id, SHIP);
  host.delivery = null;
  host.calls = [];
  host.operator = "";
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await act(async () => undefined);
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("Threads tab: reply in place", () => {
  it("opens the newest discussion in Deco and preserves source navigation and selection after search", async () => {
    const onOpen = vi.fn();
    const release = await threadOn(RELEASE, "Release day", 1);
    const ship = await threadOn(SHIP, "Approved", 2);
    render(<ThemeScope value={{ "data-pc-design": "deco" }}>
      <ProjectCommentThreads projectId="p1" rows={[release, ship]} unavailable={false} onOpen={onOpen} />
    </ThemeScope>);
    expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", {name:"View source"}));
    expect(onOpen).toHaveBeenCalledWith(SHIP.id, ship.threadId);
    fireEvent.change(screen.getByLabelText("Find threads"), {target:{value:"Release"}});
    expect(toggle("T-2 Release notes").getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", {name:"View source"}));
    expect(onOpen).toHaveBeenCalledWith(RELEASE.id, release.threadId);
    await screen.findByRole("article", { name: "Comment thread TH-1" });
  });

  it.each(["focus", "compact"])("keeps the %s thread layout under Deco", async layout => {
    const row = await threadOn(SHIP, "Ready?", 1);
    const { container } = render(<ThemeScope value={{ "data-pc-design": "deco", "data-pc-layout": layout }}>
      <ProjectCommentThreads projectId="p1" rows={[row]} unavailable={false} onOpen={vi.fn()} />
    </ThemeScope>);
    expect(toggle("T-113 Ship it")).toBeTruthy();
    expect(container.querySelector(".pc-deco-message")).toBeNull();
  });

  it("uses the project operator only for placeholder local message headers", async () => {
    host.operator = "Ace";
    const row = await threadOn(SHIP, "Ready?", 1);
    backend.comments.storeEntry(row.threadId, {
      body: "Earlier note", author: { type: "user", id: "user", label: "Lee" },
    });
    backend.comments.replyDoorEntry(row.threadId, {
      body: "Checked", author: { type: "agent", id: "a_triage", label: "Triage" },
    });
    render(<ProjectCommentThreads projectId="p1" rows={[row]} unavailable={false} onOpen={vi.fn()} />);
    fireEvent.click(toggle("T-113 Ship it"));
    const article = await screen.findByRole("article", { name: "Comment thread TH-1" });
    const authors = Array.from(article.querySelectorAll(".lens-comments-entry-head .lens-comments-author"));
    expect(authors.map(author => author.textContent)).toEqual(["Ace", "Lee", "Triage"]);
  });

  it("renders the Builder verification table and referenced follow-up when its Threads row is opened", async () => {
    const row = await threadOn(SHIP, discussionVerification, 1);
    await appendComment(row.threadId, { kind: "note", body: markdownFollowup });
    render(<ProjectCommentThreads projectId="p1" rows={[row]} unavailable={false} decisions={noDecisions()} onOpen={vi.fn()} />);
    fireEvent.click(toggle("T-113 Ship it"));
    await expectDiscussionMarkdown(await screen.findByRole("region", { name: "T-113 Ship it" }));
  });

  it("expands a task row in place to its discussion, one row at a time, and collapses it again", async () => {
    const release = await threadOn(RELEASE, "Please check", 1);
    const ship = await threadOn(SHIP, "Ready to ship?", 2);
    const onOpen = vi.fn();
    render(<ProjectCommentThreads projectId="p1" rows={[ship, release]} unavailable={false} decisions={noDecisions()} onOpen={onOpen} />);
    expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "T-113 Ship it" })).toBeNull();

    fireEvent.click(toggle("T-113 Ship it"));
    expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("region", { name: "T-113 Ship it" });
    expect(toggle("T-113 Ship it").getAttribute("aria-controls")).toBe(panel.id);
    const article = await within(panel).findByRole("article", { name: "Comment thread TH-2" });
    expect(article.querySelector(".lens-comments-preview")).toBeNull();
    expect(article.querySelector(".lens-comments-entries")).toBeTruthy();
    expect(within(article).getByPlaceholderText("Reply to this thread…")).toBeTruthy();
    expect(within(article).getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(within(panel).getByRole("textbox", { name: "Comment on TH-2" })).toBeTruthy();

    fireEvent.click(toggle("T-2 Release notes"));
    expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "T-113 Ship it" })).toBeNull();
    expect(await within(screen.getByRole("region", { name: "T-2 Release notes" }))
      .findByRole("article", { name: "Comment thread TH-1" })).toBeTruthy();

    fireEvent.click(toggle("T-2 Release notes"));
    expect(toggle("T-2 Release notes").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "T-2 Release notes" })).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("opens the first thread in a split pane even below 960px and respects manual close", async () => {
    const ship = await threadOn(SHIP, "Check the layout", 1);
    let resize = () => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: () => void) {}
      observe(element: HTMLElement) {
        if (element.classList.contains("pc-thread-grid")) resize = this.callback;
      }
      disconnect() {}
      unobserve() {}
    });
    try {
      const { container } = render(<ProjectCommentThreads projectId="p1" rows={[ship]} unavailable={false}
        decisions={noDecisions()} onOpen={vi.fn()} />);
      const pane = container.querySelector<HTMLElement>(".pc-thread-grid")!;
      Object.defineProperty(pane, "clientWidth", { value: 836 });
      pane.style.setProperty("--pc-thread-split", "0");
      act(resize);
      expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("false");
      pane.style.setProperty("--pc-thread-split", "1");
      act(resize);
      await screen.findByPlaceholderText("Reply to this thread…");
      fireEvent.click(toggle("T-113 Ship it"));
      act(resize);
      expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("false");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("saves a local reply on the selected thread without starting another one", async () => {
    const ship = await threadOn(SHIP, "Check the layout", 1);
    render(<ProjectCommentThreads projectId="p1" rows={[ship]} unavailable={false}
      decisions={noDecisions()} onOpen={vi.fn()} />);
    fireEvent.click(toggle("T-113 Ship it"));
    const input = await screen.findByPlaceholderText("Reply to this thread…");
    fireEvent.change(input, { target: { value: "Checked on desktop" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    await waitFor(() => expect(wire("comments.entry_append").at(-1)).toMatchObject({
      thread_id: ship.threadId, body: "Checked on desktop",
    }));
    expect(wire("comments.thread_open")).toHaveLength(1);
  });

  it("keeps the task reference a separate link that opens the task", async () => {
    const ship = await threadOn(SHIP, "Ready to ship?", 2);
    const onOpen = vi.fn();
    render(<ProjectCommentThreads projectId="p1" rows={[ship]} unavailable={false} decisions={noDecisions()} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open T-113 Ship it" }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith("a2", ship.threadId);
    expect(screen.queryByRole("region", { name: "T-113 Ship it" })).toBeNull();
  });

  it("replies in place and sends to the agent through the project's delivery", async () => {
    const release = await threadOn(RELEASE, "Please check", 1);
    await addCommentRecipient(release.threadId, {
      project_id: "p1", kind: COORDINATOR.recipient.kind, source: COORDINATOR.recipient.source, target_id: COORDINATOR.recipient.targetId,
    });
    const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_1" }));
    // manager is the task's assignee (a_manager), so its owner: every comment goes to her.
    host.delivery = {
      targets: [COORDINATOR], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send,
    } satisfies CommentDelivery;
    render(<ProjectCommentThreads projectId="p1" rows={[release]} unavailable={false} decisions={noDecisions()} onOpen={vi.fn()} />);
    fireEvent.click(toggle("T-2 Release notes"));
    const panel = screen.getByRole("region", { name: "T-2 Release notes" });
    fireEvent.change(await within(panel).findByRole("textbox", { name: "Comment on TH-1" }), { target: { value: "Done?" } });
    fireEvent.click(await within(panel).findByRole("button", { name: "Send to triage" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // The owner leads the sent text, so the comment itself says who it goes to.
    expect(wire("comments.entry_append").map((args) => args.body)).toEqual(["Please check", "@triage Done?"]);
    // The task's own stored project and assignee, as the task card's Discuss.
    expect(host.calls).toContainEqual({ projectId: "p1", assigneeId: "a_triage" });
  });

  it("lists decisions with threads as rows of the same kind that expand to the decision's discussion", async () => {
    const decision = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const thread = await openCommentThread({ kind: "decision", v: 1, decisionId: decision.id });
    const entry = await appendComment(thread.id, { kind: "note", body: "Postgres?" });
    const decisions = noDecisions({
      rows: [{
        decisionId: decision.id, decisionRef: decision.ref, title: "Pick a database", count: 1, openThreads: 1, state: "open",
        latest: { id: entry.id, preview: "Postgres?", createdAt: entry.created_at, author: { kind: "user", label: "User" } },
      }],
    });
    render(<ProjectCommentThreads projectId="p1" rows={[]} unavailable={false} decisions={decisions} onOpen={vi.fn()} />);
    const row = screen.getByRole("listitem");
    expect(row.textContent).toContain(decision.ref);
    expect(row.textContent).toContain("Postgres?");
    fireEvent.click(toggle(`${decision.ref} Pick a database`));
    const panel = screen.getByRole("region", { name: `${decision.ref} Pick a database` });
    expect(await within(panel).findByRole("article", { name: `Comment thread ${thread.ref}` })).toBeTruthy();
    expect(panel.querySelector(".lens-comments-entry-head .lens-comments-author")?.textContent).toBe("You");
    expect(within(panel).getByRole("textbox", { name: `Comment on ${thread.ref}` })).toBeTruthy();
    expect(host.calls).toContainEqual({ projectId: "p1" });
    // Its open threads count as open; closed-only decisions are under Closed.
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("offers a retry for a failed read and never says there are no threads", async () => {
    const onRetry = vi.fn();
    const decisions = noDecisions({ rows: null, failed: true });
    const view = render(<ProjectCommentThreads projectId="p1" rows={null} unavailable onRetry={onRetry} decisions={decisions} onOpen={vi.fn()} />);
    expect(screen.getByText("Comment threads could not be read.")).toBeTruthy();
    expect(screen.getByText("Decision threads could not be read.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry comment threads" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry decision threads" }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(decisions.retry).toHaveBeenCalledOnce();
    expect(view.container.textContent).not.toMatch(/No (open |closed )?comment threads/);
  });

  it("never says there are no threads while decision threads are still being read", async () => {
    const view = render(<ProjectCommentThreads projectId="p1" rows={[]} unavailable={false} decisions={noDecisions({ rows: null })} onOpen={vi.fn()} />);
    expect(screen.getByText("Reading decision threads…")).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/No (open |closed )?comment threads/);
  });

  it("keeps the row opened at the click by its id when the list reorders", async () => {
    const release = await threadOn(RELEASE, "Please check", 1);
    const ship = await threadOn(SHIP, "Ready to ship?", 2);
    const props = { projectId: "p1", unavailable: false, decisions: noDecisions(), onOpen: vi.fn() };
    const view = render(<ProjectCommentThreads {...props} rows={[ship, release]} />);
    fireEvent.click(toggle("T-113 Ship it"));
    view.rerender(<ProjectCommentThreads {...props} rows={[{ ...release, activityAt: 9 }, ship]} />);
    expect(toggle("T-113 Ship it").getAttribute("aria-expanded")).toBe("true");
    expect(toggle("T-2 Release notes").getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("region", { name: "T-113 Ship it" })).toBeTruthy();
  });
});

it("prepares just the expanded source for review after filtering by the last reply", async () => {
  const ship = await threadOn(SHIP, "Look at the packet", 2);
  const release = await threadOn(RELEASE, "Other branch", 1);
  const launch = vi.fn();
  render(<ProjectCommentThreads projectId="p1" rows={[ship, release]} unavailable={false}
    decisions={noDecisions()} onOpen={vi.fn()} onLaunch={launch} />);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find threads" }), { target: { value: "packet" } });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  fireEvent.click(toggle("T-113 Ship it"));
  expect(launch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Launch agent/ }));
  expect(launch.mock.calls[0][0]).toContain(ship.threadId);
  expect(launch.mock.calls[0][0]).toContain("Look at the packet");
  expect(launch.mock.calls[0][0]).not.toContain("Other branch");
});

it("filters by recorded agent participation, not a name typed in prose", async () => {
  const ship = await threadOn(SHIP, "Triage is mentioned in prose", 2);
  const release = await threadOn(RELEASE, "Ready", 1);
  const author = { kind: "agent" as const, label: "Triage" };
  render(<ProjectCommentThreads projectId="p1" rows={[ship, { ...release, latest: { ...release.latest!, author } }]}
    unavailable={false} initialSearch="Triage" decisions={noDecisions()} onOpen={vi.fn()} />);
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
  expect(toggle("T-2 Release notes")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear agent filter" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
});

it("finds an earlier recorded mention across comment pages and ignores other projects", async () => {
  const ship = await threadOn(SHIP, "Opening", 2);
  const release = await threadOn(RELEASE, "Opening", 1);
  for (const [thread, project] of [[ship, "p1"], [release, "p2"]] as const) {
    backend.comments.storeEntry(thread.threadId, {
      body: "Check the schedule",
      metadata: { v: 1, mentions: [{ label: "Tech", recipient: {
        kind: "nexus-agent", source: "gateway", project_id: project, target_id: "a_tech",
      } }] },
    });
    for (let i = 0; i < 51; i++) backend.comments.storeEntry(thread.threadId, { body: "Later" });
  }
  render(<ProjectCommentThreads projectId="p1" rows={[ship, release]} unavailable={false}
    initialSearch="tech" decisions={noDecisions()} onOpen={vi.fn()} />);
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
  expect(toggle("T-113 Ship it")).toBeTruthy();
});

it("ranks distinct collections before filtering, including the latest reply on closed decisions", async () => {
  const ticket = await threadOn(SHIP, "Board", 7);
  const decision = { decisionId: "d1", decisionRef: "D-7", title: "Choose", state: "closed" as const,
    count: 1, openThreads: 0, latest: { ...ticket.latest!, createdAt: 8 } };
  const surfaces = {
    rows: (["page", "file", "file_mark"] as const).map((source, index) => ({
      source, title: source, path: "/test", location: "Section 2", threadId: source, projectId: "p1",
      alias: "TH-" + (index + 3), state: "open" as const, createdAt: 1, count: 1,
      latest: { ...ticket.latest!, createdAt: 6 - index }, subject: null,
      thread: { id: source, alias: "TH-" + (index + 3), state: "open" as const, title: null, subjectAlias: null,
        projectId: "p1", createdAt: 1, closedAt: null, entryCount: 1 },
    })),
    failed: false, retry: vi.fn(),
  };
  const props = { projectId: "p1", rows: [ticket], decisions: noDecisions({ rows: [decision] }),
    unavailable: false, onOpen: vi.fn(), surfaces };
  const view = render(<ProjectCommentThreads {...props} />);
  const labels = () => Array.from(view.container.querySelectorAll(".pc-collections strong"), el => el.textContent);
  expect(labels()).toEqual(["Decisions", "Tickets", "Pages"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find threads" }), {target: {value:"Board"}});
  expect(labels()).toEqual(["Decisions", "Tickets", "Pages"]);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find threads" }), {target: {value:""}});
  fireEvent.click(screen.getByRole("button", {name:/Decisions 1 closed/}));
  expect(toggle("D-7 Choose")).toBeTruthy();
  fireEvent.click(view.container.querySelector("button[aria-haspopup=dialog]")!);
  const dialog = screen.getByRole("dialog", { name: "Sources" });
  fireEvent.change(within(dialog).getByRole("searchbox"), {target: {value:"Files"}});
  fireEvent.click(within(dialog).getByRole("button", {name:/Files/}));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(toggle("TH-4 file")).toBeTruthy();
  const rows = surfaces.rows.map(r => r.source === "file" ? {...r, latest:{...r.latest,createdAt:10}} : r);
  view.rerender(<ProjectCommentThreads {...props} surfaces={{...surfaces, rows}}/>);
  expect(labels()).toEqual(["Files", "Decisions", "Tickets"]);
  expect(toggle("TH-4 file")).toBeTruthy();
});

it("lists what plugins show by its title, and offers to open it only where its link opens", async () => {
  const ticket = await threadOn(SHIP, "Board", 7);
  const element = (id: string, title: string, link: string) => ({
    source: "element" as const, title, path: "", location: "", link, threadId: id, projectId: "p1", alias: id, state: "open" as const,
    createdAt: 1, count: 1, latest: ticket.latest,
    subject: { kind: "element" as const, owner: "acme.boards", elementId: id, projectId: "p1", title, link },
    thread: { id, alias: id, state: "open" as const, title: null, subjectAlias: null, projectId: "p1", createdAt: 1, closedAt: null, entryCount: 1 },
  });
  const surfaces = { rows: [element("TH-8", "A sketch", "lens://project/p1/sketch/a"), element("TH-9", "A commit", "lens://project/p1/commit/abcdef1")],
    failed: false, retry: vi.fn() };
  render(<ProjectCommentThreads projectId="p1" rows={[]} unavailable={false} onOpen={vi.fn()} surfaces={surfaces} />);
  fireEvent.click(toggle("TH-8 A sketch"));
  expect(await screen.findByRole("region", { name: "TH-8 A sketch" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "A sketch" })).toBeNull();
  fireEvent.click(toggle("TH-9 A commit"));
  expect(await screen.findByRole("button", { name: "A commit" })).toBeTruthy();
});

it("searches beyond the first page and keeps the selected conversation when loading more", async () => {
  const ticket = await threadOn(SHIP, "Board", 1);
  const rows = Array.from({length: 36}, (_, i) => ({...ticket, threadId: String(i), activityAt: i,
    task: {...ticket.task, title: "Item " + i} }));
  render(<ProjectCommentThreads projectId="p1" rows={rows} unavailable={false} onOpen={vi.fn()} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(30);
  fireEvent.click(toggle("T-113 Item 35"));
  fireEvent.click(screen.getByRole("button",{name:/Show more/}));
  expect(screen.getAllByRole("listitem")).toHaveLength(36);
  expect(toggle("T-113 Item 35").getAttribute("aria-expanded")).toBe("true");
  fireEvent.change(screen.getByRole("searchbox",{name:"Find threads"}), {target:{value:"Item 0"}});
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(toggle("T-113 Item 0")).toBeTruthy();
});

describe("in a theme that draws the page", () => {
  afterEach(() => wearShipped(null));
  const wall = async (layout?: string) => {
    await wearShipped("obsidian-starlight");
    const rows = [await threadOn(RELEASE, "Name the harbour in it", 2), await threadOn(SHIP, "After the storm", 1)], open = vi.fn();
    render(<ThemeScope value={{ "data-pc-design": "deco", ...(layout ? { "data-pc-layout": layout } : {}) }}>
      <ProjectCommentThreads projectId="p1" rows={rows} unavailable={false} decisions={noDecisions()} onOpen={open} onTasks={vi.fn()} />
    </ThemeScope>);
    return { rows, open };
  };

  it("shows a card for each thread and opens none by itself, reads the chosen one beside them, and closes it", async () => {
    const { rows, open } = await wall();
    expect(document.querySelector(".pc-thread-grid")).toBeNull();
    const cards = within(screen.getByRole("list", { name: "Project comment threads" })).getAllByRole("button");
    expect(cards.map(card => card.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    expect(cards[0].textContent).toContain("Name the harbour in it");
    fireEvent.click(cards[0]);
    const reading = await screen.findByRole("region", { name: "T-2 Release notes" });
    expect(await within(reading).findByText("Name the harbour in it")).toBeTruthy();
    fireEvent.click(within(reading).getByRole("button", { name: "View source" }));
    expect(open).toHaveBeenCalledWith("a1", rows[0].threadId);
    fireEvent.click(within(reading).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("region", { name: "T-2 Release notes" })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox", { name: "Find threads" }), { target: { value: "storm" } });
    expect(within(screen.getByRole("list", { name: "Project comment threads" })).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    expect(screen.getByRole("status").textContent).toContain("No matching threads.");
  });

  it("shows the newest of 200 threads and brings the others by a key", async () => {
    await wearShipped("obsidian-starlight");
    const first = await threadOn(RELEASE, "Name the harbour in it", 1);
    const rows = Array.from({ length: 200 }, (_, n) => ({ ...first, threadId: `t${n}`, activityAt: n + 1 }));
    render(<ThemeScope value={{ "data-pc-design": "deco" }}><ProjectCommentThreads projectId="p1" rows={rows} unavailable={false} decisions={noDecisions()} onOpen={vi.fn()} /></ThemeScope>);
    const cards = () => within(screen.getByRole("list", { name: "Project comment threads" })).getAllByRole("button");
    expect(cards()).toHaveLength(30);
    fireEvent.click(screen.getByRole("button", { name: /^Show more/ }));
    expect(cards()).toHaveLength(60);
  });

  it("keeps another layout that the person chose", async () => {
    await wall("compact");
    expect(document.querySelector(".pc-thread-grid")).not.toBeNull();
  });

  it("lays the threads down as letters in Paper: three first, and the one that is read is among them", async () => {
    await wearShipped("paper");
    const first = await threadOn(RELEASE, "Name the harbour in it", 1);
    const rows = Array.from({ length: 9 }, (_, n) => ({ ...first, threadId: `t${n}`, activityAt: n + 1 }));
    render(<ThemeScope value={{ "data-pc-design": "deco" }}><ProjectCommentThreads projectId="p1" rows={rows} unavailable={false} decisions={noDecisions()} onOpen={vi.fn()} /></ThemeScope>);
    const letters = () => [...document.querySelectorAll(".pp-letters > button")];
    expect(letters()).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Show all 9" }));
    fireEvent.click(letters()[7]);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(letters()).toHaveLength(3);
    expect(letters()[0].getAttribute("aria-expanded")).toBe("true");
  });

  it("renders row-shaped loading placeholders while comment threads are loading", () => {
    render(
      <ProjectCommentThreads
        projectId="p1"
        rows={null}
        unavailable={false}
        decisions={noDecisions()}
        onOpen={vi.fn()}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(status.getAttribute("data-shape")).toBe("rows");
    expect(status.textContent).toContain("Loading comment threads…");
  });
});
