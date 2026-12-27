// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityTab } from "./ActivityTab";
import { CardStrip, RunningMark } from "./CardStrip";
import { createChangesStore, type ChangeSummary } from "./changesStore";
import { createActivityStore, joinEntries, type Entry, type State } from "./store";
import { ago, how } from "./words";

const NOW = 1_800_000_000_000;
const entry = (n: number, state: State, more: Partial<Entry> = {}): Entry => ({
  id: `e${n}`, itemId: "i", source: "lens.sample", kind: "build", key: `run-${String(n).padStart(3, "0")}`, label: `check ${n}`, by: "a_s_1", byName: "Builder",
  state, startedAt: NOW - 1_000_000 + n * 1000, finishedAt: state === "running" ? null : NOW - 600_000 + n * 1000, durationS: state === "running" ? null : 120,
  logPath: `/logs/${n}.log`, commit: null, revision: 1, ...more,
});
const COMMITS = Array.from({ length: 8 }, (_, n) => ({ oid: String(n).repeat(40), at: NOW - n * 3_600_000, text: `Change ${n}`, repo: "lens" }));

function world(entries: Entry[], more: { commits?: unknown; page?: (args: any) => any; strips?: unknown } = {}) {
  let hear: (event: unknown) => void = () => {};
  let gap: () => void = () => {};
  const close = vi.fn();
  const invoke = vi.fn(async (verb: string, args: any) => {
    if (verb === "strips") return { strips: more.strips ?? {} };
    if (verb === "commits") return "commits" in more ? more.commits : { commits: COMMITS, more: false };
    return more.page ? more.page(args) : { entries: [...entries].reverse(), total: entries.length, running: 0 };
  });
  const subscribe = vi.fn(async (_lane: string, onEvent: typeof hear, options: { onGap: () => void }) => { hear = onEvent; gap = options.onGap; return { close }; });
  const store = createActivityStore({ backend: { invoke }, lanes: { subscribe } } as never);
  return { store, invoke, close, subscribe, tell: (changed: Entry, strip: unknown) => act(() => hear({ payload: { itemId: changed.itemId, entry: changed, strip } })), gap: () => act(() => gap()) };
}

beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const bars = () => [...document.querySelectorAll<HTMLElement>(".activity-bar")];

it("draws one mark per build and says the chosen one in words", async () => {
  const open = vi.fn(() => true);
  const { store } = world([entry(1, "failed"), entry(2, "not_run"), entry(3, "passed"), entry(4, "failed"), entry(5, "running")]);
  render(<ActivityTab store={store} itemId="i" projectId="p" open={open} />);
  await waitFor(() => expect(bars()).toHaveLength(5));
  expect(bars().map((bar) => bar.dataset.state)).toEqual(["failed", "not_run", "passed", "failed", "running"]);
  // Only the latest result is marked; earlier failures stay quiet.
  expect(bars().map((bar) => bar.dataset.last ?? "")).toEqual(["", "", "", "true", ""]);
  expect(bars()[3]!.getAttribute("aria-label")).toBe("check 4, Builder: failed after 2 min");
  expect(screen.getByText("1 running")).toBeTruthy();
  expect(screen.getByText("last one failed 10 min ago")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Watch" }));
  expect(open).toHaveBeenLastCalledWith("/logs/5.log", expect.anything());
  // One stop for the keyboard; the arrows go through the marks.
  expect(bars().map((bar) => bar.tabIndex)).toEqual([-1, -1, -1, -1, 0]);
  fireEvent.keyDown(bars()[4]!, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(bars()[3]);
  expect(screen.getByText("failed after 2 min")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open log" }));
  expect(open).toHaveBeenLastCalledWith("/logs/4.log", expect.anything());
});

it("shows six commits and then the rest, and opens one", async () => {
  const open = vi.fn(() => true);
  const { store } = world([]);
  render(<ActivityTab store={store} itemId="i" projectId="p" open={open} />);
  await screen.findByText("Change 5");
  expect(screen.queryByText("Change 6")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "2 more" }));
  fireEvent.click(screen.getByText("Change 7"));
  expect(open).toHaveBeenCalledWith(`lens://project/p/commit/${"7".repeat(40)}`, expect.anything());
  expect(screen.getByText("Nothing was built for it yet.")).toBeTruthy();
});

it("a project without a repository has no commits part, and a failed reading says so and can be repeated", async () => {
  const without = world([], { commits: { commits: null, more: false } });
  const view = render(<ActivityTab store={without.store} itemId="i" projectId={null} open={null} />);
  await screen.findByText("Nothing was built for it yet.");
  expect(screen.queryByText("Commits")).toBeNull();
  view.unmount();
  const broken = world([entry(1, "passed")]);
  broken.invoke.mockRejectedValueOnce(new Error("off")).mockRejectedValueOnce(new Error("off")).mockRejectedValueOnce(new Error("off"));
  render(<ActivityTab store={broken.store} itemId="i" projectId="p" open={null} />);
  fireEvent.click((await screen.findAllByRole("button", { name: "Try again" }))[0]!);
  await waitFor(() => expect(bars()).toHaveLength(1));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("changes at once from the lane, without reading the entries again", async () => {
  const { store, invoke, tell, gap } = world([entry(1, "running")]);
  render(<><ActivityTab store={store} itemId="i" projectId="p" open={null} /><RunningMark store={store} itemId="i" /><CardStrip store={store} itemId="i" /></>);
  await waitFor(() => expect(bars()).toHaveLength(1));
  const pages = () => invoke.mock.calls.filter(([verb]) => verb === "entries").length;
  const before = pages();
  tell(entry(2, "running"), { running: 2, last: null, recent: ["running", "running"], lastAt: null });
  expect(bars()).toHaveLength(2);
  expect(screen.getByRole("img", { name: "2 running" })).toBeTruthy();
  tell(entry(1, "failed", { revision: 2 }), { running: 1, last: "failed", recent: ["failed", "running"], lastAt: 0 });
  // A late copy of what it was before changes nothing.
  tell(entry(1, "running"), { running: 1, last: "failed", recent: ["failed", "running"], lastAt: 0 });
  expect(bars()[0]!.dataset.state).toBe("failed");
  expect(pages()).toBe(before);
  // The commits may have come with it.
  await waitFor(() => expect(invoke.mock.calls.filter(([verb]) => verb === "commits").length).toBeGreaterThan(1));
  gap();
  await waitFor(() => expect(pages()).toBe(before + 1));
});

it("reads what is earlier in pages", async () => {
  const every = Array.from({ length: 150 }, (_, n) => entry(n, "passed"));
  const { store } = world([], { page: ({ cursor }) => cursor
    ? { entries: every.slice(0, 70).reverse(), total: 150, running: 0 } : { entries: every.slice(70).reverse(), total: 150, running: 0, nextCursor: "x" } });
  render(<ActivityTab store={store} itemId="i" projectId="p" open={null} />);
  await waitFor(() => expect(bars()).toHaveLength(80));
  fireEvent.click(screen.getByRole("button", { name: "70 earlier" }));
  await waitFor(() => expect(bars()).toHaveLength(150));
  expect(screen.queryByRole("button", { name: /earlier/ })).toBeNull();
});

it("a card draws nothing for a ticket without activity, reads once for all cards and lets go when nobody looks", async () => {
  const { store, invoke, close, subscribe } = world([], { strips: { a: { running: 0, last: "failed", recent: ["passed", "failed"], lastAt: 1 } } });
  const view = render(<><CardStrip store={store} itemId="a" /><CardStrip store={store} itemId="b" /></>);
  await screen.findByText("Failed");
  expect(document.querySelectorAll(".activity-card")).toHaveLength(1);
  expect([...document.querySelectorAll<HTMLElement>(".activity-mini i")].map((mark) => mark.dataset.last ?? "")).toEqual(["", "true"]);
  expect([invoke.mock.calls.length, subscribe.mock.calls.length]).toEqual([1, 1]);
  view.unmount();
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
});

it("puts times and results in words", () => {
  expect([ago(NOW - 5000, NOW), ago(NOW - 120_000, NOW), ago(NOW - 7_200_000, NOW), ago(NOW - 3 * 86_400_000, NOW)]).toEqual(["just now", "2 min ago", "2 h ago", "3 days ago"]);
  expect(how(entry(1, "not_run"))).toBe("did not run");
  expect(how(entry(1, "not_run", { finishedAt: null }))).toBe("never said how it ended");
  expect(joinEntries([entry(1, "passed", { revision: 3 })], [entry(1, "running", { revision: 2 })])[0]!.state).toBe("passed");
});

it("shows linked Changes on the ticket Activity tab instead of plain commits, opens a change, and refreshes on changes lane events", async () => {
  const { store, invoke: activityInvoke } = world([entry(1, "passed")]);
  const makeChange = (overrides: Partial<ChangeSummary> = {}): ChangeSummary => ({
    kind: "branch",
    changeKey: "repo-1:branch:feat/queue",
    repoId: "repo-1",
    repoLabel: "lens",
    oid: "a".repeat(40),
    shortOid: "aaaaaaaaa",
    baseOid: "0".repeat(40),
    headOid: "a".repeat(40),
    branchTipOid: "a".repeat(40),
    branch: "feat/queue",
    merged: false,
    historical: false,
    inProgress: false,
    subject: "Queue messages safely",
    body: "",
    title: "Queue messages safely",
    startedAt: NOW - 600_000,
    endedAt: null,
    filesCount: 2,
    additions: 14,
    deletions: 3,
    agents: [{ id: "a_maker", name: "Maker", avatarSeed: "maker-seed" }],
    makers: ["Maker"],
    tickets: [{ itemId: "i", ref: "T-19", title: "Queue safety", status: "in_review" }],
    explained: true,
    explanation: "Coalesces rapid events.",
    before: null,
    now: null,
    implications: {},
    steps: [],
    proofs: [{ id: "p1", kind: "run", label: "Suite", by: "a_maker", byName: "Maker", attachedAt: NOW - 500_000, passed: 8, total: 8 }],
    tag: null,
    tagReason: null,
    writtenBy: "a_maker",
    writtenByName: "Maker",
    verdicts: [],
    builds: [],
    gate: { gateId: "review", gateName: "Review", stopped: false, stoppedBy: null, reason: "Waiting for your review", turn: "You", passedGateIds: [] },
    ...overrides,
  });

  let rows: ChangeSummary[] = [makeChange()];
  let onChangesEvent: ((event: unknown) => void) | null = null;
  const changesInvoke = vi.fn(async (verb: string) => {
    if (verb === "ticket_changes") return { changes: rows, projectId: "p" };
    return { ok: true };
  });
  const changesSubscribe = vi.fn(async (_lane: string, listener: (event: unknown) => void) => {
    onChangesEvent = listener;
    return { close: vi.fn() };
  });
  const changesStore = createChangesStore({ backend: { invoke: changesInvoke }, lanes: { subscribe: changesSubscribe } } as never);
  const onOpenChange = vi.fn();

  render(
    <ActivityTab
      store={store}
      changesStore={changesStore}
      itemId="i"
      projectId="p"
      open={null}
      onOpenChange={onOpenChange}
    />,
  );

  // Renders Changes instead of plain Commits, and skips plain commits RPC.
  const rowBtn = await screen.findByRole("button", { name: /Queue messages safely/ });
  expect(screen.queryByRole("heading", { name: "Commits" })).toBeNull();
  expect(activityInvoke.mock.calls.filter(([verb]) => verb === "commits")).toHaveLength(0);
  expect(screen.getByText(/Review · Your turn/)).toBeTruthy();

  // Clicking a change opens the full change detail tab.
  fireEvent.click(rowBtn);
  expect(onOpenChange).toHaveBeenCalledWith(expect.objectContaining({ changeKey: "repo-1:branch:feat/queue" }), "p");

  // Live changes lane event refreshes the ticket's Changes without a reload or timer.
  rows = [
    ...rows,
    makeChange({
      kind: "merge",
      changeKey: `repo-1:merge:${"b".repeat(40)}`,
      oid: "b".repeat(40),
      shortOid: "bbbbbbbbb",
      headOid: "b".repeat(40),
      branch: null,
      merged: true,
      title: "Land queue guard",
      endedAt: NOW - 60_000,
    }),
  ];
  act(() => {
    onChangesEvent?.({ payload: { projectId: "p", reason: "ticket_linked" } });
  });
  await screen.findByRole("button", { name: /Land queue guard/ });
});

it("keeps uncovered commits below changes, shows commits-only tickets, and only shows empty after full search", async () => {
  // 1. Loading & Error never claim "No changes for this ticket yet."
  const { store } = world([entry(1, "passed")]);
  let resolveTicket: ((val: unknown) => void) | null = null;
  const pendingInvoke = vi.fn(async (verb: string) => {
    if (verb === "ticket_changes") {
      return new Promise((resolve) => {
        resolveTicket = resolve;
      });
    }
    return { ok: true };
  });
  const pendingStore = createChangesStore({ backend: { invoke: pendingInvoke }, lanes: { subscribe: vi.fn() } } as never);
  const view = render(
    <ActivityTab store={store} changesStore={pendingStore} itemId="i" projectId="p" open={vi.fn(() => true)} onOpenChange={vi.fn()} />,
  );
  expect(await screen.findByText("Loading…")).toBeTruthy();
  expect(screen.queryByText("No changes for this ticket yet.")).toBeNull();
  act(() => {
    resolveTicket?.({ changes: [], commits: [], commitsMore: false, projectId: "p" });
  });
  await screen.findByText("No changes for this ticket yet.");
  view.unmount();

  // 2. Error state says so instead of empty.
  const failStore = createChangesStore({
    backend: { invoke: vi.fn(async () => { throw new Error("boom"); }) },
    lanes: { subscribe: vi.fn() },
  } as never);
  const viewErr = render(
    <ActivityTab store={store} changesStore={failStore} itemId="i" projectId="p" open={null} onOpenChange={vi.fn()} />,
  );
  await screen.findByText(/Lens could not read the changes/);
  expect(screen.queryByText("No changes for this ticket yet.")).toBeNull();
  viewErr.unmount();

  // 3. Commits-only ticket renders Commits (not empty) and opens commit link.
  const open = vi.fn(() => true);
  const commitsOnlyStore = createChangesStore({
    backend: {
      invoke: vi.fn(async () => ({
        changes: [],
        commits: [{ oid: "d".repeat(40), at: NOW - 120_000, text: "Direct commit fix", repo: "lens" }],
        commitsMore: false,
        projectId: "p",
      })),
    },
    lanes: { subscribe: vi.fn() },
  } as never);
  const viewCommits = render(
    <ActivityTab store={store} changesStore={commitsOnlyStore} itemId="i" projectId="p" open={open} onOpenChange={vi.fn()} />,
  );
  const commitBtn = await screen.findByRole("button", { name: /Direct commit fix/ });
  expect(screen.queryByText("No changes for this ticket yet.")).toBeNull();
  fireEvent.click(commitBtn);
  expect(open).toHaveBeenCalledWith(`lens://project/p/commit/${"d".repeat(40)}`, expect.anything());
  viewCommits.unmount();

  // 4. Ticket with BOTH a change and an uncovered commit shows Changes first and Other commits below.
  const bothStore = createChangesStore({
    backend: {
      invoke: vi.fn(async () => ({
        changes: [{
          kind: "merge",
          changeKey: `repo-1:merge:${"e".repeat(40)}`,
          repoId: "repo-1",
          repoLabel: "lens",
          oid: "e".repeat(40),
          shortOid: "eeeeeeeee",
          baseOid: "0".repeat(40),
          headOid: "e".repeat(40),
          branchTipOid: "e".repeat(40),
          branch: null,
          merged: true,
          historical: false,
          subject: "Merge feature",
          body: "",
          title: "Merge feature",
          startedAt: NOW - 300_000,
          endedAt: NOW - 180_000,
          filesCount: 1,
          additions: 5,
          deletions: 1,
          agents: [],
          makers: ["?"],
          tickets: [],
          explained: false,
          explanation: null,
          before: null,
          now: null,
          implications: {},
          steps: [],
          proofs: [],
          tag: null,
          tagReason: null,
          writtenBy: null,
          writtenByName: null,
          verdicts: [],
          builds: [],
          gate: null,
        }],
        commits: [{ oid: "f".repeat(40), at: NOW - 60_000, text: "Follow-up direct commit", repo: "lens" }],
        commitsMore: false,
        projectId: "p",
      })),
    },
    lanes: { subscribe: vi.fn() },
  } as never);
  render(
    <ActivityTab store={store} changesStore={bothStore} itemId="i" projectId="p" open={open} onOpenChange={vi.fn()} />,
  );
  await screen.findByRole("button", { name: /Merge feature/ });
  expect(screen.getByRole("heading", { name: "Other commits" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Follow-up direct commit/ })).toBeTruthy();
  cleanup();

  // 5. Incomplete multi-repo search must NEVER claim "No changes for this ticket yet."
  const partialStore = createChangesStore({
    backend: {
      invoke: vi.fn(async () => ({
        changes: [],
        commits: [],
        commitsMore: false,
        incomplete: true,
        projectId: "p",
      })),
    },
    lanes: { subscribe: vi.fn() },
  } as never);
  render(
    <ActivityTab store={store} changesStore={partialStore} itemId="i" projectId="p" open={open} onOpenChange={vi.fn()} />,
  );
  await screen.findByText(/Some linked repositories could not be read/);
  expect(screen.queryByText("No changes for this ticket yet.")).toBeNull();
});
