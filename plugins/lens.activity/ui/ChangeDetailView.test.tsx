// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  CommentEntryView,
  CommentSubjectInput,
  CommentThreadView,
  CommentsChange,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { WholeScreenLeftTarget, WholeScreenOwnerContext, WholeScreenSlotsProvider, useSurfaceLeftTabs } from "@/ui/workbench/wholeScreen";
const openTaskTab = vi.hoisted(() => vi.fn());
const layoutPort = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/plugin/taskDiscussionSideOpen", async (original) => ({ ...await original<object>(), openTaskTab }));
vi.mock("@/stores/workbench/layout", async (original) => ({ ...await original<object>(), useLayoutPortOptional: () => layoutPort.current, useLayoutOnPress: () => layoutPort.current }));

import { ChangeDetailView } from "./ChangeDetailView";
import { ChangeDiffView } from "./ChangeDiffView";
import {
  resetChangeDiffBridgeForTests,
  setDiffBridgeChannelFactoryForTests,
  type DiffBridgeChannel,
} from "./changeDiffBridge";
import {
  createChangesStore,
  type ChangeDetail,
  type ChangeDiffResponse,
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

function makeChildMerge(oid: string, title: string): ChangeSummary {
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
    subject: title,
    body: "",
    title,
    startedAt: NOW - 180_000,
    endedAt: NOW - 120_000,
    filesCount: 1,
    additions: 6,
    deletions: 2,
    agents: [{ id: "a_helper", name: "Helper", avatarSeed: "helper-seed" }],
    makers: ["Helper"],
    tickets: [],
    explained: true,
    explanation: `Summary for ${title}.`,
    before: null,
    now: null,
    implications: {},
    steps: [],
    proofs: [],
    tag: "normal",
    tagReason: null,
    writtenBy: "a_helper",
    writtenByName: "Helper",
    verdicts: [],
    builds: [],
    gate: null,
  };
}

function makeDetail(oid: string, overrides: Partial<ChangeDetail> = {}): ChangeDetail {
  return {
    kind: "merge",
    changeKey: `repo-1:merge:${oid}`,
    repoId: "repo-1",
    repoLabel: "lens",
    repoPath: "/workspace/lens",
    oid,
    shortOid: oid.slice(0, 9),
    baseOid: "0".repeat(40),
    headOid: oid,
    branchTipOid: oid,
    branch: null,
    merged: true,
    historical: false,
    subject: "Queue messages safely",
    body: "",
    title: "Queue messages safely",
    startedAt: NOW - 300_000,
    endedAt: NOW - 60_000,
    filesCount: 3,
    additions: 24,
    deletions: 8,
    agents: [{ id: "a_maker", name: "Maker", avatarSeed: "maker-seed" }],
    makers: ["Maker"],
    tickets: [{ itemId: "item-10", ref: "T-10", title: "Safe queue", status: "in_review" }],
    explained: true,
    explanation: "Moves the queue helper and adds backpressure before dispatching.",
    before: "Bursts dropped the last event without warning.",
    now: "Bursts coalesce into one follow-up read.",
    implications: {
      easier: "Rebases no longer flood the backend.",
      canBreak: "Callers expecting duplicate notifications.",
    },
    steps: [
      {
        title: "Coalesce burst reads",
        text: "Track in-flight generation so bursts schedule one read.",
        files: ["src/queue.ts"],
      },
      {
        title: "Cover burst handling",
        text: "Verify rapid events trigger one follow-up read.",
        files: ["src/queue.test.ts"],
      },
    ],
    proofs: [
      {
        id: "pf-1",
        kind: "test_flip",
        label: "Rapid bursts coalesce",
        by: "a_maker",
        byName: "Maker",
        attachedAt: NOW - 50_000,
        before: "failed",
        now: "passes",
      },
      {
        id: "pf-2",
        kind: "metric",
        label: "Reads per rebase",
        by: "a_maker",
        byName: "Maker",
        attachedAt: NOW - 45_000,
        before: "15 reads",
        now: "2 reads",
      },
      {
        id: "pf-3",
        kind: "run",
        label: "Queue suite",
        by: "a_maker",
        byName: "Maker",
        attachedAt: NOW - 40_000,
        passed: 8,
        total: 8,
      },
      {
        id: "pf-4",
        kind: "picture",
        label: "Queue view",
        by: "a_maker",
        byName: "Maker",
        attachedAt: NOW - 35_000,
        path: "data:image/png;base64,iVBORw0KGgo=",
      },
    ],
    tag: "critical",
    tagReason: "Touches the shared event dispatch path.",
    writtenBy: "a_maker",
    writtenByName: "Maker",
    verdicts: [
      {
        actorId: "a_reviewer",
        actorName: "Reviewer",
        verdict: "pass",
        reason: "Clean generation guard.",
        commentId: null,
        commentCount: 1,
        updatedAt: NOW - 30_000,
      },
    ],
    builds: [],
    gate: {
      gateId: "tests",
      gateName: "Tests",
      stopped: false,
      stoppedBy: null,
      reason: "Running",
      turn: "",
      passedGateIds: ["review"],
    },
    commitsCount: 2,
    files: [
      {
        path: "src/queue.ts",
        name: "queue.ts",
        directory: "src",
        oldPath: null,
        additions: 14,
        deletions: 4,
        binary: false,
        isTest: false,
      },
      {
        path: "src/queue.test.ts",
        name: "queue.test.ts",
        directory: "src",
        oldPath: null,
        additions: 8,
        deletions: 2,
        binary: false,
        isTest: true,
      },
      {
        path: "src/extra.ts",
        name: "extra.ts",
        directory: "src",
        oldPath: null,
        additions: 2,
        deletions: 2,
        binary: false,
        isTest: false,
      },
    ],
    filesTruncated: false,
    children: [makeChildMerge("b".repeat(40), "Inner helper cleanup")],
    gates: DEFAULT_GATES,
    release: { state: "part", newer: 2 },
    newerThanWords: 1,
    ...overrides,
  };
}

function makeDiff(): ChangeDiffResponse {
  return {
    changeKey: `repo-1:merge:${"a".repeat(40)}`,
    truncated: false,
    files: [
      {
        path: "src/queue.ts",
        name: "queue.ts",
        directory: "src",
        binary: false,
        isTest: false,
        movedLines: 2,
        truncated: false,
        hunks: [
          {
            oldStart: 10,
            newStart: 10,
            truncated: false,
            lines: [
              { kind: "context", oldLine: 10, newLine: 10, text: "export function enqueue() {" },
              {
                kind: "del",
                oldLine: 11,
                newLine: null,
                text: "  const limit = 10;",
                changedSpan: [16, 18],
              },
              {
                kind: "add",
                oldLine: null,
                newLine: 11,
                text: "  const limit = 30;",
                changedSpan: [16, 18],
              },
              { kind: "moved_from", oldLine: 12, newLine: null, text: "  flushQueue();" },
              { kind: "moved_to", oldLine: null, newLine: 12, text: "  flushQueue();" },
            ],
          },
        ],
      },
      {
        path: "src/queue.test.ts",
        name: "queue.test.ts",
        directory: "src",
        binary: false,
        isTest: true,
        movedLines: 0,
        truncated: false,
        hunks: [
          {
            oldStart: 1,
            newStart: 1,
            truncated: false,
            lines: [{ kind: "add", oldLine: null, newLine: 2, text: "expect(reads).toBe(2);" }],
          },
        ],
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  resetChangeDiffBridgeForTests();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

it("renders change view without four mode buttons, opens file diff in Unified and Split, and syncs Viewed and prev/next", async () => {
  const parentOid = "a".repeat(40);
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") return makeDetail(parentOid);
    if (verb === "change_diff") {
      if (args.path === "src/extra.ts") {
        return {
          ...makeDiff(),
          files: [
            {
              path: "src/extra.ts",
              name: "extra.ts",
              directory: "src",
              binary: false,
              isTest: false,
              movedLines: 0,
              truncated: false,
              hunks: [
                {
                  oldStart: 1,
                  newStart: 1,
                  truncated: false,
                  lines: [{ kind: "add", oldLine: null, newLine: 1, text: "export const EXTRA = true;" }],
                },
              ],
            },
          ],
        };
      }
      const all = makeDiff();
      if (typeof args.path === "string") {
        const hit = all.files.find((f) => f.path === args.path);
        return { ...all, files: hit ? [hit] : [] };
      }
      return all;
    }
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  const toProject = vi.fn();
  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={parentOid}
      above={[{ label: "Projects", open: vi.fn() }, { label: "Harbour", open: toProject }]}
      onBack={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByRole("navigation", { name: "Where you are" }).textContent).toMatch(/^Projects\/Harbour\/Changes\/./));
  fireEvent.click(screen.getByRole("button", { name: "Harbour" }));
  expect(toProject).toHaveBeenCalledOnce();

  // Change view renders prose, Summary, Tests, Code changes, verdicts, and NO four view mode buttons.
  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(screen.getByRole("heading", { name: "Summary" })).toBeTruthy();
  // What of it runs already, and that the words are older than the code.
  expect(screen.getByText("Released, except 2 newer commits.")).toBeTruthy();
  expect(screen.getByText(/^The code has changed since .+ explained it: one commit has come in\. /)).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Tests" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Code changes" })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "What is different" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Proof" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Explained" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Side by side" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Before and after" })).toBeNull();
  expect(screen.getByText("Bursts dropped the last event without warning.")).toBeTruthy();
  expect(screen.getByText("Rebases no longer flood the backend.")).toBeTruthy();
  expect(screen.getByText("Rapid bursts coalesce")).toBeTruthy();
  expect(screen.getByText("8 of 8")).toBeTruthy();
  expect(screen.getByText("Clean generation guard.")).toBeTruthy();
  expect(invoke.mock.calls.filter(([v]) => v === "change_diff")).toHaveLength(0);

  // Opening a proof picture opens the lightbox and Escape closes it.
  fireEvent.click(screen.getByRole("button", { name: "Open picture: Queue view" }));
  const closePic = screen.getByRole("button", { name: "Close picture" });
  closePic.focus();
  fireEvent.keyDown(closePic, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "Close picture" })).toBeNull();

  // Clicking a file under Code changes opens the Diff pane in Unified mode.
  fireEvent.click(screen.getByRole("button", { name: /queue\.ts/ }));
  const diffRegion = await screen.findByRole("region", { name: "Diff" });
  await waitFor(() => expect(diffRegion.querySelector(".chg-ln.is-add mark")?.textContent).toBe("30"));
  expect(diffRegion.querySelector(".chg-ln.is-away")).toBeTruthy();
  expect(diffRegion.querySelector(".chg-ln.is-mv")).toBeTruthy();

  // Switching to Split shows old lines beside new lines with real git line numbers.
  fireEvent.click(within(diffRegion).getByRole("button", { name: "Split" }));
  expect(diffRegion.querySelector('[data-diff-layout="split"]')).toBeTruthy();
  expect(diffRegion.querySelector('[data-split-side="old"].is-del mark')?.textContent).toBe("10");
  expect(diffRegion.querySelector('[data-split-side="new"].is-add mark')?.textContent).toBe("30");

  // Toggling Viewed updates the footer button AND shows a check in the Code changes list.
  const viewedBtn = within(diffRegion).getByRole("button", { name: "Viewed" });
  expect(viewedBtn.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(viewedBtn);
  expect(viewedBtn.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector(".chg-fl-row .chg-fl-chk")).toBeTruthy();

  // Previous / Next file switches cleanly between ordered files (extra.ts, queue.test.ts, queue.ts).
  fireEvent.click(within(diffRegion).getByRole("button", { name: "Previous file" }));
  await waitFor(() => expect(diffRegion.getAttribute("data-diff-path")).toBe("src/queue.test.ts"));
  fireEvent.click(within(diffRegion).getByRole("button", { name: "Previous file" }));
  await waitFor(() => expect(diffRegion.textContent).toContain("export const EXTRA = true;"));
});

it("drills into child merges, drops parent detail immediately, links tickets, and scopes Escape and j/k inside the view", async () => {
  const parentOid = "a".repeat(40);
  const childOid = "b".repeat(40);
  const onBack = vi.fn();
  const childDeferred: { resolve?: (value: unknown) => void } = {};
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      if (args.oid === childOid) {
        return new Promise((resolve) => {
          childDeferred.resolve = resolve;
        });
      }
      return makeDetail(parentOid);
    }
    if (verb === "change_diff") return makeDiff();
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  render(
    <div>
      <input aria-label="Chat beside change" />
      <ChangeDetailView
        store={store}
        projectId="proj-1"
        repoId="repo-1"
        oid={parentOid}
        onBack={onBack}
      />
    </div>,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });

  // Child merge row must not nest buttons inside buttons.
  const childBtn = screen.getByRole("button", { name: "Inner helper cleanup" });
  expect(childBtn.parentElement?.closest("button")).toBeNull();

  // Link another ticket validates format and calls backend.
  fireEvent.click(screen.getByRole("button", { name: "Link another ticket" }));
  const ticketInput = screen.getByLabelText("Ticket reference");
  fireEvent.change(ticketInput, { target: { value: "bad" } });
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  expect(screen.getByRole("alert").textContent).toContain("T-12");
  fireEvent.change(ticketInput, { target: { value: "T-42" } });
  fireEvent.click(screen.getByRole("button", { name: "Link" }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("change_link_ticket", {
      projectId: "proj-1",
      changeKey: `repo-1:merge:${parentOid}`,
      ticketRef: "T-42",
      unlink: false,
    }),
  );

  // Drill into child merge -> parent heading disappears immediately while child loads.
  fireEvent.click(childBtn);
  expect(screen.queryByRole("heading", { name: "Queue messages safely" })).toBeNull();
  childDeferred.resolve?.(
    makeDetail(childOid, {
      title: "Inner helper cleanup",
      makers: ["?"],
      agents: [],
      verdicts: [],
      explained: false,
      explanation: null,
      children: [],
    }),
  );
  await screen.findByRole("heading", { name: "Inner helper cleanup" });
  expect(screen.getByText("Nobody has explained this change yet.")).toBeTruthy();
  expect(screen.getByText("No reviewer yet.")).toBeTruthy();

  // Pressing Escape in an external input beside the tab must NOT leave the child or call onBack.
  const externalInput = screen.getByLabelText("Chat beside change");
  externalInput.focus();
  fireEvent.keyDown(externalInput, { key: "Escape" });
  expect(screen.getByRole("heading", { name: "Inner helper cleanup" })).toBeTruthy();
  expect(onBack).not.toHaveBeenCalled();

  // Pressing Escape inside the view steps back from child -> parent, then -> onBack.
  const shell = document.querySelector(".chg-shell") as HTMLElement;
  shell.focus();
  fireEvent.keyDown(shell, { key: "Escape" });
  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(onBack).not.toHaveBeenCalled();

  // Opening a file diff and pressing Escape closes the diff first, then a second Escape calls onBack.
  fireEvent.click(screen.getByRole("button", { name: /queue\.ts/ }));
  await screen.findByRole("region", { name: "Diff" });
  shell.focus();
  fireEvent.keyDown(shell, { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Diff" })).toBeNull();
  expect(onBack).not.toHaveBeenCalled();

  fireEvent.keyDown(shell, { key: "Escape" });
  expect(onBack).toHaveBeenCalledTimes(1);
});

it("refreshes an open branch diff when headOid advances instead of serving the cached old branch diff", async () => {
  const oid1 = "1".repeat(40);
  const oid2 = "2".repeat(40);
  let currentOid = oid1;
  let onEvent: ((event: unknown) => void) | null = null;
  let diffCalls = 0;

  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(currentOid, {
        kind: "branch",
        changeKey: "repo-1:branch:active-work",
        oid: currentOid,
        shortOid: currentOid.slice(0, 9),
        headOid: currentOid,
        branchTipOid: currentOid,
        branch: "active-work",
        merged: false,
        steps: [],
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            oldPath: null,
            additions: 1,
            deletions: 0,
            binary: false,
            isTest: false,
          },
        ],
      });
    }
    if (verb === "change_diff") {
      diffCalls += 1;
      const lineText = currentOid === oid1 ? "const revision = 'first';" : "const revision = 'second';";
      return {
        changeKey: "repo-1:branch:active-work",
        truncated: false,
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            binary: false,
            isTest: false,
            movedLines: 0,
            truncated: false,
            hunks: [
              {
                oldStart: 1,
                newStart: 1,
                truncated: false,
                lines: [{ kind: "add", oldLine: null, newLine: 1, text: lineText }],
              },
            ],
          },
        ],
      };
    }
    return { ok: true };
  });

  const subscribe = vi.fn(async (_lane: string, listener: (event: unknown) => void) => {
    onEvent = listener;
    return { close: vi.fn() };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="active-work"
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: /queue\.ts/ }));
  const diffRegion = await screen.findByRole("region", { name: "Diff" });
  await waitFor(() => expect(diffRegion.textContent).toContain("'first'"));
  expect(diffCalls).toBe(1);

  // A new commit lands on the branch -> event arrives -> detail gets oid2 -> diff MUST re-fetch and show 'second'.
  currentOid = oid2;
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "refs" } });
  });

  await waitFor(() => expect(diffRegion.textContent).toContain("'second'"));
  expect(diffCalls).toBe(2);
});

it("refreshes an open oid change on project events and gaps without losing view state or re-reading its diff", async () => {
  const oid = "c".repeat(40);
  let onEvent: ((event: unknown) => void) | null = null;
  let onGap: (() => void) | null = null;
  let version = 1;
  let diffCalls = 0;

  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      if (version === 1) {
        return makeDetail(oid, { verdicts: [], proofs: [] });
      }
      if (version === 2) {
        return makeDetail(oid, {
          verdicts: [
            {
              actorId: "a_reviewer",
              actorName: "Reviewer",
              verdict: "pass",
              reason: "Live verdict arrived.",
              commentId: null,
              commentCount: 1,
              updatedAt: NOW,
            },
          ],
          proofs: [],
        });
      }
      return makeDetail(oid, {
        verdicts: [
          {
            actorId: "a_reviewer",
            actorName: "Reviewer",
            verdict: "pass",
            reason: "Live verdict arrived.",
            commentId: null,
            commentCount: 1,
            updatedAt: NOW,
          },
        ],
        proofs: [
          {
            id: "pf-live",
            kind: "run",
            label: "Gap proof arrived",
            by: "a_maker",
            byName: "Maker",
            attachedAt: NOW,
            passed: 4,
            total: 4,
          },
        ],
      });
    }
    if (verb === "change_diff") {
      diffCalls += 1;
      return makeDiff();
    }
    return { ok: true };
  });

  const subscribe = vi.fn(
    async (_lane: string, listener: (event: unknown) => void, opts?: { onGap?: () => void }) => {
      onEvent = listener;
      onGap = opts?.onGap ?? null;
      return { close: vi.fn() };
    },
  );
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  fireEvent.click(screen.getByRole("button", { name: /queue\.ts/ }));
  const diffRegion = await screen.findByRole("region", { name: "Diff" });
  await waitFor(() => expect(diffRegion.textContent).toContain("const limit = 30;"));
  expect(diffCalls).toBe(1);

  // Verdict event updates Explained live while keeping the page mounted and NOT re-reading diff.
  version = 2;
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "verdict" } });
  });
  await screen.findByText("Live verdict arrived.");
  expect(diffCalls).toBe(1);

  // Lane gap also re-reads detail and brings in new proof without re-reading oid diff.
  version = 3;
  act(() => {
    onGap?.();
  });
  await screen.findByText("Gap proof arrived");
  expect(diffCalls).toBe(1);
});

it("notes truncated files in Code, exposes unloaded files past the initial diff in Before and after, and formats metadata cleanly", async () => {
  const oid = "d".repeat(40);
  const readWorkspaceImageDataUrl = vi.fn(async () => "data:image/png;base64,iVBORw0KGgo=");
  const prevElectron = (window as unknown as { lensElectron?: unknown }).lensElectron;
  (window as unknown as { lensElectron?: unknown }).lensElectron = { readWorkspaceImageDataUrl };

  try {
    const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
      if (verb === "change_detail") {
        return makeDetail(oid, {
          explained: false,
          explanation: null,
          before: null,
          now: null,
          steps: [],
          endedAt: new Date(2025, 11, 26, 9, 15).getTime(),
          tickets: [{ itemId: "item-1", ref: "T-1", title: "Work", status: "in_progress" }],
          proofs: [
            {
              id: "pf-pic",
              kind: "picture",
              label: "Local screenshot",
              by: "a_maker",
              byName: "Maker",
              attachedAt: NOW,
              path: "/tmp/local-proof.png",
            },
          ],
          filesTruncated: true,
          files: [
            {
              path: "src/first.ts",
              name: "first.ts",
              directory: "src",
              oldPath: null,
              additions: 10,
              deletions: 2,
              binary: false,
              isTest: false,
            },
            {
              path: "src/thirteenth.ts",
              name: "thirteenth.ts",
              directory: "src",
              oldPath: null,
              additions: 5,
              deletions: 1,
              binary: false,
              isTest: false,
            },
          ],
        });
      }
      if (verb === "change_diff") {
        if (args.path === "src/thirteenth.ts") {
          return {
            changeKey: `repo-1:merge:${oid}`,
            truncated: false,
            files: [
              {
                path: "src/thirteenth.ts",
                name: "thirteenth.ts",
                directory: "src",
                binary: false,
                isTest: false,
                movedLines: 0,
                truncated: false,
                hunks: [
                  {
                    oldStart: 1,
                    newStart: 1,
                    truncated: false,
                    lines: [
                      { kind: "del", oldLine: 1, newLine: null, text: "const oldLate = 1;" },
                      { kind: "add", oldLine: null, newLine: 1, text: "const newLate = 2;" },
                    ],
                  },
                ],
              },
            ],
          };
        }
        return {
          changeKey: `repo-1:merge:${oid}`,
          truncated: true,
          files: [
            {
              path: "src/first.ts",
              name: "first.ts",
              directory: "src",
              binary: false,
              isTest: false,
              movedLines: 0,
              truncated: true,
              hunks: [
                {
                  oldStart: 1,
                  newStart: 1,
                  truncated: true,
                  lines: [{ kind: "add", oldLine: null, newLine: 1, text: "const cutHere = true;" }],
                },
              ],
            },
          ],
        };
      }
      return { ok: true };
    });

    const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
    render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} />);

    // Human ticket status ("In progress") and date preposition ("on 26 Dec").
    await screen.findByText("In progress");
    expect(document.querySelector(".chg-meta")?.textContent).toContain("on 26 Dec");

    // Local file path proof resolves through Electron workspace image reader.
    await waitFor(() => expect(readWorkspaceImageDataUrl).toHaveBeenCalledWith("/tmp/local-proof.png"));

    // Truncated file in Diff says "The rest of this file is not shown", and truncated list says so too.
    expect(screen.getByText("Not all changed files are shown.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /first\.ts/ }));
    await screen.findByText("The rest of this file is not shown");

    // Clicking another file past the first loads it cleanly on demand.
    fireEvent.click(screen.getByRole("button", { name: /thirteenth\.ts/ }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Diff" }).textContent).toContain("newLate"));
  } finally {
    (window as unknown as { lensElectron?: unknown }).lensElectron = prevElectron;
  }
});

function createMemoryCommentsPort(initial: Array<{ thread: CommentThreadView; entries: CommentEntryView[] }> = []) {
  let seq = initial.length;
  const rows = [...initial];
  const listeners = new Set<(change: CommentsChange) => void>();
  const emit = (change: CommentsChange) => {
    for (const listener of [...listeners]) listener(change);
  };
  const port: CommentsPort = {
    subjectKey(subject: CommentSubjectInput) {
      if (subject.kind === "file" || subject.kind === "file_range") return subject.path;
      if (subject.kind === "task") return subject.taskId;
      return subject.kind === "element" ? subject.elementId : subject.decisionId;
    },
    async listThreads(subject) {
      const path = subject.kind === "file" ? subject.path : "";
      const matching = rows.filter((row) => row.thread.location?.path === path);
      return {
        threads: matching.map((row) => ({
          thread: row.thread,
          entries: row.entries,
          olderEntries: null,
          recipients: [],
          repliers: [],
        })),
        olderThreads: null,
      };
    },
    async listEntries(threadId) {
      const found = rows.find((row) => row.thread.id === threadId);
      return { threadId, entries: found?.entries ?? [], olderEntries: null };
    },
    async openThread(subject) {
      seq += 1;
      const loc = subject.kind === "file" ? subject.placement : undefined;
      const thread: CommentThreadView = {
        id: `th-id-${seq}`,
        alias: `TH-${seq}`,
        state: "open",
        title: null,
        subjectAlias: null,
        projectId: subject.kind === "file" ? subject.projectId ?? null : null,
        entryCount: 0,
        createdAt: NOW + seq * 1000,
        closedAt: null,
        location: loc
          ? {
              path: subject.kind === "file" ? subject.path : "",
              startLine: loc.startLine,
              endLine: loc.endLine,
              placedStartLine: loc.startLine,
              placedEndLine: loc.endLine,
              block: loc.block,
              anchor: loc.anchor,
              ...(loc.quote ? { quote: loc.quote } : {}),
              ...(loc.revision ? { revision: loc.revision } : {}),
              state: "placed",
              changeAlias: null,
            }
          : null,
      };
      rows.unshift({ thread, entries: [] });
      emit({
        threadId: thread.id,
        subjectKind: "file",
        subjectKey: subject.kind === "file" ? subject.path : null,
        change: "thread_opened",
      });
      return thread;
    },
    async appendComment(threadId, body) {
      const found = rows.find((row) => row.thread.id === threadId);
      if (!found) throw new Error("Thread not found");
      const entry: CommentEntryView = {
        id: `entry-${found.entries.length + 1}`,
        alias: `${found.thread.alias}#${found.entries.length + 1}`,
        number: found.entries.length + 1,
        threadId,
        author: { kind: "user", label: "You" },
        provenance: "local",
        body,
        createdAt: NOW + 5000,
        delivery: [],
      };
      found.entries.push(entry);
      found.thread = { ...found.thread, entryCount: found.entries.length };
      emit({
        threadId,
        subjectKind: "file",
        subjectKey: found.thread.location?.path ?? null,
        change: "entry_appended",
      });
      return entry;
    },
    async closeThread(threadId) {
      const found = rows.find((row) => row.thread.id === threadId)!;
      found.thread = { ...found.thread, state: "closed", closedAt: NOW + 9000 };
      return found.thread;
    },
    async reopenThread(threadId) {
      const found = rows.find((row) => row.thread.id === threadId)!;
      found.thread = { ...found.thread, state: "open", closedAt: null };
      return found.thread;
    },
    async listRecipients() {
      return [];
    },
    async addRecipient() {
      throw new Error("not used");
    },
    async removeRecipient() {
      throw new Error("not used");
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { port, rows, emit };
}

it("places code line comments through Lens CommentsPort, keeps threads when lines move or disappear, and gates Stop on comments", async () => {
  const oid1 = "1".repeat(40);
  const oid2 = "2".repeat(40);
  const oid3 = "3".repeat(40);
  let currentOid = oid1;
  let onEvent: ((event: unknown) => void) | null = null;
  const verdictCalls: Array<Record<string, unknown>> = [];

  const existingThread: CommentThreadView = {
    id: "th-existing",
    alias: "TH-1",
    state: "open",
    title: null,
    subjectAlias: null,
    projectId: "proj-1",
    entryCount: 1,
    createdAt: NOW - 10_000,
    closedAt: null,
    location: {
      path: "/workspace/lens/src/queue.ts",
      startLine: 11,
      endLine: 11,
      placedStartLine: 11,
      placedEndLine: 11,
      block: "code",
      anchor: "  const limit = 30;",
      revision: { commit: oid1, branch: "queue-fix" },
      state: "placed",
      changeAlias: null,
    },
  };
  const existingEntry: CommentEntryView = {
    id: "en-1",
    alias: "TH-1#1",
    number: 1,
    threadId: "th-existing",
    author: { kind: "user", label: "You" },
    provenance: "local",
    body: "Should limit be configurable?",
    createdAt: NOW - 9_000,
    delivery: [],
  };

  const mem = createMemoryCommentsPort([{ thread: existingThread, entries: [existingEntry] }]);

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(currentOid, {
        kind: "branch",
        changeKey: "repo-1:branch:queue-fix",
        oid: currentOid,
        shortOid: currentOid.slice(0, 9),
        headOid: currentOid,
        branchTipOid: currentOid,
        branch: "queue-fix",
        commitOids: [oid1, currentOid],
        merged: false,
        verdicts: [],
        steps: [],
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            oldPath: null,
            additions: 3,
            deletions: 1,
            binary: false,
            isTest: false,
          },
        ],
      });
    }
    if (verb === "change_diff") {
      if (currentOid === oid1) {
        return {
          changeKey: "repo-1:branch:queue-fix",
          truncated: false,
          files: [
            {
              path: "src/queue.ts",
              name: "queue.ts",
              directory: "src",
              binary: false,
              isTest: false,
              movedLines: 0,
              truncated: false,
              hunks: [
                {
                  oldStart: 10,
                  newStart: 10,
                  truncated: false,
                  lines: [
                    { kind: "context", oldLine: 10, newLine: 10, text: "export function enqueue() {" },
                    { kind: "add", oldLine: null, newLine: 11, text: "  const limit = 30;" },
                  ],
                },
              ],
            },
          ],
        };
      }
      if (currentOid === oid2) {
        // New commit shifts `const limit = 30;` from line 11 down to line 25.
        return {
          changeKey: "repo-1:branch:queue-fix",
          truncated: false,
          files: [
            {
              path: "src/queue.ts",
              name: "queue.ts",
              directory: "src",
              binary: false,
              isTest: false,
              movedLines: 0,
              truncated: false,
              hunks: [
                {
                  oldStart: 24,
                  newStart: 24,
                  truncated: false,
                  lines: [
                    { kind: "add", oldLine: null, newLine: 24, text: "  // shifted down" },
                    { kind: "add", oldLine: null, newLine: 25, text: "  const limit = 30;" },
                  ],
                },
              ],
            },
          ],
        };
      }
      // Third commit deletes `const limit = 30;` completely.
      return {
        changeKey: "repo-1:branch:queue-fix",
        truncated: false,
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            binary: false,
            isTest: false,
            movedLines: 0,
            truncated: false,
            hunks: [
              {
                oldStart: 24,
                newStart: 24,
                truncated: false,
                lines: [{ kind: "add", oldLine: null, newLine: 24, text: "  return unboundedQueue();" }],
              },
            ],
          },
        ],
      };
    }
    if (verb === "change_verdict") {
      verdictCalls.push(args);
      return { ok: true };
    }
    return { ok: true };
  });

  const subscribe = vi.fn(async (_lane: string, listener: (event: unknown) => void) => {
    onEvent = listener;
    return { close: vi.fn() };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="queue-fix"
      commentsPort={mem.port}
      commentDelivery={null}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: /queue\.ts/ }));
  const diffRegion = await screen.findByRole("region", { name: "Diff" });

  // Existing thread appears on line 11 via CommentsPort (no separate store).
  const markOn11 = await within(diffRegion).findByRole("button", { name: /TH-1 on line 11/ });
  expect(markOn11).toBeTruthy();

  // Clicking the mark opens Lens's shared CommentThreads BELOW the diff so both code and comment are seen.
  fireEvent.click(markOn11);
  const belowPanel = diffRegion.querySelector(".chg-df-panel") as HTMLElement;
  expect(belowPanel).toBeTruthy();
  await within(belowPanel).findByText("Should limit be configurable?");

  // Clicking + on line 10 starts a new comment through Lens's shared CommentThreads (kind: "file").
  const addLine10 = within(diffRegion).getByRole("button", { name: "Comment on line 10 of queue.ts" });
  fireEvent.click(addLine10);
  const composer = await within(diffRegion).findByRole("textbox");
  fireEvent.change(composer, { target: { value: "Check backpressure here too." } });
  const saveBtn = within(diffRegion).getByRole("button", { name: /^Save/i });
  fireEvent.click(saveBtn);
  await waitFor(() =>
    expect(
      mem.rows.some(
        (r) =>
          r.thread.location?.path === "/workspace/lens/src/queue.ts" &&
          r.thread.location?.startLine === 10 &&
          r.entries.some((e) => e.body.includes("Check backpressure here too.")),
      ),
    ).toBe(true),
  );

  // New commit shifts the commented line to line 25 -> thread moves to line 25 with "Moved from line 11".
  currentOid = oid2;
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "refs" } });
  });
  await within(diffRegion).findByRole("button", { name: /TH-1 on line 25, Moved from line 11/ });

  // Next commit removes the line completely -> thread is KEPT on the diff header & panel, never dropped.
  currentOid = oid3;
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "refs" } });
  });
  await within(diffRegion).findByRole("button", { name: /1 comment, its text is gone/ });

  // Stop it in the change pane appears after pressing Review it myself and is enabled because open user comments exist.
  fireEvent.click(await screen.findByRole("button", { name: "Review it myself" }));
  const stopBtn = await screen.findByRole("button", { name: "Stop it" });
  expect((stopBtn as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(stopBtn);
  await waitFor(() => expect(verdictCalls).toHaveLength(1));
  expect(verdictCalls[0]).toMatchObject({ verdict: "stop", commentId: "th-id-2", commentCount: 2 });
});

it("shows a one-line refresh error when a live refresh fails while the change stays open", async () => {
  const oid = "f".repeat(40);
  let onEvent: ((event: unknown) => void) | null = null;
  let calls = 0;

  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      calls += 1;
      if (calls === 1) return makeDetail(oid);
      throw new Error("Git repository temporarily busy");
    }
    return { ok: true };
  });
  const subscribe = vi.fn(async (_lane: string, listener: (event: unknown) => void) => {
    onEvent = listener;
    return { close: vi.fn() };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      commentsPort={null}
      commentDelivery={null}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });

  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "refs" } });
  });

  // Page stays open AND displays the refresh failure in one line with a Try again button.
  await screen.findByText("Git repository temporarily busy");
  expect(screen.getByRole("heading", { name: "Queue messages safely" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  expect((screen.getByRole("button", { name: "Stop it" }) as HTMLButtonElement).disabled).toBe(true);
});

it("attaches new line comments to the main repo path with revision commit and branch", async () => {
  const oid1 = "a".repeat(40);
  const mem = createMemoryCommentsPort([]);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(oid1, {
        kind: "branch",
        changeKey: "repo-1:branch:feat/queue",
        oid: oid1,
        headOid: oid1,
        branchTipOid: oid1,
        branch: "feat/queue",
        merged: false,
        verdicts: [],
        steps: [],
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            oldPath: null,
            additions: 2,
            deletions: 0,
            binary: false,
            isTest: false,
          },
        ],
      });
    }
    if (verb === "change_diff") return makeDiff();
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/queue"
      commentsPort={mem.port}
      commentDelivery={null}
    />,
  );

  fireEvent.click(await screen.findByRole("button", { name: /queue\.ts/ }));
  const addLine10 = await screen.findByRole("button", { name: "Comment on line 10 of queue.ts" });
  fireEvent.click(addLine10);
  const composer = await screen.findByRole("textbox");
  fireEvent.change(composer, { target: { value: "Keep this bounded." } });
  fireEvent.click(screen.getByRole("button", { name: /^Save/i }));

  await waitFor(() => expect(mem.rows).toHaveLength(1));
  expect(mem.rows[0]!.thread.location?.path).toBe("/workspace/lens/src/queue.ts");
  expect(mem.rows[0]!.thread.location?.revision).toEqual({
    commit: oid1,
    branch: "feat/queue",
  });
});

it("scopes header count, Stop it, and comments panel groups to open user comments on this change and keeps rebased comments", async () => {
  const oid1 = "1".repeat(40);
  const oid2 = "2".repeat(40);
  const otherOid = "9".repeat(40);
  const rebasedGoneOid = "8".repeat(40);
  const verdictCalls: Array<Record<string, unknown>> = [];

  const makeFileThread = (
    id: string,
    alias: string,
    opts: {
      state?: "open" | "closed";
      createdAt?: number;
      authorKind?: "user" | "agent";
      authorLabel?: string;
      body: string;
      anchor?: string;
      revision?: { commit: string; branch?: string };
    },
  ) => ({
    thread: {
      id,
      alias,
      state: opts.state ?? "open",
      title: null,
      subjectAlias: null,
      projectId: "proj-1",
      entryCount: 1,
      createdAt: opts.createdAt ?? NOW - 5_000,
      closedAt: opts.state === "closed" ? NOW - 1_000 : null,
      location: {
        path: "/workspace/lens/src/queue.ts",
        startLine: 11,
        endLine: 11,
        placedStartLine: 11,
        placedEndLine: 11,
        block: "code",
        anchor: opts.anchor ?? "  const limit = 30;",
        ...(opts.revision ? { revision: opts.revision } : {}),
        state: "placed" as const,
        changeAlias: null,
      },
    } satisfies CommentThreadView,
    entries: [
      {
        id: `en-${id}`,
        alias: `${alias}#1`,
        number: 1,
        threadId: id,
        author: { kind: opts.authorKind ?? "user", label: opts.authorLabel ?? "You" },
        provenance: opts.authorKind === "agent" ? ("relay" as const) : ("local" as const),
        body: opts.body,
        createdAt: opts.createdAt ?? NOW - 5_000,
        delivery: [],
      } satisfies CommentEntryView,
    ],
  });

  const mem = createMemoryCommentsPort([
    makeFileThread("th-old", "TH-1", {
      body: "Old note from last week",
      createdAt: NOW - 86_400_000,
    }),
    makeFileThread("th-other", "TH-2", {
      body: "Note on another branch",
      revision: { commit: otherOid, branch: "feat/other" },
    }),
    makeFileThread("th-closed", "TH-3", {
      state: "closed",
      body: "Resolved note on this change",
      revision: { commit: oid1, branch: "feat/queue" },
    }),
    makeFileThread("th-agent", "TH-4", {
      authorKind: "agent",
      authorLabel: "Reviewer",
      body: "Agent note on this change",
      revision: { commit: oid1, branch: "feat/queue" },
    }),
    makeFileThread("th-rebased", "TH-5", {
      authorKind: "agent",
      authorLabel: "Builder",
      body: "Note kept after rebase",
      revision: { commit: rebasedGoneOid, branch: "feat/queue" },
    }),
  ]);

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(oid2, {
        kind: "branch",
        changeKey: "repo-1:branch:feat/queue",
        oid: oid2,
        headOid: oid2,
        branchTipOid: oid2,
        branch: "feat/queue",
        merged: false,
        startedAt: NOW - 60_000,
        commitOids: [oid1, oid2],
        verdicts: [],
        steps: [],
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            oldPath: null,
            additions: 2,
            deletions: 0,
            binary: false,
            isTest: false,
          },
        ],
      });
    }
    if (verb === "change_diff") {
      return {
        changeKey: "repo-1:branch:feat/queue",
        truncated: false,
        files: [
          {
            path: "src/queue.ts",
            name: "queue.ts",
            directory: "src",
            binary: false,
            isTest: false,
            movedLines: 0,
            truncated: false,
            hunks: [
              {
                oldStart: 10,
                newStart: 10,
                truncated: false,
                lines: [
                  { kind: "context", oldLine: 10, newLine: 10, text: "export function enqueue() {" },
                  { kind: "add", oldLine: null, newLine: 11, text: "  const limit = 30;" },
                ],
              },
            ],
          },
        ],
      };
    }
    if (verb === "change_verdict") {
      verdictCalls.push(args);
      return { ok: true };
    }
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/queue"
      commentsPort={mem.port}
      commentDelivery={null}
    />,
  );

  // Header badge counts ONLY open comments belonging to this change (th-agent + th-rebased = 2).
  await screen.findByRole("button", { name: "Comments, 2" });
  // Pass/Stop stay hidden behind quiet "Review it myself" until the operator chooses to review.
  expect(screen.queryByRole("button", { name: "Pass it" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  // Stop it stays disabled because no OPEN USER comment exists on this change yet.
  expect((screen.getByRole("button", { name: "Stop it" }) as HTMLButtonElement).disabled).toBe(true);

  // Open comments panel: "Comments on this change" first, "Other comments in these files" below.
  fireEvent.click(screen.getByRole("button", { name: "Comments, 2" }));
  const thisChangeList = await screen.findByRole("list", { name: "Comments on this change" });
  const otherList = await screen.findByRole("list", { name: "Other comments in these files" });
  expect(within(thisChangeList).getByText(/Agent note on this change/)).toBeTruthy();
  expect(within(thisChangeList).getByText(/Note kept after rebase/)).toBeTruthy();
  expect(within(thisChangeList).getByText(/Resolved note on this change/)).toBeTruthy();
  expect(within(otherList).getByText(/Old note from last week/)).toBeTruthy();
  expect(within(otherList).getByText(/Note on another branch/)).toBeTruthy();

  // Add an open user comment on this change -> header count becomes 3, Stop it enables and sends commentId.
  const userThread = makeFileThread("th-user", "TH-6", {
    body: "Please handle empty queue",
    revision: { commit: oid1, branch: "feat/queue" },
    createdAt: NOW - 2_000,
  });
  mem.rows.unshift(userThread);
  act(() => {
    mem.emit({
      threadId: "th-user",
      subjectKind: "file",
      subjectKey: "/workspace/lens/src/queue.ts",
      change: "entry_appended",
    });
  });

  await screen.findByRole("button", { name: "Comments, 3" });
  const stopBtn = screen.getByRole("button", { name: "Stop it" }) as HTMLButtonElement;
  expect(stopBtn.disabled).toBe(false);
  fireEvent.click(stopBtn);
  await waitFor(() => expect(verdictCalls).toHaveLength(1));
  expect(verdictCalls[0]).toMatchObject({ verdict: "stop", commentId: "th-user" });
});

it("reads all project file comments in one call when supported, caps fallback concurrency, and ignores unrelated events", async () => {
  const oid = "c".repeat(40);
  const twentyFiles = Array.from({ length: 20 }, (_, i) => ({
    path: `src/file_${i}.ts`,
    name: `file_${i}.ts`,
    directory: "src",
    oldPath: null,
    additions: 1,
    deletions: 0,
    binary: false,
    isTest: false,
  }));

  // Part A: port with listProjectSurfaceThreads does 1 call, 0 listThreads calls, ignores unrelated events.
  const memA = createMemoryCommentsPort([]);
  const listThreadsSpyA = vi.spyOn(memA.port, "listThreads");
  const listSurfaceSpy = vi.fn(async () => []);
  const portWithSurface: CommentsPort = {
    ...memA.port,
    listProjectSurfaceThreads: listSurfaceSpy,
  };
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(oid, {
        files: twentyFiles,
        steps: [],
      });
    }
    return { ok: true };
  });
  const storeA = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  const first = render(
    <ChangeDetailView
      store={storeA}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      commentsPort={portWithSurface}
      commentDelivery={null}
    />,
  );
  await screen.findByRole("heading", { name: "Queue messages safely" });
  await waitFor(() => expect(listSurfaceSpy).toHaveBeenCalledTimes(1));
  expect(listThreadsSpyA).toHaveBeenCalledTimes(0);

  // Unrelated file event (even thread_opened) must NOT trigger a full re-read.
  act(() => {
    memA.emit({
      threadId: "th-unrelated",
      subjectKind: "file",
      subjectKey: "/workspace/lens/src/unrelated.ts",
      change: "thread_opened",
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(listSurfaceSpy).toHaveBeenCalledTimes(1);
  expect(listThreadsSpyA).toHaveBeenCalledTimes(0);
  first.unmount();

  // Part B: fallback port without listProjectSurfaceThreads bounds concurrent listThreads to <= 4.
  const memB = createMemoryCommentsPort([]);
  let inFlight = 0;
  let maxInFlight = 0;
  const boundedPort: CommentsPort = {
    ...memB.port,
    async listThreads(subject, options) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        return await memB.port.listThreads(subject, options);
      } finally {
        inFlight -= 1;
      }
    },
  };
  const storeB = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  render(
    <ChangeDetailView
      store={storeB}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      commentsPort={boundedPort}
      commentDelivery={null}
    />,
  );
  await screen.findByRole("heading", { name: "Queue messages safely" });
  await waitFor(() => expect(maxInFlight).toBeGreaterThan(0));
  await waitFor(() => expect(inFlight).toBe(0));
  expect(maxInFlight).toBeLessThanOrEqual(4);
});

it("opens a linked ticket from the ChangeDetailView Tickets section", async () => {
  const oid = "d".repeat(40);
  const onOpenTicket = vi.fn();
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") return makeDetail(oid);
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onOpenTicket={onOpenTicket}
      commentsPort={null}
      commentDelivery={null}
    />,
  );

  const ticketBtn = await screen.findByRole("button", { name: /T-10/ });
  fireEvent.click(ticketBtn);
  expect(onOpenTicket).toHaveBeenCalledWith(
    expect.objectContaining({ itemId: "item-10", ref: "T-10" }),
    ticketBtn,
  );
});

it("opens all changes under each other from the heading, reads them as they come near, and follows the scrolling", async () => {
  const oid = "9".repeat(40);
  const near = new Map<Element, (entries: unknown[]) => void>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private readonly tell: (entries: unknown[]) => void) {}
    observe(box: Element) { near.set(box, this.tell); }
    unobserve(box: Element) { near.delete(box); }
    disconnect() {}
  });
  const asked: unknown[] = [];
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") return makeDetail(oid);
    if (verb !== "change_diff") return { ok: true };
    asked.push(args.path);
    const all = makeDiff();
    return { ...all, files: all.files.filter((f) => f.path === args.path) };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} commentsPort={null} commentDelivery={null} />);
  fireEvent.click(await screen.findByRole("button", { name: "Code changes" }));

  const diff = await screen.findByRole("region", { name: "Diff" });
  const boxes = () => [...diff.querySelectorAll<HTMLElement>("[data-diff-file]")];
  const paths = boxes().map((box) => box.dataset.diffFile);
  expect(paths).toHaveLength(3);
  expect(diff.dataset.diffPath).toBe(paths[0]);
  await waitFor(() => expect(asked).toEqual([paths[0]]));

  const tests = boxes().find((box) => box.dataset.diffFile === "src/queue.test.ts")!;
  act(() => near.get(tests)!([{ isIntersecting: true, target: tests }]));
  await waitFor(() => expect(tests.textContent).toContain("expect(reads).toBe(2);"));

  // Scrolled so far that the last file is the one at the top.
  const body = boxes()[0]!.parentElement!;
  for (const [at, box] of boxes().entries()) box.getBoundingClientRect = () => ({ top: (at - 2) * 500 }) as DOMRect;
  fireEvent.wheel(body);
  fireEvent.scroll(body);
  expect(diff.dataset.diffPath).toBe(paths[2]);

  // Viewed folds it, a new choice opens it again.
  fireEvent.click(within(tests).getByRole("button", { name: "Mark queue.test.ts as read" }));
  expect(tests.textContent).not.toContain("expect(reads).toBe(2);");
  vi.unstubAllGlobals();
});

it("opens a ticket at the right also where no board is on the screen", async () => {
  layoutPort.current = { state: { surfaces: {} } };
  const oid = "e".repeat(40);
  const invoke = vi.fn(async (verb: string) => (verb === "change_detail" ? makeDetail(oid) : { ok: true }));
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} commentsPort={null} commentDelivery={null} />);
  fireEvent.click(await screen.findByRole("button", { name: /T-10/ }));
  expect(openTaskTab).toHaveBeenCalledExactlyOnceWith(layoutPort.current, "T-10", "rail");
  layoutPort.current = null;
});

function TestLeftRailHost({ ownerId }: { ownerId: string }) {
  const companion = useSurfaceLeftTabs(ownerId)[0];
  return (
    <aside aria-label="Left rail host">
      {companion ? (
        <WholeScreenLeftTarget owner={ownerId} tabId={companion.id} />
      ) : (
        <div data-testid="project-rail">Project navigation</div>
      )}
    </aside>
  );
}

it("places changed files by folder into the left rail, updates an open right-rail diff without opening a second one, and restores project rail on back", async () => {
  const oid = "e".repeat(40);
  const onOpenDiff = vi.fn();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") return makeDetail(oid);
    if (verb === "change_diff") {
      const all = makeDiff();
      const hit = all.files.find((f) => f.path === args.path) ?? all.files[0];
      return { ...all, files: hit ? [hit] : [] };
    }
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  const Wrapper = () => {
    const [rightDiffPath, setRightDiffPath] = useState<string | null>(null);
    return (
      <WholeScreenSlotsProvider>
        <TestLeftRailHost ownerId="change-surface-1" />
        <WholeScreenOwnerContext.Provider value={{ surfaceId: "change-surface-1", wholeScreen: false, ownsLeftRail: true, ownsRightDrawer: false }}>
          <ChangeDetailView
            store={store}
            projectId="proj-1"
            repoId="repo-1"
            oid={oid}
            onOpenDiff={(req) => {
              onOpenDiff(req);
              setRightDiffPath(req.filePath);
            }}
            commentsPort={null}
            commentDelivery={null}
          />
        </WholeScreenOwnerContext.Provider>
        {rightDiffPath ? (
          <ChangeDiffView
            store={store}
            projectId="proj-1"
            repoId="repo-1"
            oid={oid}
            filePath={rightDiffPath}
            changeKey={`repo-1:merge:${oid}`}
            onFileChange={(nextPath) => setRightDiffPath(nextPath)}
            onClose={() => setRightDiffPath(null)}
            commentsPort={null}
            commentDelivery={null}
          />
        ) : null}
      </WholeScreenSlotsProvider>
    );
  };

  render(<Wrapper />);
  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(screen.getByTestId("project-rail")).toBeTruthy();

  // Clicking a file in Code changes opens ONE right-rail diff tab and puts the folder tree in the left rail.
  fireEvent.click(screen.getByRole("button", { name: /queue\.ts/ }));
  expect(onOpenDiff).toHaveBeenCalledTimes(1);
  expect(onOpenDiff).toHaveBeenLastCalledWith(
    expect.objectContaining({ filePath: "src/queue.ts", title: "queue.ts" }),
  );
  const leftRail = screen.getByRole("navigation", { name: "Changed files" });
  expect(leftRail.textContent).toContain("src");
  expect(leftRail.textContent).toContain("queue.ts");
  expect(screen.queryByTestId("project-rail")).toBeNull();

  // Pressing another file in the left rail switches the existing right-rail diff WITHOUT opening a second tab.
  fireEvent.click(within(leftRail).getByRole("button", { name: /queue\.test\.ts/ }));
  expect(onOpenDiff).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(screen.getByRole("region", { name: "Diff" }).getAttribute("data-diff-path")).toBe(
      "src/queue.test.ts",
    ),
  );

  // Back arrow in the left rail brings the project rail back immediately.
  fireEvent.click(within(leftRail).getByRole("button", { name: "Back to the project" }));
  await screen.findByTestId("project-rail");
});

it("routes left-rail file clicks into a detached separate window without opening a second diff, syncs Viewed, and returns to right rail after close", async () => {
  const oid = "f".repeat(40);
  const changeKey = `repo-1:merge:${oid}`;

  // Simulated cross-window BroadcastChannel bus between main window and a detached popout window.
  const mainListeners = new Set<(event: MessageEvent) => void>();
  const remoteReceived: Array<Record<string, unknown>> = [];
  const mainChannel: DiffBridgeChannel = {
    postMessage(message: unknown) {
      remoteReceived.push(message as Record<string, unknown>);
    },
    addEventListener(_type, listener) {
      mainListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      mainListeners.delete(listener);
    },
    close() {
      mainListeners.clear();
    },
  };
  const deliverFromPopout = (data: unknown) => {
    for (const listener of [...mainListeners]) {
      listener({ data } as MessageEvent);
    }
  };
  setDiffBridgeChannelFactoryForTests(() => mainChannel);

  const onOpenDiff = vi.fn();
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") return makeDetail(oid);
    return { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: vi.fn() } } as never);

  render(
    <WholeScreenSlotsProvider>
      <TestLeftRailHost ownerId="change-surface-2" />
      <WholeScreenOwnerContext.Provider value={{ surfaceId: "change-surface-2", wholeScreen: false, ownsLeftRail: true, ownsRightDrawer: false }}>
        <ChangeDetailView
          store={store}
          projectId="proj-1"
          repoId="repo-1"
          oid={oid}
          onOpenDiff={onOpenDiff}
          commentsPort={null}
          commentDelivery={null}
        />
      </WholeScreenOwnerContext.Provider>
    </WholeScreenSlotsProvider>,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });

  // Simulate the Diff tab living in a detached separate OS window.
  act(() => {
    deliverFromPopout({
      type: "diff:alive",
      viewer: {
        instanceId: "diff-popout-1",
        changeKey,
        windowId: "popout-1",
        isPopout: true,
        filePath: "src/queue.ts",
      },
    });
  });

  // Pressing a file in Code changes routes into the detached window and does NOT open a second right-rail tab.
  const mainPane = screen.getByRole("region", { name: "Explained" });
  fireEvent.click(within(mainPane).getByRole("button", { name: /queue\.test\.ts/ }));
  expect(onOpenDiff).not.toHaveBeenCalled();
  expect(remoteReceived).toContainEqual(
    expect.objectContaining({
      type: "diff:select-file",
      target: expect.objectContaining({ changeKey, filePath: "src/queue.test.ts" }),
    }),
  );

  // Left rail is now showing changed files; pressing a file there ALSO routes to the detached window.
  const leftRail = screen.getByRole("navigation", { name: "Changed files" });
  fireEvent.click(within(leftRail).getByRole("button", { name: /extra\.ts/ }));
  expect(onOpenDiff).not.toHaveBeenCalled();
  expect(remoteReceived).toContainEqual(
    expect.objectContaining({
      type: "diff:select-file",
      target: expect.objectContaining({ changeKey, filePath: "src/extra.ts" }),
    }),
  );

  // Toggling Viewed in the detached window syncs the green check into the left rail and Code changes list.
  act(() => {
    deliverFromPopout({
      type: "diff:viewed",
      changeKey,
      paths: ["src/extra.ts"],
    });
  });
  await waitFor(() => expect(leftRail.querySelector(".chg-fr-chk")).toBeTruthy());

  // Closing the detached window restores the project rail, and the next file click opens back in the right rail.
  act(() => {
    deliverFromPopout({
      type: "diff:closed",
      instanceId: "diff-popout-1",
      changeKey,
    });
  });
  await screen.findByTestId("project-rail");

  fireEvent.click(screen.getByRole("button", { name: /queue\.ts/ }));
  expect(onOpenDiff).toHaveBeenCalledTimes(1);
  expect(onOpenDiff).toHaveBeenLastCalledWith(
    expect.objectContaining({ filePath: "src/queue.ts", title: "queue.ts" }),
  );
});

it("omits +0 and -0 in file counts, totals, left rail, and diff header", async () => {
  const oid = "deadbeef11110000000000000000000000000000";
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "change_detail") {
      return makeDetail(oid, {
        additions: 10,
        deletions: 0,
        files: [
          {
            path: "src/addedOnly.ts",
            name: "addedOnly.ts",
            directory: "src",
            oldPath: null,
            additions: 10,
            deletions: 0,
            binary: false,
            isTest: false,
          },
          {
            path: "src/removedOnly.ts",
            name: "removedOnly.ts",
            directory: "src",
            oldPath: null,
            additions: 0,
            deletions: 4,
            binary: false,
            isTest: false,
          },
        ],
      });
    }
    if (verb === "change_diff") {
      return {
        changeKey: `repo-1:merge:${oid}`,
        truncated: false,
        files: [
          {
            path: String(args.path || "src/addedOnly.ts"),
            name: String(args.path || "src/addedOnly.ts").split("/").at(-1) || "addedOnly.ts",
            directory: "src",
            binary: false,
            isTest: false,
            movedLines: 0,
            truncated: false,
            hunks: [
              {
                oldStart: 1,
                newStart: 1,
                truncated: false,
                lines: [{ kind: "add", oldLine: null, newLine: 1, text: "export const ok = true;" }],
              },
            ],
          },
        ],
      };
    }
    return {};
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("addedOnly.ts");
  expect(screen.queryByText("+0")).toBeNull();
  expect(screen.queryByText("−0")).toBeNull();
  expect(screen.queryByText("-0")).toBeNull();

  // Open the diff pane for the additions-only file and verify +0 / -0 stay absent there too.
  fireEvent.click(screen.getByRole("button", { name: /addedOnly\.ts/ }));
  await screen.findByRole("button", { name: "Split" });
  expect(screen.queryByText("+0")).toBeNull();
  expect(screen.queryByText("−0")).toBeNull();
  expect(screen.queryByText("-0")).toBeNull();
});

it("orders sections Ticket, Summary, Review, Tests, Code changes and gates Pass/Stop behind Review it myself", async () => {
  const oid = "1234567890abcdef1234567890abcdef12345678";
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(oid, {
        verdicts: [],
        reviewerId: null,
        reviewerName: null,
      });
    }
    return {};
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  const { container } = render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  const sectionHeadings = [...container.querySelectorAll(".chg-section > h2, .chg-section > .chg-h > h2")].map(
    (el) => el.textContent?.trim(),
  );
  expect(sectionHeadings.filter((h) => ["Ticket", "Summary", "Review", "Tests", "Code changes"].includes(h || ""))).toEqual([
    "Ticket",
    "Summary",
    "Review",
    "Tests",
    "Code changes",
  ]);

  // Default review state: no bright Pass it button, shows No reviewer yet + quiet Review it myself.
  expect(screen.getByText("No reviewer yet.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Pass it" })).toBeNull();
  const selfBtn = screen.getByRole("button", { name: "Review it myself" });
  expect(selfBtn.className).not.toContain("chg-btn-main");

  fireEvent.click(selfBtn);
  expect(screen.getByRole("button", { name: "Pass it" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stop it" })).toBeTruthy();
});

it("lists the four files with the most changed lines and opens the rest on request", async () => {
  const oid = "b1e2d3c4b5a697887766554433221100aabbccdd";
  const base = makeDetail(oid);
  const files = Array.from({ length: 9 }, (_, at) => ({ ...base.files[0], path: `src/part${at}.ts`, name: `part${at}.ts`, additions: at * 10, deletions: 0 }));
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") return { ...base, files };
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: async () => ({ close() {} }) } } as never);
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} />);

  const names = () => [...document.querySelectorAll(".chg-fl-row b[title]")].map((b) => b.textContent);
  fireEvent.click(await screen.findByRole("button", { name: "Show 5 more files" }));
  expect(names()).toHaveLength(9);
  fireEvent.click(screen.getByRole("button", { name: "Show fewer files" }));
  expect(names()).toEqual(["part5.ts", "part6.ts", "part7.ts", "part8.ts"]);
});

it("keeps what a reviewer said before behind one line", async () => {
  const oid = "a1e2d3c4b5a697887766554433221100aabbccdd";
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") return makeDetail(oid, {
      verdicts: [{
        actorId: "a_s_reviewer", actorName: "Peer", verdict: "pass", reason: "Both are repaired.", commentId: null, commentCount: 0, updatedAt: NOW,
        earlier: [
          { verdict: "stop", reason: "The reviewer is lost after a merge.", updatedAt: NOW - 200_000 },
          { verdict: "stop", reason: "A stop can be missed.", updatedAt: NOW - 100_000 },
          { verdict: "stop", reason: null, commentId: "thread-1", commentCount: 1, updatedAt: NOW - 300_000 },
        ],
      }],
    });
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: async () => ({ close() {} }) } } as never);
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} />);

  const line = await screen.findByText("3 earlier reviews");
  const fold = line.closest("details")!;
  expect(fold.open).toBe(false);
  expect(fold.textContent).not.toContain("Both are repaired.");
  expect([...fold.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["A stop can be missed.", "The reviewer is lost after a merge.", "See the comment"]);
  // A stop that was only a comment leads to it.
  fireEvent.click(screen.getByText("See the comment"));
  expect(await screen.findByRole("complementary", { name: "Comments" })).toBeTruthy();
});

it("assigns the builder and the reviewer by hand and gives the choice back to Lens", async () => {
  const oid = "c1e2d3c4b5a697887766554433221100aabbccdd";
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(oid, { makers: ["?"], agents: [], writtenByName: null, reviewerId: "a_peer", reviewerName: "Peer", reviewerChosen: true });
    }
    return verb === "change_diff" ? makeDiff() : { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: async () => ({ close() {} }) } } as never);
  const target = (id: string, label: string) => ({ linkId: `link-${id}`, label, state: "online" as const,
    recipient: { projectId: "proj-1", kind: "nexus-agent", source: "local", targetId: id } });
  const delivery = {
    targets: [target("a_peer", "Peer"), target("a_builder", "Builder")], rosterTargets: [target("a_guest", "Guest")],
    projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn(),
  };
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} commentDelivery={delivery as never} />);

  const press = async (name: string) =>
    fireEvent.pointerDown(await screen.findByRole("button", { name }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  await press("Assign a builder");
  expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Builder", "Peer", "Guest"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Builder" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("change_assign",
    { projectId: "proj-1", changeKey: `repo-1:merge:${oid}`, role: "builder", agentId: "a_builder" }));

  await press("Change the reviewer: Peer");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Let Lens find it again" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("change_assign",
    { projectId: "proj-1", changeKey: `repo-1:merge:${oid}`, role: "reviewer", agentId: null }));
});

it("says when the ticket could not take an assignment over, until somebody else is assigned", async () => {
  const oid = "e1e2d3c4b5a697887766554433221100aabbccdd";
  let reviewer = { reviewerId: "a_first", reviewerName: "First" };
  let changed = () => {};
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") return makeDetail(oid, { writtenByName: null, ...reviewer });
    if (verb === "change_assign") {
      reviewer = { reviewerId: "a_second", reviewerName: "Second" };
      return { ticketSyncWarning: "Assigned here. The ticket could not take it over: it is being changed." };
    }
    return verb === "change_diff" ? makeDiff() : { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: {
    subscribe: async (_lane: string, on: (event: unknown) => void) => {
      changed = () => on({ type: "changes.updated", payload: { projectId: "proj-1" } });
      return { close() {} };
    },
  } } as never);
  const target = (id: string, label: string) => ({ linkId: `link-${id}`, label, state: "online",
    recipient: { projectId: "proj-1", kind: "nexus-agent", source: "local", targetId: id } });
  const delivery = { targets: [target("a_first", "First"), target("a_second", "Second"), target("a_third", "Third")],
    projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn() };
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} commentDelivery={delivery as never} />);

  fireEvent.pointerDown(await screen.findByRole("button", { name: "Change the reviewer: First" }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Second" }));
  expect((await screen.findByText(/could not take it over/)).textContent).toContain("Choose again to repeat it.");

  // Somebody assigns another one meanwhile: the note is about nobody any more.
  reviewer = { reviewerId: "a_third", reviewerName: "Third" };
  act(() => changed());
  await screen.findByRole("button", { name: "Change the reviewer: Third" });
  expect(screen.queryByText(/could not take it over/)).toBeNull();
  expect(invoke.mock.calls.filter(([verb]) => verb === "change_assign")).toHaveLength(1);
});

it("asks nobody for anything on a merged change", async () => {
  const oid = "f2e2d3c4b5a697887766554433221100aabbccdd";
  const base = makeDetail(oid);
  const done = base.gates.find((gate) => gate.kind === "done")!;
  const invoke = vi.fn(async (verb: string) => verb === "change_detail" ? {
    ...base, merged: true, makers: ["?"], agents: [], writtenByName: null, verdicts: [], reviewerId: "a_peer", reviewerName: "Peer",
    tickets: [{ itemId: "i1", ref: "T-10", title: "Message queue", status: "done" }],
    gate: { gateId: done.id, gateName: done.name, stopped: false, stoppedBy: null, reason: "", turn: "", passedGateIds: base.gates.map(({ id }) => id) },
  } : verb === "change_diff" ? makeDiff() : { ok: true });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: async () => ({ close() {} }) } } as never);
  const delivery = { targets: [], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn() };
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} commentDelivery={delivery as never} />);

  expect(await screen.findByText("No review was recorded here.")).toBeTruthy();
  expect(screen.getByText("Maker not known")).toBeTruthy();
  for (const asked of [/is reviewing it/, /No reviewer yet/, /Review it myself/, /Assign a/, /Review by/]) expect(screen.queryByText(asked)).toBeNull();
});

it("tells two agents with one name apart by who they are", async () => {
  const oid = "d1e2d3c4b5a697887766554433221100aabbccdd";
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return makeDetail(oid, { makers: ["Maker"], agents: [{ id: "a_maker", name: "Maker" }], writtenByName: null, reviewerId: "a_peer", reviewerName: "Peer",
        verdicts: [{ actorId: "a_other_peer", actorName: "Peer", verdict: "pass", reason: null, commentId: null, commentCount: 0, updatedAt: NOW }] });
    }
    return verb === "change_diff" ? makeDiff() : { ok: true };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe: async () => ({ close() {} }) } } as never);
  const target = (id: string, state: "online" | "offline") => ({ linkId: `link-${id}`, label: "Peer", state,
    recipient: { projectId: "proj-1", kind: "nexus-agent", source: "local", targetId: id } });
  const delivery = { targets: [target("a_peer", "online"), target("a_other_peer", "offline")], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send: vi.fn() };
  render(<ChangeDetailView store={store} projectId="proj-1" repoId="repo-1" oid={oid} onBack={() => {}} commentDelivery={delivery as never} />);

  const key = await screen.findByRole("button", { name: "Change the reviewer: Peer" });
  // The other one passed it, not the one who is asked.
  expect(key.textContent).toBe("Review by Peer");
  fireEvent.pointerDown(key, { button: 0, ctrlKey: false, pointerType: "mouse" });
  const items = await screen.findAllByRole("menuitem");
  expect(items.map((item) => item.textContent)).toEqual(["Peer1, offline", "Peer2, online"]);
  expect(items.map((item) => Boolean(within(item).queryByLabelText("now")))).toEqual([false, true]);
  const [first, second] = items.map((item) => item.querySelector(".chg-assign-face")!.outerHTML);
  expect(first).not.toBe(second);
});

it("shows builder and reviewer attribution, importance and tags, and builder handover note", async () => {
  const oid = "f1e2d3c4b5a697887766554433221100aabbccdd";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        summary: "Routes reviewer comments to the right branch.",
        explanation: "Routes reviewer comments to the right branch.",
        writtenBy: "a_s_reviewer",
        writtenByName: "Peer",
        importance: "normal",
        tag: "normal",
        tags: ["Reviews", "Branches"],
        builderNote: "Kept backwards compatibility with older branches.",
        builderNoteBy: "a_s_maker",
        builderNoteByName: "Builder",
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(screen.getByText(/Built by/i).textContent).toMatch(/^Built by \w+$/);
  expect(screen.getByText(/Explained by/).textContent).toContain("Peer");
  expect(screen.getByText("Major")).toBeTruthy();
  expect(screen.getByText("Reviews")).toBeTruthy();
  expect(screen.getByText("Branches")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Note from Builder" })).toBeTruthy();
  expect(screen.getByText("Kept backwards compatibility with older branches.")).toBeTruthy();
});

it("renders build tool runs under Tests instead of Nothing attached yet", async () => {
  const oid = "11223344556677889900aabbccddeeff00112233";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        proofs: [],
        builds: [
          {
            id: "b1",
            key: "run-1",
            label: "changes-unit-tests",
            state: "passed",
            by: "a_s_maker",
            byName: "Builder",
            startedAt: 1_700_000_000_000,
            finishedAt: 1_700_000_024_000,
            durationS: 24,
            logPath: "/tmp/changes-unit-tests.log",
          },
        ],
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(screen.queryByText("Nothing attached yet.")).toBeNull();
  expect(screen.getByText("changes-unit-tests")).toBeTruthy();
  expect(screen.getByText("passed in 24 s")).toBeTruthy();
  expect(screen.getByText("1 of 1")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Log" })).toBeTruthy();
});

it("shows a reviewer Needs you question on the change and answers it through the single store", async () => {
  const oid = "22334455667788990011aabbccddeeff11223344";
  const base = makeDetail(oid);
  const calls: Array<{ verb: string; payload: Record<string, unknown> }> = [];
  let answered = false;
  const invoke = vi.fn(async (verb: string, payload: Record<string, unknown>) => {
    calls.push({ verb, payload });
    if (verb === "change_detail") {
      return {
        ...base,
        needsYou: answered
          ? []
          : [
              {
                id: "ny_1",
                type: "action",
                reason: "Try it on your phone",
                detail: "Turn off Wi-Fi and open a chat.",
                agentId: "a_s_reviewer",
                agentName: "Peer",
                link: "lens://project/proj-1/change/repo-1/merge/" + oid,
                createdAt: 1_700_000_000_000,
              },
            ],
        gate: answered
          ? { gateId: "review", gateName: "Review", stopped: false, stoppedBy: null, reason: "Waiting for Peer", turn: "Peer", waitingForAnswer: false, passedGateIds: [] }
          : { gateId: "review", gateName: "Review", stopped: false, stoppedBy: null, reason: "Waits for your answer", turn: "You", waitingForAnswer: true, passedGateIds: [] },
      };
    }
    if (verb === "change_answer_needs_you") {
      answered = true;
      return { cleared: true };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("Try it on your phone");
  expect(screen.getByText("The same question stands in Needs you. One answer is enough.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Good" }));

  await waitFor(() => {
    expect(calls.some((c) => c.verb === "change_answer_needs_you" && c.payload.needsYouId === "ny_1" && c.payload.outcome === "good")).toBe(true);
  });
});

it("shows decision options instead of Good / Something is wrong and never resolves a decision with Good", async () => {
  const oid = "33445566778899001122aabbccddeeff22334455";
  const base = makeDetail(oid);
  const calls: Array<{ verb: string; payload: Record<string, unknown> }> = [];
  let answered = false;
  const invoke = vi.fn(async (verb: string, payload: Record<string, unknown>) => {
    calls.push({ verb, payload });
    if (verb === "change_detail") {
      return {
        ...base,
        needsYou: answered
          ? []
          : [
              {
                id: "decision:dec-7",
                type: "decision",
                reason: "Which rollout cadence should this branch use?",
                detail: "Choose before merging.",
                agentId: "a_s_reviewer",
                agentName: "Peer",
                link: "D-7",
                createdAt: 1_700_000_000_000,
                decisionRef: "D-7",
                decision: {
                  id: "dec-7",
                  ref: "D-7",
                  options: [
                    { key: "a", label: "Ship tonight", description: "Include in tonight's build.", recommended: true },
                    { key: "b", label: "Wait until morning", description: "Bundle tomorrow.", recommended: false },
                  ],
                  recommendedKey: "a",
                  recommendation: "Low risk.",
                  revision: 3,
                },
              },
            ],
      };
    }
    if (verb === "change_answer_decision") {
      answered = true;
      return { cleared: true, decisionRef: "D-7", agentNotified: true, agentNotifyError: null };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("Which rollout cadence should this branch use?");
  expect(screen.queryByRole("button", { name: "Good" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Something is wrong" })).toBeNull();
  expect(screen.getByRole("button", { name: /Ship tonight/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Open D-7" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /Wait until morning/ }));
  await waitFor(() => {
    expect(
      calls.some(
        (c) =>
          c.verb === "change_answer_decision" &&
          c.payload.decisionId === "dec-7" &&
          c.payload.expectedRevision === 3 &&
          c.payload.optionKey === "b",
      ),
    ).toBe(true);
  });
  expect(calls.some((c) => c.verb === "change_answer_needs_you")).toBe(false);
});

it("shows when the agent was not told and lets the user retry notification", async () => {
  const oid = "44556677889900112233aabbccddeeff33445566";
  const base = makeDetail(oid);
  const calls: Array<{ verb: string; payload: Record<string, unknown> }> = [];
  let answered = false;
  const invoke = vi.fn(async (verb: string, payload: Record<string, unknown>) => {
    calls.push({ verb, payload });
    if (verb === "change_detail") {
      return {
        ...base,
        needsYou: answered
          ? []
          : [
              {
                id: "ny_notify",
                type: "conversation",
                reason: "Confirm phone view",
                detail: "Check narrow layout.",
                agentId: "a_s_reviewer",
                agentName: "Peer",
                link: "lens://project/proj-1/change/repo-1/merge/" + oid,
                createdAt: 1_700_000_000_000,
              },
            ],
      };
    }
    if (verb === "change_answer_needs_you") {
      if (payload.retryNotifyOnly) {
        return { cleared: true, agentNotified: true, agentNotifyError: null };
      }
      answered = true;
      return { cleared: true, agentNotified: false, agentNotifyError: "No line to the agent." };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("Confirm phone view");
  fireEvent.click(screen.getByRole("button", { name: "Good" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("The agent was not told: No line to the agent.");

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => {
    expect(screen.queryByText(/The agent was not told/)).toBeNull();
  });
  expect(
    calls.some((c) => c.verb === "change_answer_needs_you" && c.payload.retryNotifyOnly === true),
  ).toBe(true);
});

it("never renders raw opaque agent ids on the change page", async () => {
  const oid = "55667788990011223344aabbccddeeff44556677";
  const rawId = "a_s_00112233445566778899aabbccddeeff";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        reviewerId: rawId,
        reviewerName: rawId,
        writtenBy: rawId,
        writtenByName: rawId,
        verdicts: [],
        needsYou: [],
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(document.body.textContent).toContain("An agent");
  expect(document.body.textContent).not.toContain(rawId);
});

it("shows what passing will close on the button, notes open sibling changes, and renders verdict ticket effects", async () => {
  const oid = "66778899001122334455aabbccddeeff55667788";
  const base = makeDetail(oid);
  let phase: "preview" | "passed_refused" = "preview";
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      if (phase === "preview") {
        return {
          ...base,
          verdicts: [],
          passPlan: {
            coreStatus: "clear",
            coreTicket: { itemId: "item-41", ref: "T-41", title: "Core story", status: "in_review" },
            ambiguousRefs: [],
            willClose: [
              { itemId: "item-41", ref: "T-41", isChild: false },
              { itemId: "item-42", ref: "T-42", isChild: true },
              { itemId: "item-43", ref: "T-43", isChild: true },
            ],
            keptOpen: [
              { ref: "T-44", otherCount: 1, message: "T-44 stays open, one more change is in review" },
            ],
            buttonLabel: "Pass and close T-41 and 2 child tickets",
            note: null,
          },
        };
      }
      return {
        ...base,
        verdicts: [
          {
            actorId: "operator",
            actorName: "You",
            verdict: "pass",
            reason: null,
            commentId: null,
            commentCount: 0,
            updatedAt: 1_700_000_050_000,
            ticketEffects: {
              action: "pass",
              coreStatus: "clear",
              coreRef: "T-41",
              closed: [
                { itemId: "item-41", ref: "T-41", isChild: false },
                { itemId: "item-42", ref: "T-42", isChild: true },
              ],
              keptOpen: [
                { ref: "T-44", otherCount: 1, message: "T-44 stays open, one more change is in review" },
              ],
              refused: [
                { ref: "T-43", message: "T-43 was not closed. The board refused it." },
              ],
            },
          },
        ],
      };
    }
    if (verb === "change_verdict") {
      phase = "passed_refused";
      return { ok: true };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("T-44 stays open, one more change is in review");
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  const passBtn = await screen.findByRole("button", { name: "Pass and close T-41 and 2 child tickets" });
  fireEvent.click(passBtn);

  await screen.findByText("Closed T-41 and 1 child ticket");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("T-43 was not closed. The board refused it.");
});

it("marks former reviewer stop as from before and still shows the current reviewer", async () => {
  const oid = "f0rmer567890abcdef1234567890abcdef123456";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        reviewerId: "a_s_rev_b",
        reviewerName: "ReviewerB",
        verdicts: [
          {
            actorId: "a_s_rev_a",
            actorName: "ReviewerA",
            verdict: "stop",
            reason: "Earlier finding.",
            commentId: null,
            commentCount: 0,
            fromBefore: true,
            updatedAt: 1_700_000_050_000,
          },
        ],
        gate: {
          ...base.gate,
          stopped: false,
          stoppedBy: null,
          reason: "Waiting for ReviewerB",
          turn: "ReviewerB",
          formerStopNote: "Stopped by ReviewerA before; no longer holds this change.",
        },
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText(/\(from before\)/);
  expect(screen.getByText("No longer holds this change.")).toBeTruthy();
  expect(screen.getByText(/is reviewing it/).textContent).toBe("ReviewerB is reviewing it");
});

it("offers Mark as tested, Mark as merged, and Take it back from the stage track without touching Review", async () => {
  const oid = "57a9e1234567890abcdef1234567890abcdef123";
  let currentDetail: ChangeDetail = {
    ...makeDetail(oid),
    kind: "branch",
    changeKey: "repo-1:branch:feat/t10-stage-track",
    branch: "feat/t10-stage-track",
    merged: false,
    endedAt: null,
    gateEvents: {},
    gate: {
      gateId: "tests",
      gateName: "Tests",
      stopped: true,
      stoppedBy: null,
      reason: "1 test run failed",
      turn: "Maker",
      passedGateIds: ["review"],
    },
  };
  const gateCalls: Array<Record<string, unknown>> = [];
  const invoke = vi.fn(async (verb: string, body?: Record<string, unknown>) => {
    if (verb === "change_detail") return currentDetail;
    if (verb === "change_diff") return makeDiff();
    if (verb === "change_gate_event") {
      gateCalls.push(body ?? {});
      if (body?.gateId === "tests" && !body?.undo) {
        currentDetail = {
          ...currentDetail,
          gateEvents: { tests: { at: NOW - 60_000, by: "operator", byName: "You", manual: true } },
          gate: {
            gateId: "install",
            gateName: "Merge",
            stopped: false,
            stoppedBy: null,
            reason: "Waiting at Merge",
            turn: "",
            passedGateIds: ["review", "tests"],
          },
        };
      } else if (body?.gateId === "install" && !body?.undo) {
        currentDetail = {
          ...currentDetail,
          gateEvents: {
            ...currentDetail.gateEvents,
            install: { at: NOW - 30_000, by: "operator", byName: "You", manual: true },
          },
          gate: {
            gateId: "done",
            gateName: "Merged",
            stopped: false,
            stoppedBy: null,
            reason: "",
            turn: "",
            passedGateIds: ["review", "tests", "install", "done"],
          },
        };
      } else if (body?.gateId === "install" && body?.undo) {
        const nextEvents = { ...currentDetail.gateEvents };
        delete nextEvents.install;
        currentDetail = {
          ...currentDetail,
          gateEvents: nextEvents,
          gate: {
            gateId: "install",
            gateName: "Merge",
            stopped: false,
            stoppedBy: null,
            reason: "Waiting at Merge",
            turn: "",
            passedGateIds: ["review", "tests"],
          },
        };
      }
      return { note: {} };
    }
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/t10-stage-track"
      onBack={() => {}}
    />,
  );

  const track = await screen.findByRole("list", { name: "Where it stands" });
  // Review and Released stay non-interactive; Tests is interactive because it is next.
  expect(within(track).queryByRole("button", { name: "Review" })).toBeNull();
  expect(within(track).queryByRole("button", { name: "Merged" })).toBeNull();
  fireEvent.click(within(track).getByRole("button", { name: "Tests" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark as tested" }));

  await waitFor(() => {
    expect(gateCalls).toContainEqual({
      projectId: "proj-1",
      changeKey: "repo-1:branch:feat/t10-stage-track",
      gateId: "tests",
    });
  });

  await screen.findByText(/Marked as tested by/);
  fireEvent.click(within(track).getByRole("button", { name: "Merge" }));
  fireEvent.click(await screen.findByRole("button", { name: "Mark as merged" }));

  await waitFor(() => {
    expect(gateCalls).toContainEqual({
      projectId: "proj-1",
      changeKey: "repo-1:branch:feat/t10-stage-track",
      gateId: "install",
    });
  });

  await screen.findByText(/Marked as merged by/);
  // While manual Merge is still marked, Tests cannot be taken back first.
  expect(within(track).queryByRole("button", { name: "Tests" })).toBeNull();
  fireEvent.click(within(track).getByRole("button", { name: "Merge" }));
  fireEvent.click(await screen.findByRole("button", { name: "Take it back" }));

  await waitFor(() => {
    expect(gateCalls).toContainEqual({
      projectId: "proj-1",
      changeKey: "repo-1:branch:feat/t10-stage-track",
      gateId: "install",
      undo: true,
    });
  });

  // Once Merge is taken back, Tests can be taken back again.
  expect(await within(track).findByRole("button", { name: "Tests" })).toBeTruthy();
});

it("displays mergeCloseEffects when a stopped change was merged anyway", async () => {
  const oid = "57099ed01234567890abcdef1234567890abcdef";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        mergeCloseEffects: {
          action: "merge",
          handled: true,
          stopped: true,
          closed: [],
          keptOpen: [],
          refused: [],
          note: "This change was merged while stopped, so no ticket was closed.",
        },
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByText("This change was merged while stopped, so no ticket was closed.");
});

it("loads detail first with Pass disabled until change_files arrives, retries on files failure, and re-reads on headOid mismatch", async () => {
  const firstOid = "a111111111111111111111111111111111111111";
  const secondOid = "b222222222222222222222222222222222222222";
  let detailCalls = 0;
  let filesCalls = 0;
  let resolveFiles: ((val: unknown) => void) | null = null;
  let rejectFiles: ((err: Error) => void) | null = null;

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      detailCalls += 1;
      const head = detailCalls === 1 ? firstOid : secondOid;
      return makeDetail(head, {
        kind: "branch",
        changeKey: "repo-1:branch:feat/split-open",
        oid: head,
        shortOid: head.slice(0, 9),
        headOid: head,
        branchTipOid: head,
        branch: "feat/split-open",
        merged: false,
        verdicts: [],
        reviewerId: "operator",
        reviewerName: "You",
        filesLoaded: args.includeFiles === false ? false : true,
        files: [],
        filesCount: null,
        additions: null,
        deletions: null,
        children: [],
        passPlan: null,
      });
    }
    if (verb === "change_files") {
      filesCalls += 1;
      return await new Promise((resolve, reject) => {
        resolveFiles = resolve;
        rejectFiles = reject;
      });
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/split-open"
      onBack={() => {}}
    />,
  );

  // First read renders immediately while files are still reading; Pass stays disabled.
  await screen.findByText("Reading changed files…");
  const readingPassBtn = await screen.findByRole("button", { name: "Still reading…" });
  expect((readingPassBtn as HTMLButtonElement).disabled).toBe(true);

  // Simulate failed second read -> inline Try again appears in place of Code changes.
  await waitFor(() => expect(rejectFiles).not.toBeNull());
  act(() => {
    rejectFiles!(new Error("Files read timed out"));
    rejectFiles = null;
    resolveFiles = null;
  });
  await screen.findByText("Files read timed out");
  const retryButtons = await screen.findAllByRole("button", { name: "Try again" });
  expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(true);

  // Retry returns a newer headOid -> UI refuses to mix states and triggers a clean re-read.
  fireEvent.click(retryButtons[0]);
  await waitFor(() => expect(resolveFiles).not.toBeNull());
  act(() => {
    resolveFiles!({
      changeKey: "repo-1:branch:feat/split-open",
      headOid: secondOid,
      baseOid: "0".repeat(40),
      filesLoaded: true,
      files: [],
      filesCount: 0,
      filesTruncated: false,
      nextCursor: null,
      additions: 0,
      deletions: 0,
      children: [],
      passPlan: null,
    });
    resolveFiles = null;
  });

  // Coherent re-read settles with matching secondOid -> files populate and Pass enables with passPlan label.
  await waitFor(() => expect(detailCalls).toBe(2));
  await waitFor(() => expect(resolveFiles).not.toBeNull());
  act(() => {
    resolveFiles!({
      changeKey: "repo-1:branch:feat/split-open",
      headOid: secondOid,
      baseOid: "0".repeat(40),
      filesLoaded: true,
      files: [
        {
          path: "src/fast.ts",
          name: "fast.ts",
          directory: "src",
          oldPath: null,
          additions: 12,
          deletions: 3,
          binary: false,
          isTest: false,
        },
      ],
      filesCount: 1,
      filesTruncated: false,
      nextCursor: null,
      additions: 12,
      deletions: 3,
      children: [],
      passPlan: {
        coreStatus: "clear",
        coreTicket: { itemId: "item-1", ref: "T-42", title: "Fast open", status: "in_review" },
        ambiguousRefs: [],
        willClose: [{ itemId: "item-1", ref: "T-42", isChild: false }],
        keptOpen: [],
        buttonLabel: "Pass and close T-42",
        note: null,
      },
    });
  });

  await screen.findByRole("button", { name: /fast\.ts/ });
  const readyPassBtn = await screen.findByRole("button", { name: "Pass and close T-42" });
  expect((readyPassBtn as HTMLButtonElement).disabled).toBe(false);
  expect(filesCalls).toBe(3);
});

it("shows merged another way notice and lets users mark a branch merged or not needed and take it back", async () => {
  const oid = "c333333333333333333333333333333333333333";
  const viaOid = "d444444444444444444444444444444444444444";
  const resolveCalls: Array<Record<string, unknown>> = [];
  let mode: "open" | "merged" | "not_needed" = "open";

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(oid, {
        kind: "branch",
        changeKey: "repo-1:branch:fix/manual-branch",
        oid,
        shortOid: oid.slice(0, 9),
        headOid: oid,
        branchTipOid: oid,
        branch: "fix/manual-branch",
        merged: mode === "merged",
        mergedAnotherWay:
          mode === "merged"
            ? {
                method: "manual",
                viaOid,
                viaShortOid: viaOid.slice(0, 9),
                viaChangeKey: null,
                viaTitle: null,
                reason: "Included in refactor",
                by: "operator",
                byName: "You",
                at: NOW,
              }
            : null,
        notNeeded:
          mode === "not_needed"
            ? {
                reason: "Superseded",
                by: "operator",
                byName: "You",
                at: NOW,
              }
            : null,
        verdicts: [],
      });
    }
    if (verb === "change_resolve") {
      resolveCalls.push(args);
      if (args.resolution === "merged") mode = "merged";
      else if (args.resolution === "not_needed") mode = "not_needed";
      else mode = "open";
      return { note: {} };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="fix/manual-branch"
      onBack={() => {}}
    />,
  );

  // Open branch offers Mark as merged and Not needed any more.
  fireEvent.click(await screen.findByRole("button", { name: "Mark as merged" }));
  fireEvent.change(screen.getByLabelText("Commit or change it came in with"), {
    target: { value: viaOid },
  });
  fireEvent.change(screen.getByLabelText("Optional note"), {
    target: { value: "Included in refactor" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Mark as merged" }));

  await waitFor(() =>
    expect(resolveCalls).toContainEqual({
      projectId: "proj-1",
      changeKey: "repo-1:branch:fix/manual-branch",
      resolution: "merged",
      via: viaOid,
      reason: "Included in refactor",
      expectedHeadOid: oid,
    }),
  );

  await screen.findByText(/came in another way/);
  await screen.findByText(viaOid.slice(0, 9));

  // Taking it back restores the open actions.
  fireEvent.click(screen.getByRole("button", { name: "Take it back" }));
  await waitFor(() =>
    expect(resolveCalls).toContainEqual({
      projectId: "proj-1",
      changeKey: "repo-1:branch:fix/manual-branch",
      resolution: "clear",
      expectedHeadOid: oid,
    }),
  );
  await screen.findByRole("button", { name: "Not needed any more" });
});

it("disables Pass on pending or failed refresh, binds reads to base and head, and sends expectedHeadOid on verdict", async () => {
  const baseFirst = "1".repeat(40);
  const headFirst = "a".repeat(40);
  let onEvent: ((event: unknown) => void) | null = null;
  let detailDeferred: ((val: unknown) => void) | null = null;
  let detailReject: ((err: Error) => void) | null = null;
  let filesDeferred: ((val: unknown) => void) | null = null;
  let filesReject: ((err: Error) => void) | null = null;
  let detailCalls = 0;
  let filesCalls = 0;
  const filesArgs: Array<Record<string, unknown>> = [];
  const verdictArgs: Array<Record<string, unknown>> = [];

  const buildSplitDetail = () =>
    makeDetail(headFirst, {
      kind: "branch",
      changeKey: "repo-1:branch:feat/refresh-guard",
      oid: headFirst,
      shortOid: headFirst.slice(0, 9),
      baseOid: baseFirst,
      headOid: headFirst,
      branchTipOid: headFirst,
      branch: "feat/refresh-guard",
      merged: false,
      verdicts: [],
      reviewerId: "operator",
      reviewerName: "You",
      filesLoaded: false,
      files: [],
      filesCount: null,
      additions: null,
      deletions: null,
      children: [],
      passPlan: null,
    });

  const buildFilesPayload = (buttonLabel: string) => ({
    changeKey: "repo-1:branch:feat/refresh-guard",
    headOid: headFirst,
    baseOid: baseFirst,
    filesLoaded: true,
    files: [
      {
        path: "src/guard.ts",
        name: "guard.ts",
        directory: "src",
        oldPath: null,
        additions: 5,
        deletions: 1,
        binary: false,
        isTest: false,
      },
    ],
    filesCount: 1,
    filesTruncated: false,
    nextCursor: null,
    additions: 5,
    deletions: 1,
    children: [],
    passPlan: {
      coreStatus: "clear",
      coreTicket: { itemId: "item-9", ref: "T-99", title: "Guard", status: "in_review" },
      ambiguousRefs: [],
      willClose: [{ itemId: "item-9", ref: "T-99", isChild: false }],
      keptOpen: [],
      buttonLabel,
      note: null,
    },
  });

  const invoke = vi.fn(async (verb: string, args: Record<string, unknown>) => {
    if (verb === "change_detail") {
      detailCalls += 1;
      if (detailCalls === 1) return buildSplitDetail();
      return await new Promise((resolve, reject) => {
        detailDeferred = resolve;
        detailReject = reject;
      });
    }
    if (verb === "change_files") {
      filesCalls += 1;
      filesArgs.push(args);
      if (filesCalls === 1) return buildFilesPayload("Pass and close T-99");
      return await new Promise((resolve, reject) => {
        filesDeferred = resolve;
        filesReject = reject;
      });
    }
    if (verb === "change_verdict") {
      verdictArgs.push(args);
      throw new Error("New commits arrived on this change since you opened it.");
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });

  const subscribe = vi.fn(async (_lane: string, listener: (event: unknown) => void) => {
    onEvent = listener;
    return { close: vi.fn() };
  });
  const store = createChangesStore({ backend: { invoke }, lanes: { subscribe } } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/refresh-guard"
      onBack={() => {}}
    />,
  );

  // Initial load binds change_files to baseOid and headOid and enables Pass once settled.
  const initialPassBtn = (await screen.findByRole("button", {
    name: "Pass and close T-99",
  })) as HTMLButtonElement;
  expect(initialPassBtn.disabled).toBe(false);
  expect(filesArgs[0]).toMatchObject({ baseOid: baseFirst, headOid: headFirst });

  // Trigger live refresh: while detail refresh is pending, files remain visible and Pass disables immediately.
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "git_refs_changed" } });
  });
  await waitFor(() => expect(detailDeferred).not.toBeNull());
  expect(screen.getByRole("button", { name: /guard\.ts/ })).toBeTruthy();
  const pendingDetailPassBtn = screen.getByRole("button", {
    name: "Still reading…",
  }) as HTMLButtonElement;
  expect(pendingDetailPassBtn.disabled).toBe(true);

  // Resolve detail refresh (filesLoaded=false): Pass MUST stay disabled while files refresh is pending.
  act(() => {
    detailDeferred!(buildSplitDetail());
    detailDeferred = null;
    detailReject = null;
  });
  await waitFor(() => expect(filesDeferred).not.toBeNull());
  expect(screen.getByRole("button", { name: /guard\.ts/ })).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Still reading…" }) as HTMLButtonElement).disabled,
  ).toBe(true);

  // Fail files refresh: Pass MUST remain disabled and retry banner appears.
  act(() => {
    filesReject!(new Error("Refresh files failed"));
    filesDeferred = null;
    filesReject = null;
  });
  await screen.findByText("Refresh files failed");
  expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(true);

  // Retry files refresh and return passPlanError: Pass MUST still stay disabled with Try again.
  fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
  await waitFor(() => expect(filesDeferred).not.toBeNull());
  act(() => {
    filesDeferred!({
      ...buildFilesPayload("Pass it"),
      passPlan: null,
      passPlanError: "Could not check which tickets this closes. Try again.",
    });
    filesDeferred = null;
    filesReject = null;
  });
  await screen.findByText("Could not check which tickets this closes. Try again.");
  expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(true);

  // Retry again and succeed with updated passPlan -> Pass enables again.
  fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
  await waitFor(() => expect(filesDeferred).not.toBeNull());
  act(() => {
    filesDeferred!(buildFilesPayload("Pass it"));
    filesDeferred = null;
    filesReject = null;
  });
  await waitFor(() => {
    const btn = screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  // Trigger another refresh and fail detail itself -> Pass disables while refresh error is active.
  act(() => {
    onEvent?.({ payload: { projectId: "proj-1", reason: "git_refs_changed" } });
  });
  await waitFor(() => expect(detailReject).not.toBeNull());
  act(() => {
    detailReject!(new Error("Refresh detail failed"));
    detailDeferred = null;
    detailReject = null;
  });
  await screen.findByText("Refresh detail failed");
  expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(true);

  // Recover via Try again on refresh error -> Pass enables and sends expectedHeadOid on click.
  fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]);
  await waitFor(() => expect(detailDeferred).not.toBeNull());
  act(() => {
    detailDeferred!(buildSplitDetail());
    detailDeferred = null;
    detailReject = null;
  });
  await waitFor(() => expect(filesDeferred).not.toBeNull());
  act(() => {
    filesDeferred!(buildFilesPayload("Pass it"));
    filesDeferred = null;
    filesReject = null;
  });
  await waitFor(() => {
    const btn = screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  await waitFor(() => expect(verdictArgs).toHaveLength(1));
  expect(verdictArgs[0]).toMatchObject({
    projectId: "proj-1",
    changeKey: "repo-1:branch:feat/refresh-guard",
    verdict: "pass",
    expectedHeadOid: headFirst,
  });
  await screen.findByText("New commits arrived on this change since you opened it.");
});

it("sends expectedHeadOid on verdict withdraw and resolution clear from the detail view", async () => {
  const headOid = "9".repeat(40);
  const verdictCalls: Array<Record<string, unknown>> = [];
  const resolveCalls: Array<Record<string, unknown>> = [];

  const invoke = vi.fn(async (verb: string, payload?: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return {
        ...makeDetail(headOid),
        kind: "branch",
        branch: "feat/pin-undo",
        changeKey: "repo-1:branch:feat/pin-undo",
        headOid,
        baseOid: "0".repeat(40),
        merged: false,
        filesLoaded: true,
        verdicts: [
          {
            actorId: "operator",
            actorName: "You",
            verdict: "pass",
            commitOid: headOid,
            at: 1_700_000_000_000,
          },
        ],
        notNeeded: {
          reason: "Superseded",
          byName: "You",
          at: 1_700_000_000_100,
        },
      };
    }
    if (verb === "change_verdict") {
      verdictCalls.push(payload ?? {});
      return { ok: true };
    }
    if (verb === "change_resolve") {
      resolveCalls.push(payload ?? {});
      return { ok: true };
    }
    return { ok: true };
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/pin-undo"
      onOpenDiff={vi.fn()}
      commentsPort={null}
      commentDelivery={null}
    />,
  );

  const undoButtons = await screen.findAllByRole("button", { name: "Take it back" });
  expect(undoButtons.length).toBe(2);

  fireEvent.click(undoButtons[0]);
  await waitFor(() => expect(verdictCalls).toHaveLength(1));
  expect(verdictCalls[0]).toMatchObject({
    changeKey: "repo-1:branch:feat/pin-undo",
    verdict: "withdraw",
    expectedHeadOid: headOid,
  });

  fireEvent.click(undoButtons[1]);
  await waitFor(() => expect(resolveCalls).toHaveLength(1));
  expect(resolveCalls[0]).toMatchObject({
    changeKey: "repo-1:branch:feat/pin-undo",
    resolution: "clear",
    expectedHeadOid: headOid,
  });
});

it("renders builder plan details, PM architecture approval gate, and shared reviewer checklist", async () => {
  const headOid = "d".repeat(40);
  const verdictCalls: Array<Record<string, unknown>> = [];
  const archCalls: Array<Record<string, unknown>> = [];
  let archApproved = false;

  const invoke = vi.fn(async (verb: string, payload?: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(headOid, {
        kind: "branch",
        branch: "feat/bridge-route",
        changeKey: "repo-1:branch:feat/bridge-route",
        merged: false,
        filesLoaded: true,
        diagram: "flowchart LR\n  UI --> Bridge",
        existingUsed: ["sharedThemeTokens"],
        rulesChecked: [
          {
            rule: "UI design tokens",
            link: "src/ui/design/tokens",
            status: "followed",
          },
        ],
        changesArchitecture: true,
        architectureNote: "Introduces a new bridge boundary.",
        planRevision: 1,
        architectureApproval: archApproved
          ? { decision: "approved", by: "operator", byName: "You", at: NOW - 1000, planRevision: 1 }
          : null,
        initialPlan: {
          title: "Initial bridge plan",
          summary: "Original plan before coding.",
          diagram: "flowchart LR\n  A --> B",
          changesArchitecture: true,
          architectureNote: "Introduces a new bridge boundary.",
          writtenByName: "Maker",
          role: "builder",
          writtenAt: NOW - 120_000,
        },
        revisions: [
          {
            byName: "Maker",
            role: "builder",
            fields: ["title", "diagram"],
            at: NOW - 120_000,
          },
        ],
        reviewChecklist: [
          { id: "right_way", number: 1, title: "Right way?", prompt: "Is it needed?" },
          { id: "as_planned", number: 2, title: "As planned?", prompt: "Matches plan?" },
          { id: "does_it_hold", number: 3, title: "Does it hold?", prompt: "Edge cases?" },
          { id: "proof", number: 4, title: "Proof?", prompt: "Verified?" },
          { id: "side_effects", number: 5, title: "Side effects?", prompt: "Other callers?" },
          {
            id: "architecture_claim",
            number: 6,
            title: "Architecture change true?",
            prompt: "Does the answer match the code?",
          },
        ],
        verdicts: [],
      });
    }
    if (verb === "change_architecture_approval") {
      archCalls.push(payload ?? {});
      archApproved = payload?.decision === "approved";
      return { ok: true };
    }
    if (verb === "change_verdict") {
      verdictCalls.push(payload ?? {});
      return { ok: true };
    }
    return { ok: true };
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/bridge-route"
      onOpenDiff={vi.fn()}
      commentsPort={null}
      commentDelivery={null}
    />,
  );

  expect(await screen.findByText(/UI --> Bridge/)).toBeTruthy();
  expect(screen.getByText("sharedThemeTokens")).toBeTruthy();
  expect(screen.getByText("UI design tokens")).toBeTruthy();
  const archSection = screen.getByLabelText("Architecture impact");
  expect(within(archSection).getByText(/Introduces a new bridge boundary/)).toBeTruthy();
  expect(screen.getByText(/First plan \(before building\)/)).toBeTruthy();
  expect(screen.getByText("1 document edit")).toBeTruthy();

  // Open self-review form: Pass it is disabled until architecture plan is approved.
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  const passBtnBefore = screen.getByRole("button", { name: "Pass it" });
  expect((passBtnBefore as HTMLButtonElement).disabled).toBe(true);

  // Approve the architecture plan (bound to planRevision=1).
  fireEvent.click(screen.getByRole("button", { name: "Approve plan" }));
  await waitFor(() => expect(archCalls).toHaveLength(1));
  expect(archCalls[0]).toMatchObject({
    projectId: "proj-1",
    changeKey: "repo-1:branch:feat/bridge-route",
    decision: "approved",
    expectedPlanRevision: 1,
  });
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(false),
  );

  // Incomplete checklist blocks Pass it with an alert.
  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Answer all review checklist points/);
  expect(verdictCalls).toHaveLength(0);

  // Selecting "No" on any item disables Pass it even when a reason is provided.
  const rightWayGroup = screen.getByRole("group", { name: "Right way?" });
  fireEvent.click(within(rightWayGroup).getByRole("button", { name: "No" }));
  fireEvent.change(screen.getByLabelText("Right way? detail"), {
    target: { value: "Uses direct call instead of adapter" },
  });
  expect((screen.getByRole("button", { name: "Pass it" }) as HTMLButtonElement).disabled).toBe(true);

  // Switch Right way? to Yes, fill remaining 4 with Yes, leave Architecture change true? Not checked without reason.
  fireEvent.click(within(rightWayGroup).getByRole("button", { name: "Yes" }));
  for (const label of ["As planned?", "Does it hold?", "Proof?", "Side effects?"]) {
    fireEvent.click(within(screen.getByRole("group", { name: label })).getByRole("button", { name: "Yes" }));
  }
  const archGroup = screen.getByRole("group", { name: "Architecture change true?" });
  fireEvent.click(within(archGroup).getByRole("button", { name: "Not checked" }));
  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Architecture change true/);
  expect(verdictCalls).toHaveLength(0);

  // Adding a reason for Not checked allows Pass it with all six checklist answers and expectedPlanRevision.
  fireEvent.change(screen.getByLabelText("Architecture change true? detail"), {
    target: { value: "Checked boundary doc only" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  await waitFor(() => expect(verdictCalls).toHaveLength(1));
  expect(verdictCalls[0]).toMatchObject({
    verdict: "pass",
    expectedPlanRevision: 1,
    checklist: [
      { id: "right_way", title: "Right way?", answer: "yes" },
      { id: "as_planned", title: "As planned?", answer: "yes" },
      { id: "does_it_hold", title: "Does it hold?", answer: "yes" },
      { id: "proof", title: "Proof?", answer: "yes" },
      { id: "side_effects", title: "Side effects?", answer: "yes" },
      {
        id: "architecture_claim",
        title: "Architecture change true?",
        answer: "not_checked",
        detail: "Checked boundary doc only",
      },
    ],
  });
});

it("resets checklist draft when planRevision or headOid refreshes on the same change", async () => {
  let headOid = "e".repeat(40);
  let planRevision = 1;
  const verdictCalls: Array<Record<string, unknown>> = [];
  let onLaneEvent: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null;

  const invoke = vi.fn(async (verb: string, payload?: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(headOid, {
        kind: "branch",
        branch: "feat/rev-reset",
        changeKey: "repo-1:branch:feat/rev-reset",
        headOid,
        branchTipOid: headOid,
        merged: false,
        filesLoaded: true,
        changesArchitecture: true,
        architectureNote: `Plan revision ${planRevision}`,
        planRevision,
        architectureApproval: {
          decision: "approved",
          by: "operator",
          byName: "You",
          at: NOW - 1000,
          planRevision,
        },
        reviewChecklist: [
          { id: "right_way", number: 1, title: "Right way?", prompt: "Is it needed?" },
          { id: "as_planned", number: 2, title: "As planned?", prompt: "Matches plan?" },
          { id: "does_it_hold", number: 3, title: "Does it hold?", prompt: "Edge cases?" },
          { id: "proof", number: 4, title: "Proof?", prompt: "Verified?" },
          { id: "side_effects", number: 5, title: "Side effects?", prompt: "Other callers?" },
          {
            id: "architecture_claim",
            number: 6,
            title: "Architecture change true?",
            prompt: "Matches code?",
          },
        ],
        verdicts: [],
      });
    }
    if (verb === "change_verdict") {
      verdictCalls.push(payload ?? {});
      return { ok: true };
    }
    return { ok: true };
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: {
      subscribe: async (_lane: string, cb: (event: { type: string; data?: Record<string, unknown> }) => void) => {
        onLaneEvent = cb;
        return { close() {} };
      },
    },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/rev-reset"
      onOpenDiff={vi.fn()}
      commentsPort={null}
      commentDelivery={null}
    />,
  );

  expect(await screen.findByText(/Plan revision 1/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  const labels = [
    "Right way?",
    "As planned?",
    "Does it hold?",
    "Proof?",
    "Side effects?",
    "Architecture change true?",
  ];
  for (const label of labels) {
    fireEvent.click(within(screen.getByRole("group", { name: label })).getByRole("button", { name: "Yes" }));
  }

  // Same change refreshes to approved planRevision 2: old rev-1 answers must be cleared.
  planRevision = 2;
  await act(async () => {
    onLaneEvent?.({
      type: "change.updated",
      data: { projectId: "proj-1", changeKey: "repo-1:branch:feat/rev-reset" },
    });
  });
  expect(await screen.findByText(/Plan revision 2/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Answer all review checklist points/);
  expect(verdictCalls).toHaveLength(0);

  // Refill answers at rev 2, then a new commit arrives (headOid advances): answers must clear again.
  for (const label of labels) {
    fireEvent.click(within(screen.getByRole("group", { name: label })).getByRole("button", { name: "Yes" }));
  }
  headOid = "f".repeat(40);
  await act(async () => {
    onLaneEvent?.({
      type: "change.updated",
      data: { projectId: "proj-1", changeKey: "repo-1:branch:feat/rev-reset" },
    });
  });
  await waitFor(() => {
    const rightWayYes = within(screen.getByRole("group", { name: "Right way?" })).getByRole("button", { name: "Yes" });
    expect(rightWayYes.getAttribute("aria-pressed")).toBe("false");
  });
  fireEvent.click(screen.getByRole("button", { name: "Pass it" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Answer all review checklist points/);
  expect(verdictCalls).toHaveLength(0);
});

it("renders and submits attributed document additions and enforces rule citation on wrong-way holds", async () => {
  const docOid = "d".repeat(40);
  const verdictCalls: Array<Record<string, unknown>> = [];
  const docAddCalls: Array<Record<string, unknown>> = [];
  let planRevision = 2;
  let onLaneEvent: ((event: { type: string; data?: Record<string, unknown> }) => void) | null = null;

  const openThread: CommentThreadView = {
    id: "th-doc-stop",
    alias: "TH-1",
    state: "open",
    title: null,
    subjectAlias: null,
    projectId: "proj-1",
    entryCount: 1,
    createdAt: NOW - 5_000,
    closedAt: null,
    location: {
      path: "/workspace/lens/src/ui/ThemePalette.tsx",
      startLine: 1,
      endLine: 1,
      placedStartLine: 1,
      placedEndLine: 1,
      block: "code",
      anchor: "export function resolveThemeColor",
      revision: { commit: docOid, branch: "feat/doc-notes" },
      state: "placed",
      changeAlias: null,
    },
  };
  const openEntry: CommentEntryView = {
    id: "en-doc-stop",
    alias: "TH-1#1",
    number: 1,
    threadId: "th-doc-stop",
    author: { kind: "user", label: "You" },
    provenance: "local",
    body: "Needs shared theme utility",
    createdAt: NOW - 4_000,
    delivery: [],
  };
  const mem = createMemoryCommentsPort([{ thread: openThread, entries: [openEntry] }]);

  const invoke = vi.fn(async (verb: string, payload?: Record<string, unknown>) => {
    if (verb === "change_detail") {
      return makeDetail(docOid, {
        kind: "branch",
        changeKey: "repo-1:branch:feat/doc-notes",
        oid: docOid,
        shortOid: docOid.slice(0, 9),
        headOid: docOid,
        branchTipOid: docOid,
        branch: "feat/doc-notes",
        repoPath: "/workspace/lens",
        merged: false,
        filesLoaded: true,
        files: [
          {
            path: "src/ui/ThemePalette.tsx",
            name: "ThemePalette.tsx",
            directory: "src/ui",
            oldPath: null,
            additions: 2,
            deletions: 1,
            binary: false,
            isTest: false,
          },
        ],
        filesCount: 1,
        planRevision,
        documentAdditions: [
          {
            id: "add-1",
            kind: "existing_code",
            text: "Use the shared token utility.",
            by: "a_rev",
            byName: "Reviewer",
            role: "reviewer",
            at: NOW - 2000,
            planRevision: 2,
          },
        ],
        reviewChecklist: [
          { id: "right_way", number: 1, title: "Right way?", prompt: "Is it needed?" },
        ],
        verdicts: [
          {
            actorId: "a_rev",
            actorName: "Reviewer",
            verdict: "stop",
            reason: "Uses custom color function.",
            commentId: null,
            commentCount: 0,
            ruleRef: "AGENTS.md — theme utilities",
            suggestedRule: "Clarify token helper usage in style guide.",
            updatedAt: NOW - 1000,
          },
        ],
      });
    }
    if (verb === "change_document_add") {
      docAddCalls.push(payload ?? {});
      return { ok: true };
    }
    if (verb === "change_verdict") {
      verdictCalls.push(payload ?? {});
      return { ok: true };
    }
    return { ok: true };
  });

  const store = createChangesStore({
    backend: { invoke },
    lanes: {
      subscribe: async (_lane: string, cb: (event: { type: string; data?: Record<string, unknown> }) => void) => {
        onLaneEvent = cb;
        return { close() {} };
      },
    },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      branch="feat/doc-notes"
      onOpenDiff={vi.fn()}
      commentsPort={mem.port}
      commentDelivery={null}
    />,
  );

  // Existing attributed addition and recorded hold rule citation + suggested rule are displayed.
  expect(await screen.findByText("Use the shared token utility.")).toBeTruthy();
  expect(screen.getByText(/What exists already/)).toBeTruthy();
  expect(screen.getByText(/AGENTS\.md — theme utilities/)).toBeTruthy();
  expect(screen.getByText(/Clarify token helper usage in style guide\./)).toBeTruthy();

  // Adding a new note pins opening revision; if the plan refreshes to rev 3 mid-draft,
  // submitting is blocked with a visible alert until the user explicitly reviews the updated plan.
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  fireEvent.change(screen.getByLabelText("Document note kind"), { target: { value: "better_way" } });
  fireEvent.change(screen.getByLabelText("Add note to change document"), {
    target: { value: "Extract a shared hook." },
  });
  planRevision = 3;
  await act(async () => {
    onLaneEvent?.({
      type: "change.updated",
      data: { projectId: "proj-1", changeKey: "repo-1:branch:feat/doc-notes" },
    });
  });
  expect((await screen.findByRole("alert")).textContent).toMatch(/plan changed while you were writing/);
  expect((screen.getByRole("button", { name: "Add to document" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Add to document" }));
  expect(docAddCalls).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Use updated plan" }));
  expect((screen.getByRole("button", { name: "Add to document" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "Add to document" }));
  await waitFor(() => {
    expect(docAddCalls).toHaveLength(1);
  });
  expect(docAddCalls[0]).toMatchObject({
    projectId: "proj-1",
    changeKey: "repo-1:branch:feat/doc-notes",
    kind: "better_way",
    text: "Extract a shared hook.",
    expectedPlanRevision: 3,
  });

  // Wrong-way hold requires citing a rule or suggesting a guide rule before submitting.
  fireEvent.click(screen.getByRole("button", { name: "Review it myself" }));
  const stopBtn = await screen.findByRole("button", { name: "Stop it" });
  await waitFor(() => {
    expect((stopBtn as HTMLButtonElement).disabled).toBe(false);
  });
  fireEvent.click(within(screen.getByRole("group", { name: "Right way?" })).getByRole("button", { name: "No" }));
  fireEvent.change(screen.getByLabelText("Right way? detail"), {
    target: { value: "ThemePalette.tsx: duplicates helper" },
  });
  fireEvent.click(stopBtn);
  expect((await screen.findByRole("alert")).textContent).toMatch(/cite the broken rule/);
  expect(verdictCalls).toHaveLength(0);

  fireEvent.change(screen.getByLabelText("Rule cited for hold"), {
    target: { value: "AGENTS.md — theme tokens" },
  });
  fireEvent.click(stopBtn);
  await waitFor(() => {
    expect(verdictCalls).toHaveLength(1);
  });
  expect(verdictCalls[0]).toMatchObject({
    verdict: "stop",
    ruleRef: "AGENTS.md — theme tokens",
  });
});

it("shows who will review a change before it enters review", async () => {
  const oid = "6677889900112233445566778899aabbccddeeff";
  const base = makeDetail(oid);
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "change_detail") {
      return {
        ...base,
        inProgress: true,
        gate: null,
        reviewerId: null,
        reviewerName: null,
        plannedReviewerId: "a_s_checker",
        plannedReviewerName: "Checker",
        plannedReviewerAvatarSeed: "Checker",
        verdicts: [],
        needsYou: [],
      };
    }
    if (verb === "change_diff") return makeDiff();
    throw new Error(`unexpected ${verb}`);
  });
  const store = createChangesStore({
    backend: { invoke },
    lanes: { subscribe: async () => ({ close() {} }) },
  } as never);

  render(
    <ChangeDetailView
      store={store}
      projectId="proj-1"
      repoId="repo-1"
      oid={oid}
      onBack={() => {}}
    />,
  );

  await screen.findByRole("heading", { name: "Queue messages safely" });
  expect(document.body.textContent).toContain("Checker will review it");
});
