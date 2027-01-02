// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseChangeUri, formatChangeUri } from "@/ui/features/projects/changeUri";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { ChangesTab } from "./ChangesTab";
import { ticketTone } from "./changesParts";
import {
  createChangesStore,
  useChangeDetail,
  type ChangesListResponse,
  type ChangeSummary,
  type GateDef,
} from "./changesStore";

const NOW = 1_800_000_000_000;

const DEFAULT_GATES: GateDef[] = [
  { id: "review", name: "Review", hint: "An agent reads it", kind: "review" },
  { id: "tests", name: "Tests", hint: "All tests pass, and it runs", kind: "tests" },
  { id: "install", name: "Merge", hint: "", kind: "install" },
  { id: "done", name: "Merged", hint: "", kind: "done" },
];

function makeChange(id: string, overrides: Partial<ChangeSummary> = {}): ChangeSummary {
  const oid = id.padEnd(40, "a").slice(0, 40);
  return {
    kind: "merge",
    changeKey: `repo-1:merge:${oid}`,
    repoId: "repo-1",
    repoLabel: "lens",
    oid,
    shortOid: oid.slice(0, 9),
    baseOid: "0".repeat(40),
    headOid: oid,
    branchTipOid: oid,
    branch: null,
    merged: true,
    historical: false,
    subject: `Change ${id}`,
    body: "",
    title: `Change ${id}`,
    startedAt: NOW - 120_000,
    endedAt: NOW - 60_000,
    filesCount: 2,
    additions: 14,
    deletions: 4,
    agents: [{ id: "a_maker", name: "Maker" }],
    makers: ["Maker"],
    tickets: [{ itemId: "item-10", ref: "T-10", title: "Sample work", status: "in_progress" }],
    explained: true,
    explanation: `Explains ${id}.`,
    before: null,
    now: null,
    implications: {},
    steps: [],
    proofs: [],
    tag: "normal",
    tagReason: null,
    writtenBy: "a_maker",
    writtenByName: "Maker",
    verdicts: [],
    builds: [],
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: false,
      stoppedBy: null,
      reason: "Nobody has reviewed it yet",
      turn: "You",
      passedGateIds: [],
    },
    ...overrides,
  };
}

function makeResponse(overrides: Partial<ChangesListResponse> = {}): ChangesListResponse {
  return {
    projectId: "proj-1",
    enabledAt: NOW - 3_600_000,
    live: true,
    gates: DEFAULT_GATES,
    repos: [
      {
        id: "repo-1",
        label: "lens",
        defaultBranch: "main",
        lineRef: "main",
        lineOid: "1".repeat(40),
        lineConfigured: false,
      },
    ],
    merges: [],
    branches: [],
    totalBranches: 0,
    olderBranchesCount: 0,
    ...overrides,
  };
}

function createHarness(
  handler: (verb: string, args: Record<string, unknown>) => Promise<unknown> | unknown,
) {
  let onEvent: (event: unknown) => void = () => {};
  let onGap: () => void = () => {};
  const close = vi.fn();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => handler(verb, args));
  const subscribe = vi.fn(
    async (
      _lane: string,
      listener: (event: unknown) => void,
      options?: { onGap?: () => void },
    ) => {
      onEvent = listener;
      onGap = options?.onGap ?? (() => {});
      return { close };
    },
  );
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);
  return {
    store,
    invoke,
    subscribe,
    close,
    emit: (payload: unknown) => act(() => onEvent({ payload })),
    gap: () => act(() => onGap()),
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows a ring for each stage and the list of the open one, filters by maker, and opens a change", async () => {
  const reviewOne = makeChange("1111", {
    title: "Queue messages safely",
    tag: "critical",
    makers: ["Maker"],
    tickets: [{ itemId: "item-10", ref: "T-10", title: "Message queue", status: "review" }],
  });
  const stoppedOne = makeChange("2222", {
    title: "Handle reconnect loop",
    makers: ["Builder"],
    agents: [{ id: "a_builder", name: "Builder" }],
    tickets: [{ itemId: "item-20", ref: "T-20", title: "Reconnect", status: "in_progress" }],
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: true,
      stoppedBy: "Reviewer",
      reason: "Stopped by Reviewer",
      turn: "Builder",
      passedGateIds: [],
    },
  });
  const testsOne = makeChange("3333", {
    title: "Compact history reader",
    makers: ["Maker"],
    gate: {
      gateId: "tests",
      gateName: "Tests",
      stopped: false,
      stoppedBy: null,
      reason: "1 of 2 done",
      turn: "",
      passedGateIds: ["review"],
    },
  });
  const doneOne = makeChange("4444", {
    title: "First installed change",
    makers: ["Maker"],
    gate: { gateId: "done", gateName: "Merged", stopped: false, stoppedBy: null, reason: "Installed", turn: "", passedGateIds: ["review", "tests", "install", "done"] },
  });
  const doneTwo = makeChange("5555", {
    title: "Second installed change",
    makers: ["Builder"],
    agents: [{ id: "a_builder", name: "Builder" }],
    gate: { gateId: "done", gateName: "Merged", stopped: false, stoppedBy: null, reason: "Installed", turn: "", passedGateIds: ["review", "tests", "install", "done"] },
  });
  const doneThree = makeChange("6666", {
    title: "Third installed change",
    makers: ["Maker"],
    gate: { gateId: "done", gateName: "Merged", stopped: false, stoppedBy: null, reason: "Installed", turn: "", passedGateIds: ["review", "tests", "install", "done"] },
  });
  const historicalOld = makeChange("7777", {
    title: "Historical past merge",
    historical: true,
    gate: null,
    makers: ["?"],
    agents: [],
    tickets: [],
  });

  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      return makeResponse({
        merges: [reviewOne, stoppedOne, testsOne, doneOne, doneTwo, doneThree, historicalOld],
      });
    }
    if (verb === "change_detail") {
      return {
        ...reviewOne,
        files: [{ path: "src/queue.ts", name: "queue.ts", directory: "src", oldPath: null, additions: 14, deletions: 4, binary: false, isTest: false }],
        filesTruncated: false,
        children: [],
        gates: DEFAULT_GATES,
      };
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);

  // Two in Review and one in Tests; what is released or older is not on the way.
  await screen.findByRole("heading", { name: "3 changes on the way" });
  const stages = within(screen.getByRole("group", { name: "Stages" }));
  const inList = (title: string) => screen.queryByText(title, { selector: "b" });
  // The stage with the most in it is open.
  expect(stages.getByRole("button", { name: "Review 2" }).getAttribute("aria-pressed")).toBe("true");
  expect(inList("Queue messages safely")).toBeTruthy();
  expect(inList("Handle reconnect loop")).toBeTruthy();
  expect(inList("Compact history reader")).toBeNull();
  expect(inList("Historical past merge")).toBeNull();

  // A face for each change, whichever stage is open; pointing at a row lights its own.
  const faces = () => [...document.querySelectorAll<HTMLElement>(".changes-ring-face")];
  const faceOf = (title: string) => faces().find((face) => face.title.startsWith(title))!;
  expect(faces()).toHaveLength(6);
  expect(faceOf("Handle reconnect loop").dataset.stopped).toBe("true");
  expect(faceOf("Compact history reader").dataset.dim).toBe("true");
  fireEvent.mouseEnter(inList("Queue messages safely")!.closest(".changes-row")!);
  expect(faceOf("Queue messages safely").dataset.lit).toBe("true");

  // Pressing a stage opens its list.
  fireEvent.click(stages.getByRole("button", { name: "Merged 3" }));
  expect(document.querySelector(".changes-ring-face[data-lit]")).toBeNull();
  expect(inList("Third installed change")).toBeTruthy();
  expect(inList("Queue messages safely")).toBeNull();
  fireEvent.click(stages.getByRole("button", { name: "Merge 0" }));
  expect(screen.getByText("Nothing is here now.")).toBeTruthy();
  fireEvent.click(stages.getByRole("button", { name: "Review 2" }));

  // Made by filters the rings and the list.
  fireEvent.click(within(screen.getByRole("group", { name: "Made by" })).getByRole("button", { name: /Builder/ }));
  expect(inList("Queue messages safely")).toBeNull();
  expect(inList("Handle reconnect loop")).toBeTruthy();
  expect(faces()).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Everyone" }));
  expect(inList("Queue messages safely")).toBeTruthy();

  // Pressing Start opens the first waiting change preview, and Back returns.
  fireEvent.click(screen.getByRole("button", { name: /Start/ }));
  await screen.findByText("queue.ts");
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  await screen.findByText("Queue messages safely", { selector: "b" });
});

it.each(["obsidian-starlight", "deep-sea", "paper"])("%s draws the page itself: every change in its stage, what waits for the person first, and each one opens", async (theme) => {
  const passed = { gateId: "tests", gateName: "Tests", stopped: false, stoppedBy: null, reason: "Waiting for tests", turn: "", passedGateIds: ["review"] };
  const agents = ["b", "c", "d", "e"].map((id) => makeChange(id, { gate: { ...makeChange(id).gate!, turn: "Reader", reason: "Waiting for Reader" } }));
  const { store } = createHarness(() => makeResponse({ merges: [...agents, makeChange("a"), makeChange("f", { gate: passed })] }));
  const opened = vi.fn();
  await wearShipped(theme);
  try {
    render(<ChangesTab store={store} projectId="proj-1" onOpenChange={opened} />);
    expect(await screen.findByRole("heading", { level: 1, name: "6 changes on the way" })).toBeTruthy();
    expect(document.querySelector(".changes-rings")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Change / })[0]!.textContent).toBe("Change a");
    expect(screen.getByText("You review it")).toBeTruthy();
    expect(screen.getByText("Waiting for tests")).toBeTruthy();
    // Only a stage that it has been through is stamped.
    expect(screen.queryAllByText("passed")).toHaveLength(theme === "paper" ? 1 : 0);
    fireEvent.click(screen.getByRole("button", { name: "Change f" }));
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ title: "Change f" }));
    fireEvent.click(screen.getByRole("button", { name: /^History/ }));
    expect(await screen.findByRole("button", { name: "Changes" })).toBeTruthy();
  } finally { await wearShipped(null); }
});

it("coalesces bursts of ref events while a read is in flight into at most one follow-up read", async () => {
  const resolvers: Array<(value: ChangesListResponse) => void> = [];
  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      return new Promise<ChangesListResponse>((resolve) => {
        resolvers.push(resolve);
      });
    }
    return { ok: true };
  });

  const view = render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await waitFor(() => expect(resolvers).toHaveLength(1));

  // Fire 15 ref events while the first read is still in flight (e.g. during a rebase or fetch).
  for (let i = 0; i < 15; i += 1) {
    harness.emit({ projectId: "proj-1", reason: "refs" });
  }
  // Still only 1 read started!
  expect(resolvers).toHaveLength(1);

  // Resolve read #1 -> triggers exactly ONE coalesced follow-up read (#2).
  await act(async () => {
    resolvers[0]!(makeResponse({ merges: [makeChange("1111", { title: "First snapshot" })] }));
  });
  await waitFor(() => expect(resolvers).toHaveLength(2));

  // Resolve read #2 -> no third read is started.
  await act(async () => {
    resolvers[1]!(makeResponse({ merges: [makeChange("2222", { title: "Coalesced snapshot" })] }));
  });
  await screen.findByText("Coalesced snapshot", { selector: "b" });
  expect(harness.invoke.mock.calls.filter(([verb]) => verb === "changes_list")).toHaveLength(2);

  // Unmounting closes lane subscription and calls changes_unwatch.
  view.unmount();
  await waitFor(() => expect(harness.close).toHaveBeenCalledTimes(1));
  expect(harness.invoke).toHaveBeenCalledWith("changes_unwatch", { projectId: "proj-1" });
});

it("offers Refresh button when live watcher is unavailable and hides it when live is true", async () => {
  let readCount = 0;
  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      readCount += 1;
      return makeResponse({
        live: false,
        merges: [makeChange(`100${readCount}`, { title: `Refresh pass ${readCount}` })],
      });
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("Refresh pass 1", { selector: "b" });

  const refreshBtn = screen.getByRole("button", { name: "Refresh" });
  fireEvent.click(refreshBtn);
  await screen.findByText("Refresh pass 2", { selector: "b" });
  expect(readCount).toBe(2);
});

it("navigates to History view with ticket filter, flow rail, pagination, and older branches disclosure", async () => {
  const firstMerge = makeChange("aaaa", {
    title: "Newest merge",
    tickets: [{ itemId: "item-10", ref: "T-10", title: "Alpha task", status: "in_progress" }],
  });
  const secondMerge = makeChange("bbbb", {
    title: "Older merge page two",
    historical: true,
    gate: null,
    tickets: [{ itemId: "item-20", ref: "T-20", title: "Beta task", status: "done" }],
  });
  const staleBranch = makeChange("cccc", {
    kind: "branch",
    changeKey: "repo-1:branch:stale-work",
    branch: "stale-work",
    merged: false,
    historical: true,
    gate: null,
    title: "Stale earlier branch",
    makers: ["?"],
    agents: [],
    tickets: [],
  });

  const harness = createHarness((verb, args) => {
    if (verb === "changes_list") {
      if (args.includeOlderBranches) {
        return makeResponse({
          merges: [firstMerge],
          olderBranchesCount: 1,
          olderBranches: [staleBranch],
        });
      }
      if (args.mergesCursor) {
        return makeResponse({
          merges: [secondMerge],
          olderBranchesCount: 1,
        });
      }
      return makeResponse({
        merges: [firstMerge],
        mergesNextCursor: "1700000000000|aaaa",
        olderBranchesCount: 1,
      });
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("Newest merge", { selector: "b" });

  // Older branches stay collapsed with their count until their tile is pressed.
  expect(screen.getByText("Older branches")).toBeTruthy();
  expect(screen.queryByText("Stale earlier branch", { selector: "b" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Older branches/ }));
  await screen.findByText("Stale earlier branch", { selector: "b" });

  fireEvent.click(screen.getByRole("button", { name: /^History/ }));
  await screen.findByText("Every ticket");
  expect(document.querySelector(".changes-flow-svg")).toBeTruthy();

  // Page more merges.
  fireEvent.click(screen.getByRole("button", { name: "Show more merges" }));
  await screen.findByText("Older merge page two", { selector: "b" });

  // Filter by ticket in the Every ticket dropdown.
  fireEvent.click(screen.getByRole("button", { name: "Every ticket" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("button", { name: /T-10/ }));
  const rows = [...document.querySelectorAll(".changes-flow-row")];
  expect(rows[0]!.classList.contains("is-off")).toBe(false);
  expect(rows[1]!.classList.contains("is-off")).toBe(true);

  // Clear ticket filter.
  fireEvent.click(screen.getByRole("button", { name: "Clear ticket filter" }));
  expect([...document.querySelectorAll(".changes-flow-row.is-off")]).toHaveLength(0);
});

it("keeps in-progress branches folded out of Review and shows No reviewer yet when nobody is asked", async () => {
  const unreviewed = makeChange("1111", {
    title: "Merge without reviewer",
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: false,
      stoppedBy: null,
      reason: "No reviewer yet",
      turn: "",
      passedGateIds: [],
    },
  });
  const wipBranch = makeChange("2222", {
    kind: "branch",
    changeKey: "repo-1:branch:active-work",
    branch: "active-work",
    merged: false,
    inProgress: true,
    gate: null,
    title: "Ongoing branch work",
  } as Partial<ChangeSummary>);

  const harness = createHarness((verb) =>
    verb === "changes_list"
      ? makeResponse({ merges: [unreviewed], branches: [wipBranch], totalBranches: 1 })
      : { ok: true },
  );

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByRole("heading", { name: "1 change on the way" });
  expect(screen.getByText("No reviewer yet")).toBeTruthy();
  expect(screen.queryByText("Your turn")).toBeNull();
  // In-progress branch sits behind its own tile, not in Review.
  expect(screen.getByText("In progress")).toBeTruthy();
  expect(screen.queryByText("Ongoing branch work", { selector: "b" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^In progress/ }));
  expect(screen.getByText("Ongoing branch work", { selector: "b" })).toBeTruthy();
});

it("preserves already-loaded extra pages across a live refresh when the first page overlaps", async () => {
  const m1 = makeChange("aaaa", { title: "Merge one", endedAt: NOW - 10_000 });
  const m2 = makeChange("bbbb", { title: "Merge two", endedAt: NOW - 20_000 });
  const m3 = makeChange("cccc", { title: "Merge three from page two", endedAt: NOW - 30_000 });
  let reads = 0;

  const harness = createHarness((verb, args) => {
    if (verb === "changes_list") {
      if (args.mergesCursor) {
        return makeResponse({ merges: [m3] });
      }
      reads += 1;
      return makeResponse({
        merges: reads === 1 ? [m2] : [m1, m2],
        mergesNextCursor: "1700000000000|bbbb",
      });
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("Merge two", { selector: "b" });
  fireEvent.click(screen.getByRole("button", { name: /^History/ }));
  fireEvent.click(screen.getByRole("button", { name: "Show more merges" }));
  await screen.findByText("Merge three from page two", { selector: "b" });

  // Live ref event refreshes page 1: new merge arrives AND page 2 stays intact!
  harness.emit({ projectId: "proj-1", reason: "refs" });
  await screen.findByText("Merge one", { selector: "b" });
  expect(screen.getByText("Merge three from page two", { selector: "b" })).toBeTruthy();
});

it("does not leak a second lane subscription when resubscribed before unmount microtask runs", async () => {
  const harness = createHarness((verb) => (verb === "changes_list" ? makeResponse() : { ok: true }));
  const unsub1 = harness.store.subscribe("proj-1", () => {});
  unsub1();
  // Resubscribe synchronously before queueMicrotask fires.
  const unsub2 = harness.store.subscribe("proj-1", () => {});
  await Promise.resolve();
  await Promise.resolve();
  expect(harness.subscribe).toHaveBeenCalledTimes(1);
  unsub2();
  await waitFor(() => expect(harness.close).toHaveBeenCalledTimes(1));
});

it("does not re-read change detail on list refresh and drops stale detail immediately when switching changes", async () => {
  const first = makeChange("aaaa", { title: "First change" });
  const second = makeChange("bbbb", { title: "Second change" });
  let detailCalls = 0;
  const secondDeferred: { resolve?: (value: unknown) => void } = {};

  const harness = createHarness((verb, args) => {
    if (verb === "changes_list") {
      return makeResponse({ merges: [{ ...first }, { ...second }] });
    }
    if (verb === "change_detail") {
      detailCalls += 1;
      if (args.oid === first.oid) {
        return {
          ...first,
          files: [{ path: "src/first.ts", name: "first.ts", directory: "src", oldPath: null, additions: 5, deletions: 1, binary: false, isTest: false }],
          filesTruncated: false,
          children: [],
          gates: DEFAULT_GATES,
        };
      }
      return new Promise((resolve) => {
        secondDeferred.resolve = resolve;
      });
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("First change", { selector: "b" });
  fireEvent.click(screen.getByRole("button", { name: /First change/ }));
  await screen.findByText("first.ts");
  expect(detailCalls).toBe(1);

  // A background list refresh must NOT re-fetch change_detail for the same change.
  await act(async () => {
    await harness.store.refresh("proj-1");
  });
  expect(detailCalls).toBe(1);

  // Returning and opening the second change drops src/first.ts immediately while second loads.
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  await screen.findByText("Second change", { selector: "b" });
  fireEvent.click(screen.getByRole("button", { name: /Second change/ }));
  expect(screen.queryByText("first.ts")).toBeNull();
  secondDeferred.resolve?.({
    ...second,
    files: [{ path: "src/second.ts", name: "second.ts", directory: "src", oldPath: null, additions: 2, deletions: 0, binary: false, isTest: false }],
    filesTruncated: false,
    children: [],
    gates: DEFAULT_GATES,
  });
  await screen.findByText("second.ts");
});

it("handles Escape only when focus is inside the Changes tab and avoids nesting buttons inside buttons", async () => {
  const item = makeChange("aaaa", { title: "Focused change" });
  const harness = createHarness((verb) => {
    if (verb === "changes_list") return makeResponse({ merges: [item] });
    if (verb === "change_detail") {
      return { ...item, files: [], filesTruncated: false, children: [], gates: DEFAULT_GATES };
    }
    return { ok: true };
  });

  render(
    <div>
      <input aria-label="Chat beside changes" />
      <ChangesTab store={harness.store} projectId="proj-1" />
    </div>,
  );
  await screen.findByText("Focused change", { selector: "b" });

  // Ticket chip must not sit inside an outer <button>.
  const chip = screen.getByText("T-10").closest("button, [role='button']");
  expect(chip).toBeTruthy();
  expect(chip!.parentElement?.closest("button")).toBeNull();

  // Open History view.
  fireEvent.click(screen.getByRole("button", { name: /^History/ }));
  await screen.findByText("Every ticket");

  // Pressing Escape in an external input beside the tab must NOT leave History.
  const outside = screen.getByLabelText("Chat beside changes");
  outside.focus();
  fireEvent.keyDown(outside, { key: "Escape" });
  expect(screen.getByText("Every ticket")).toBeTruthy();

  // Pressing Escape when focus is inside the Changes tab returns to Gates.
  const insideBtn = screen.getByRole("button", { name: "Every ticket" });
  insideBtn.focus();
  fireEvent.keyDown(insideBtn, { key: "Escape" });
  await screen.findByText(/1 change/i);

  // Opening a change keeps focus inside the tab so Escape closes the preview immediately.
  fireEvent.click(screen.getByRole("button", { name: /Focused change/ }));
  await screen.findByRole("heading", { name: "Focused change" });
  expect(document.activeElement?.closest(".changes-tab")).toBeTruthy();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await screen.findByText(/1 change/i);
});

it("useChangeDetail ignores same-change object clones and drops stale detail immediately when switching", async () => {
  const first = makeChange("aaaa", { title: "First change" });
  const second = makeChange("bbbb", { title: "Second change" });
  let detailCalls = 0;
  const secondDeferred: { resolve?: (value: unknown) => void } = {};

  const harness = createHarness((verb, args) => {
    if (verb === "change_detail") {
      detailCalls += 1;
      if (args.oid === first.oid) {
        return {
          ...first,
          files: [{ path: "src/first.ts", name: "first.ts", directory: "src", oldPath: null, additions: 3, deletions: 1, binary: false, isTest: false }],
          filesTruncated: false,
          children: [],
          gates: DEFAULT_GATES,
        };
      }
      return new Promise((resolve) => {
        secondDeferred.resolve = resolve;
      });
    }
    return { ok: true };
  });

  function Probe({ target }: { target: ChangeSummary | null }) {
    const { detail, loading } = useChangeDetail(harness.store, "proj-1", target);
    return (
      <div>
        <span data-testid="loading">{loading ? "yes" : "no"}</span>
        <span data-testid="file">{detail?.files[0]?.path ?? "none"}</span>
      </div>
    );
  }

  const { rerender } = render(<Probe target={first} />);
  await waitFor(() => expect(screen.getByTestId("file").textContent).toBe("src/first.ts"));
  expect(detailCalls).toBe(1);

  // Rerendering with a fresh object clone of the same changeKey + oid must NOT re-fetch.
  rerender(<Probe target={{ ...first }} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(detailCalls).toBe(1);

  // Switching directly to a different change drops first's detail immediately before second resolves.
  rerender(<Probe target={second} />);
  expect(screen.getByTestId("file").textContent).toBe("none");
  expect(screen.getByTestId("loading").textContent).toBe("yes");

  await act(async () => {
    secondDeferred.resolve?.({
      ...second,
      files: [{ path: "src/second.ts", name: "second.ts", directory: "src", oldPath: null, additions: 1, deletions: 0, binary: false, isTest: false }],
      filesTruncated: false,
      children: [],
      gates: DEFAULT_GATES,
    });
  });
  await waitFor(() => expect(screen.getByTestId("file").textContent).toBe("src/second.ts"));
});

it("maps in_review tickets to review tone, shows true totalMerges in History, and counts only operator turns for the tab badge", async () => {
  expect(ticketTone("in_review")).toBe("review");
  expect(ticketTone("done")).toBe("done");
  expect(ticketTone("in_progress")).toBe("active");
  expect(ticketTone("todo")).toBe("idle");

  const forOperator = makeChange("1111", {
    title: "Needs operator review",
    tickets: [{ itemId: "item-1", ref: "T-1", title: "Review item", status: "in_review" }],
    agents: [{ id: "a_maker", name: "Maker", avatarSeed: "custom-maker-seed" }],
  });
  const forAgent = makeChange("2222", {
    title: "Needs peer review",
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: false,
      stoppedBy: null,
      reason: "Waiting for Reviewer",
      turn: "Reviewer",
      turnAvatarSeed: "custom-reviewer-seed",
      passedGateIds: [],
    },
  });
  const noReviewer = makeChange("3333", {
    title: "Unassigned review",
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: false,
      stoppedBy: null,
      reason: "No reviewer yet",
      turn: "",
      passedGateIds: [],
    },
  });

  const harness = createHarness((verb) =>
    verb === "changes_list"
      ? makeResponse({
          merges: [forOperator, forAgent, noReviewer],
          totalMerges: 136,
        })
      : { ok: true },
  );

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("Needs operator review", { selector: "b" });

  // Tab badge counts ONLY changes waiting for the operator (1, not 3).
  expect(harness.store.getWaitingForYouCount("proj-1")).toBe(1);

  // The ticket is the chip Lens has everywhere, not a label of its own.
  expect(screen.getByText("T-1").closest(".lens-ref-link")).toBeTruthy();

  // History heading shows true totalMerges (136), never the loaded slice length (3).
  fireEvent.click(screen.getByRole("button", { name: /^History/ }));
  await screen.findByRole("heading", { name: "136 merges" });
});

it("ties in-flight read state to channel generation so a late predecessor does not clear the active generation", async () => {
  const resolvers: Array<(value: ChangesListResponse) => void> = [];
  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      return new Promise<ChangesListResponse>((resolve) => {
        resolvers.push(resolve);
      });
    }
    return { ok: true };
  });

  // Generation 1 starts a read and stops before it finishes.
  const unsub1 = harness.store.subscribe("proj-1", () => {});
  await waitFor(() => expect(resolvers).toHaveLength(1));
  unsub1();
  await Promise.resolve();
  await Promise.resolve();

  // Generation 2 starts a fresh read while generation 1 is still pending.
  const unsub2 = harness.store.subscribe("proj-1", () => {});
  await waitFor(() => expect(resolvers).toHaveLength(2));

  // Generation 1 settles late — must NOT clear generation 2's in-flight flag.
  await act(async () => {
    resolvers[0]!(makeResponse({ merges: [makeChange("aaaa", { title: "Stale gen 1" })] }));
  });

  // Ref events during generation 2 still coalesce instead of starting a concurrent read.
  harness.emit({ projectId: "proj-1", reason: "refs" });
  harness.emit({ projectId: "proj-1", reason: "refs" });
  expect(resolvers).toHaveLength(2);

  // Resolving generation 2 triggers the single coalesced follow-up (#3).
  await act(async () => {
    resolvers[1]!(makeResponse({ merges: [makeChange("bbbb", { title: "Fresh gen 2" })] }));
  });
  await waitFor(() => expect(resolvers).toHaveLength(3));

  await act(async () => {
    resolvers[2]!(makeResponse({ merges: [makeChange("cccc", { title: "After coalesce" })] }));
  });
  expect(harness.store.getSnapshot("proj-1").merges[0]?.title).toBe("After coalesce");
  unsub2();
});

it("shows Waits for your answer for open Needs you questions, build run summary, and parses change URIs", async () => {
  const waiting = makeChange("5555", {
    title: "Needs operator answer",
    builds: [
      {
        id: "b1",
        key: "run-1",
        label: "unit-tests",
        state: "passed",
        startedAt: NOW - 30_000,
        finishedAt: NOW - 10_000,
        durationS: 20,
      },
    ],
    needsYou: [
      {
        id: "ny_1",
        type: "action",
        reason: "Try on phone",
        detail: "Check latency on cellular.",
        agentId: "a_s_rev",
        agentName: "Peer",
        link: "lens://project/proj-1/change/repo-1/merge/5555",
        createdAt: NOW - 5_000,
      },
    ],
    gate: {
      gateId: "review",
      gateName: "Review",
      stopped: false,
      stoppedBy: null,
      reason: "Waits for your answer",
      turn: "You",
      waitingForAnswer: true,
      passedGateIds: [],
    },
  });

  const harness = createHarness((verb) =>
    verb === "changes_list" ? makeResponse({ merges: [waiting] }) : { ok: true },
  );

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText("Needs operator answer", { selector: "b" });
  expect(screen.getAllByText("Waits for your answer").length).toBeGreaterThanOrEqual(1);
  // What the builds say stands in History, where a row has the room for it.
  fireEvent.click(screen.getByRole("button", { name: /^History/ }));
  expect(screen.getByText("1 build passed")).toBeTruthy();

  const uri = formatChangeUri("proj-1", "repo-1", "branch", "feat/sample-work");
  expect(uri).toBe("lens://project/proj-1/change/repo-1/branch/feat/sample-work");
  expect(parseChangeUri(uri)).toEqual({
    projectId: "proj-1",
    repoId: "repo-1",
    kind: "branch",
    target: "feat/sample-work",
    changeKey: "repo-1:branch:feat/sample-work",
  });
  expect(parseChangeUri("lens://project/proj-1/change/repo-1/branch/../escape")).toBeNull();
});

it("shows a quiet checking-if-merged status while a branch merge check is pending and clears it on refresh", async () => {
  let pending = true;
  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      return makeResponse({
        branches: [
          makeChange("8888", {
            kind: "branch",
            changeKey: "repo-1:branch:feat/check-status",
            branch: "feat/check-status",
            merged: false,
            mergeCheckStatus: pending ? "pending" : null,
            title: "Pending merge check",
            gate: {
              gateId: "review",
              gateName: "Review",
              stopped: false,
              stoppedBy: null,
              reason: "Nobody has reviewed it yet",
              turn: "You",
              passedGateIds: [],
            },
          }),
        ],
        totalBranches: 1,
      });
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByText(/Nobody has reviewed it yet · checking if merged/);

  pending = false;
  harness.emit({ kind: "repo_refresh", projectId: "proj-1", repo: "/tmp/repo" });
  await waitFor(() => {
    expect(screen.queryByText(/checking if merged/)).toBeNull();
  });
  expect(screen.getByText("Nobody has reviewed it yet")).toBeTruthy();
});

it("lets the user pick a target branch, walk through by importance and tags, tick, leave one out, merge, undo, and view verified PM words", async () => {
  const readyNightly = [
    makeChange("aaaa111", {
      kind: "branch",
      changeKey: "repo-1:branch:feat/critical-fix",
      branch: "feat/critical-fix",
      merged: false,
      title: "Critical storage fix",
      importance: "critical",
      tag: "critical",
      tags: ["Storage"],
      summary: "Fixes crash on reopen.",
      before: "Crashed on reopen.",
      now: "Reopens cleanly.",
      verdicts: [
        {
          actorId: "a_rev",
          actorName: "Reviewer",
          verdict: "pass",
          reason: "Verified",
          commentId: null,
          commentCount: 0,
          updatedAt: NOW - 10_000,
        },
      ],
      gate: {
        gateId: "install",
        gateName: "Merge",
        stopped: false,
        stoppedBy: null,
        reason: "Ready to go in",
        turn: "",
        passedGateIds: ["review", "tests"],
      },
    }),
    makeChange("bbbb222", {
      kind: "branch",
      changeKey: "repo-1:branch:feat/ui-polish",
      branch: "feat/ui-polish",
      merged: false,
      title: "Calm button spacing",
      importance: "normal",
      tag: "normal",
      tags: ["UI"],
      summary: "Tightens button alignment.",
      verdicts: [
        {
          actorId: "a_rev",
          actorName: "Reviewer",
          verdict: "pass",
          reason: "Verified",
          commentId: null,
          commentCount: 0,
          updatedAt: NOW - 5_000,
        },
      ],
      gate: {
        gateId: "install",
        gateName: "Merge",
        stopped: false,
        stoppedBy: null,
        reason: "Ready to go in",
        turn: "",
        passedGateIds: ["review", "tests"],
      },
    }),
  ];
  const mergedMain = [
    makeChange("cccc333", {
      kind: "merge",
      changeKey: "repo-1:merge:cccc333",
      merged: true,
      title: "PM approved release change",
      importance: "normal",
      tag: "normal",
      tags: ["Release"],
      mergeApproval: {
        kind: "approved_via_agent",
        label: "Approved by you through Coordinator, no further review",
        batchId: "batch-main-1",
        repoId: "repo-1",
        targetBranch: "main",
        mergeOid: "cccc333",
        actorName: "Coordinator",
        createdAt: NOW - 1_000,
        proof: {
          messageId: "m_proof_1",
          text: "approve everything",
          sender: "You",
          recipient: "Coordinator",
          at: NOW - 2_000,
        },
      },
    }),
  ];

  let mergedNightly = false;
  const mergeCalls: Array<Record<string, unknown>> = [];
  const undoCalls: Array<Record<string, unknown>> = [];

  const queueFor = (branch: string) => {
    if (branch === "main") {
      return {
        projectId: "proj-1",
        repoId: "repo-1",
        repoLabel: "demo",
        targetBranch: "main",
        targetOid: "mainoid1111",
        targetBranches: [
          { name: "nightly", oid: "nightoid111", readyCount: mergedNightly ? 0 : 2 },
          { name: "main", oid: "mainoid1111", readyCount: 0 },
        ],
        ready: [],
        recentBatches: [
          {
            batchId: "batch-main-1",
            projectId: "proj-1",
            repoId: "repo-1",
            targetBranch: "main",
            beforeOid: "mainoid0000",
            afterOid: "mainoid1111",
            mode: "agent_approve_all",
            actorName: "Coordinator",
            changeKeys: ["repo-1:branch:feat/release"],
            checkedKeys: [],
            mergeCommitOids: { "repo-1:branch:feat/release": "cccc333" },
            createdAt: NOW - 1_000,
            undoneAt: null,
            canUndo: true,
            proof: mergedMain[0]!.mergeApproval!.proof,
          },
        ],
        recentMerged: mergedMain,
      };
    }
    return {
      projectId: "proj-1",
      repoId: "repo-1",
      repoLabel: "demo",
      targetBranch: "nightly",
      targetOid: mergedNightly ? "nightoid222" : "nightoid111",
      targetBranches: [
        { name: "nightly", oid: mergedNightly ? "nightoid222" : "nightoid111", readyCount: mergedNightly ? 0 : 2 },
        { name: "main", oid: "mainoid1111", readyCount: 0 },
      ],
      ready: mergedNightly ? [] : readyNightly,
      recentBatches: mergedNightly
        ? [
            {
              batchId: "batch-nightly-1",
              projectId: "proj-1",
              repoId: "repo-1",
              targetBranch: "nightly",
              beforeOid: "nightoid111",
              afterOid: "nightoid222",
              mode: "walkthrough",
              actorName: "You",
              changeKeys: ["repo-1:branch:feat/critical-fix"],
              checkedKeys: ["repo-1:branch:feat/critical-fix"],
              mergeCommitOids: { "repo-1:branch:feat/critical-fix": "dddd444" },
              createdAt: NOW,
              undoneAt: null,
              canUndo: true,
              proof: null,
            },
          ]
        : [],
      recentMerged: mergedNightly
        ? [
            makeChange("dddd444", {
              kind: "merge",
              changeKey: "repo-1:merge:dddd444",
              merged: true,
              title: "Critical storage fix",
              importance: "critical",
              tag: "critical",
              tags: ["Storage"],
              mergeApproval: {
                kind: "checked_by_you",
                label: "Checked by you",
                batchId: "batch-nightly-1",
                repoId: "repo-1",
                targetBranch: "nightly",
                mergeOid: "dddd444",
                actorName: "You",
                createdAt: NOW,
                proof: null,
              },
            }),
          ]
        : [],
    };
  };

  const harness = createHarness((verb, args) => {
    if (verb === "changes_list") {
      return makeResponse({ branches: mergedNightly ? [] : readyNightly, totalBranches: mergedNightly ? 0 : 2 });
    }
    if (verb === "changes_merge_queue") {
      const requested = String((args as { targetBranch?: string } | undefined)?.targetBranch || "nightly");
      return queueFor(requested);
    }
    if (verb === "changes_merge") {
      mergeCalls.push((args ?? {}) as Record<string, unknown>);
      mergedNightly = true;
      return {
        status: "merged",
        targetBranch: "nightly",
        mergedCount: 1,
        batch: queueFor("nightly").recentBatches[0],
        queue: queueFor("nightly"),
      };
    }
    if (verb === "changes_merge_undo") {
      undoCalls.push((args ?? {}) as Record<string, unknown>);
      mergedNightly = false;
      return {
        status: "undone",
        targetBranch: "nightly",
        queue: queueFor("nightly"),
      };
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByRole("heading", { name: "2 changes ready to merge" });
  expect(screen.getByRole("button", { name: "Approve all" })).toBeTruthy();

  // Open the Merge walkthrough.
  fireEvent.click(screen.getByRole("button", { name: /Go through them/ }));
  await screen.findByRole("heading", { name: "2 changes ready" });

  // Filter by Critical tag chip narrows list to the critical change.
  const filterGroup = screen.getByRole("group", { name: "Show only" });
  const criticalChip = within(filterGroup).getByRole("button", { name: /Critical/ });
  fireEvent.click(criticalChip);
  expect(screen.getByText("Critical storage fix")).toBeTruthy();
  expect(screen.queryByText("Calm button spacing")).toBeNull();
  fireEvent.click(criticalChip);
  expect(screen.getByText("Calm button spacing")).toBeTruthy();

  // Tick the critical change and leave out the normal change.
  fireEvent.click(screen.getByRole("button", { name: "Checked: Critical storage fix" }));
  fireEvent.click(screen.getByText("Calm button spacing").closest("button")!);
  fireEvent.click(screen.getByRole("button", { name: "Leave it out" }));

  expect(screen.getByText(/1 checked by you/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Merge 1 into nightly" }));

  await waitFor(() => expect(mergeCalls).toHaveLength(1));
  expect(mergeCalls[0]?.targetBranch).toBe("nightly");
  expect(mergeCalls[0]?.expectedTargetOid).toBe("nightoid111");
  expect(mergeCalls[0]?.changeKeys).toEqual(["repo-1:branch:feat/critical-fix"]);
  expect(mergeCalls[0]?.expectedHeadOids).toEqual({
    "repo-1:branch:feat/critical-fix": readyNightly[0]!.oid,
  });
  expect(mergeCalls[0]?.checkedKeys).toEqual(["repo-1:branch:feat/critical-fix"]);

  await screen.findByText("Checked by you.");
  expect(screen.getByRole("button", { name: /Undo merge/ })).toBeTruthy();

  // Switch target branch to main and expand "Your words" proof on the PM-approved change.
  fireEvent.click(screen.getByRole("button", { name: /into nightly/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /main/ }));
  await screen.findByText("Approved by you through Coordinator, no further review.");
  fireEvent.click(screen.getByRole("button", { name: "Your words" }));
  expect(screen.getByText(/“approve everything”/)).toBeTruthy();

  // Switch back to nightly and undo the merge.
  fireEvent.click(screen.getByRole("button", { name: /into main/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /nightly/ }));
  await screen.findByRole("button", { name: /Undo merge/ });
  fireEvent.click(screen.getByRole("button", { name: /Undo merge/ }));
  await waitFor(() => expect(undoCalls).toHaveLength(1));
  expect(undoCalls[0]?.batchId).toBe("batch-nightly-1");
  await screen.findByRole("heading", { name: "2 changes ready" });
});

it("pins Approve all to displayed keys and OIDs, clears checked marks on head or target move, and disables stale actions during pending or failed branch switches", async () => {
  let changeOid = "aaaa111";
  let targetOid = "nightoid111";
  const mergeCalls: Array<Record<string, unknown>> = [];
  let pendingMain: { resolve?: (v: unknown) => void; reject?: (err: unknown) => void } | null = null;
  let mainCalls = 0;

  const currentChange = () =>
    makeChange(changeOid, {
      kind: "branch",
      changeKey: "repo-1:branch:feat/pinned-work",
      branch: "feat/pinned-work",
      branchTipOid: changeOid,
      merged: false,
      title: "Pinned merge item",
      importance: "normal",
      tag: "normal",
      tags: ["Core"],
      gate: {
        gateId: "install",
        gateName: "Merge",
        stopped: false,
        stoppedBy: null,
        reason: "Ready to go in",
        turn: "",
        passedGateIds: ["review", "tests"],
      },
    });

  const nightlyQueue = () => ({
    projectId: "proj-1",
    repoId: "repo-1",
    repoLabel: "demo",
    targetBranch: "nightly",
    targetOid,
    targetBranches: [
      { name: "nightly", oid: targetOid, readyCount: 1 },
      { name: "main", oid: "mainoid1111", readyCount: 1 },
    ],
    ready: [currentChange()],
    recentBatches: [],
    recentMerged: [],
  });

  const mainQueue = () => ({
    projectId: "proj-1",
    repoId: "repo-1",
    repoLabel: "demo",
    targetBranch: "main",
    targetOid: "mainoid1111",
    targetBranches: [
      { name: "nightly", oid: targetOid, readyCount: 1 },
      { name: "main", oid: "mainoid1111", readyCount: 1 },
    ],
    ready: [currentChange()],
    recentBatches: [],
    recentMerged: [],
  });

  const harness = createHarness((verb, args) => {
    if (verb === "changes_list") {
      return makeResponse({ branches: [currentChange()], totalBranches: 1 });
    }
    if (verb === "changes_merge_queue") {
      const requested = String((args as { targetBranch?: string } | undefined)?.targetBranch || "nightly");
      if (requested === "main") {
        mainCalls += 1;
        if (mainCalls === 1) {
          return new Promise((resolve, reject) => {
            pendingMain = { resolve, reject };
          });
        }
        return mainQueue();
      }
      return nightlyQueue();
    }
    if (verb === "changes_merge") {
      mergeCalls.push((args ?? {}) as Record<string, unknown>);
      return {
        status: "merged",
        targetBranch: String((args as { targetBranch?: string } | undefined)?.targetBranch || "nightly"),
        mergedCount: 1,
        queue: nightlyQueue(),
      };
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByRole("heading", { name: "1 change ready to merge" });

  // Approve all from Gates sends exact changeKeys, expectedTargetOid, and expectedHeadOids.
  fireEvent.click(screen.getByRole("button", { name: "Approve all" }));
  await waitFor(() => expect(mergeCalls).toHaveLength(1));
  expect(mergeCalls[0]?.mode).toBe("approve_all");
  expect(mergeCalls[0]?.expectedTargetOid).toBe("nightoid111");
  expect(mergeCalls[0]?.changeKeys).toEqual(["repo-1:branch:feat/pinned-work"]);
  expect(mergeCalls[0]?.expectedHeadOids).toEqual({ "repo-1:branch:feat/pinned-work": "aaaa111" });

  // Enter Merge walkthrough and tick "I checked this" at H1 (aaaa111).
  fireEvent.click(screen.getByRole("button", { name: /Go through them/ }));
  await screen.findByRole("heading", { name: "1 change ready" });
  const checkBtn = screen.getByRole("button", { name: "Checked: Pinned merge item" });
  fireEvent.click(checkBtn);
  expect(checkBtn.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText(/1 checked by you/)).toBeTruthy();

  // Refresh with the same branch pushed to H2 (bbbb222): checked mark clears automatically!
  changeOid = "bbbb222";
  harness.emit({ projectId: "proj-1", reason: "refs" });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Checked: Pinned merge item" }).getAttribute("aria-pressed")).toBe("false");
  });

  // Tick again at H2, then refresh with targetOid moved: checked mark clears automatically!
  fireEvent.click(screen.getByRole("button", { name: "Checked: Pinned merge item" }));
  expect(screen.getByRole("button", { name: "Checked: Pinned merge item" }).getAttribute("aria-pressed")).toBe("true");
  targetOid = "nightoid222";
  harness.emit({ projectId: "proj-1", reason: "refs" });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "Checked: Pinned merge item" }).getAttribute("aria-pressed")).toBe("false");
  });

  // Switch to main while the queue request is pending: stale nightly items and actions are withheld!
  fireEvent.click(screen.getByRole("button", { name: /^into nightly$/ }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: /main/ }));
  await waitFor(() => expect(pendingMain).not.toBeNull());
  expect(screen.getByRole("heading", { name: "Reading main…" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Merge 1 into/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Leave it out" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Checked: Pinned merge item" })).toBeNull();

  // Reject the main queue read: error alert + Try again appear, and stale nightly actions stay withheld.
  await act(async () => {
    pendingMain?.reject?.(new Error("Could not read branch queue"));
  });
  await screen.findByText(/Could not read branch queue/);
  expect(screen.getByRole("heading", { name: "Could not read main" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Merge 1 into/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Leave it out" })).toBeNull();

  // Pressing Try again loads main cleanly and shows actions targeting main.
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => {
    expect((screen.getByRole("button", { name: "Merge 1 into main" }) as HTMLButtonElement).disabled).toBe(false);
  });
  expect(screen.queryByText(/Could not read branch queue/)).toBeNull();
});

it("keeps Merge open and returns trigger focus on Escape in TargetBranchPicker, and dismisses the History ticket menu on outside click or Escape", async () => {
  const readyItem = makeChange("b1", {
    kind: "branch",
    changeKey: "repo-1:branch:feat/keyboard-menus",
    branch: "feat/keyboard-menus",
    merged: false,
    title: "Keyboard menu coverage",
    tickets: [
      { itemId: "item-11", ref: "REF-11", title: "First item", status: "in_progress" },
      { itemId: "item-12", ref: "REF-12", title: "Second item", status: "in_review" },
    ],
    gate: {
      gateId: "install",
      gateName: "Merge",
      stopped: false,
      stoppedBy: null,
      reason: "Ready to merge",
      turn: "",
      passedGateIds: ["review", "tests"],
    },
  });
  const harness = createHarness((verb) => {
    if (verb === "changes_list") {
      return makeResponse({ branches: [readyItem], totalBranches: 1 });
    }
    if (verb === "changes_merge_queue") {
      return {
        projectId: "proj-1",
        repoId: "repo-1",
        repoLabel: "demo",
        targetBranch: "nightly",
        targetOid: "nightoid111",
        targetBranches: [
          { name: "nightly", oid: "nightoid111", readyCount: 1 },
          { name: "main", oid: "mainoid111", readyCount: 0 },
        ],
        ready: [readyItem],
        recentBatches: [],
        recentMerged: [],
      };
    }
    return { ok: true };
  });

  render(<ChangesTab store={harness.store} projectId="proj-1" />);
  await screen.findByRole("heading", { name: "1 change ready to merge" });

  // Open Merge walkthrough, open branch picker, arrow to an option, and press Escape.
  fireEvent.click(screen.getByRole("button", { name: /Go through them/ }));
  await screen.findByRole("heading", { name: "1 change ready" });
  const branchBtn = screen.getByRole("button", { name: /^into nightly$/ });
  branchBtn.focus();
  fireEvent.click(branchBtn);
  const branchMenu = screen.getByRole("menu", { name: "Merge into" });
  fireEvent.keyDown(branchBtn, { key: "ArrowDown" });
  expect(document.activeElement).toBe(within(branchMenu).getAllByRole("menuitemradio")[0]);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });

  // Branch menu closes, focus returns to its trigger, and Merge stays open.
  expect(screen.queryByRole("menu", { name: "Merge into" })).toBeNull();
  expect(document.activeElement).toBe(branchBtn);
  expect(screen.getByRole("heading", { name: "1 change ready" })).toBeTruthy();

  // Navigate back to Gates, then into History, and test ticket filter outside-click + Escape.
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  await screen.findByRole("heading", { name: "1 change ready to merge" });
  fireEvent.click(screen.getByRole("button", { name: /All changes/ }));
  await screen.findByRole("heading", { name: /1 open branch/ });

  const ticketBtn = screen.getByRole("button", { name: /Every ticket/ });
  fireEvent.click(ticketBtn);
  expect(screen.getByRole("menu", { name: "Filter by ticket" })).toBeTruthy();

  // Clicking outside dismisses the ticket menu.
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu", { name: "Filter by ticket" })).toBeNull();

  // Reopen, arrow to first ticket item, press Escape: closes menu, keeps History open, returns focus.
  ticketBtn.focus();
  fireEvent.click(ticketBtn);
  const ticketMenu = screen.getByRole("menu", { name: "Filter by ticket" });
  fireEvent.keyDown(ticketBtn, { key: "ArrowDown" });
  expect(document.activeElement).toBe(within(ticketMenu).getAllByRole("menuitem")[0]);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("menu", { name: "Filter by ticket" })).toBeNull();
  expect(document.activeElement).toBe(ticketBtn);
  expect(screen.getByRole("heading", { name: /1 open branch/ })).toBeTruthy();
});
