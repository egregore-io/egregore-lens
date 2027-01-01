// @vitest-environment jsdom
// Operator's lanes emptied when the Lens backend rotated its source generation (its Gateway
// auth scope re-resolved, e.g. across a Gateway restart). Rows are kept only under the SAME
// positively proven viewer identity (minted local-operator name + project on the same Gateway);
// a stale discarded read is retried quietly by the history poll; any other rotation clears.
import { afterEach, expect, it, vi } from "vitest";
import type { PluginContext } from "./plugin-api";
import { NexusUi, provenViewerKey } from "./runtime";
import { viewerAuthorityKey } from "./store";

const binding = { gateway: "http://gateway", agentId: "a_one", sessionId: "s_one" };
const authority = { agentId: binding.agentId, sessionId: binding.sessionId };
const evidence = (revision: number) => ({ binding, recordingId: "recording",
  nativeVersion: { fileIdentity: "file", branchId: "main", revision },
  kind: "tool_call", label: "source observation; outcome not inferred",
  entry: { revision, ordinal: 0, branch_id: "main", record: { record_id: `event-${revision}`, payload: {
    source: { value: { daemonBootId: "boot" } }, envelope: { cursor: "opaque", event: { kind: "tool_call", data: { output: "", value: null } } },
  } } } });
const savedRow = (revision: number) => ({ id: `nexus-evidence:v1:${revision}`, occurrenceId: `nexus-evidence:v1:${revision}`,
  role: "evidence", when: 0, messageId: null, tool: null, text: "Saved evidence · tool_call", evidence: evidence(revision) });
const HELD = ["nexus-evidence:v1:1", "nexus-evidence:v1:2", "nexus-evidence:v1:3", "live-aggregate"];

type HistoryArgs = { direction?: string; anchorRowId?: string };

function harness() {
  const state = {
    gateway: binding.gateway,
    maySend: undefined as boolean | undefined,
    statusGeneration: "g1",
    observeGeneration: "g1",
    operator: "supervisor" as string | null,
    project: "default" as string | null,
    revisions: [1, 2, 3],
    hasBefore: false,
    historyError: null as string | null,
    earlier: null as null | ((args: HistoryArgs) => Promise<unknown>),
    cached: false,
    holdHistory: null as Promise<void> | null,
    loginGate: null as Promise<void> | null,
    // The generation the login reply captured (independent of the published status); null = same as status.
    loginGeneration: null as string | null,
    // Each status request takes (and waits on) the next gate, if any.
    statusGates: [] as Promise<void>[],
  };
  const earlierCalls: HistoryArgs[] = [];
  const page = () => ({ events: state.revisions.map(savedRow), head: { root_id: "file", revision: Math.max(...state.revisions) },
    cursors: { before: { row_id: "b" }, after: { row_id: "a" } }, has_before: state.hasBefore, has_after: false, mode: "replace" });
  const invoke = vi.fn(async (verb: string, args?: HistoryArgs): Promise<unknown> => {
    if (verb === "login") {
      // Capture the reply's generation when the login is dispatched (the backend rotates first).
      const captured = state.loginGeneration ?? state.statusGeneration;
      if (state.loginGate) await state.loginGate;
      return { sourceGeneration: captured };
    }
    if (verb === "status") {
      const gate = state.statusGates.shift();
      if (gate) await gate;
    }
    if (verb === "status") return { configured: true, connected: true, gatewayUrl: state.gateway, recordingMode: "gateway", writeAuthenticated: state.maySend,
      localOperatorName: state.operator, localOperatorProject: state.project, sourceGeneration: state.statusGeneration };
    if (verb === "members") return { members: [{ name: "one", agentId: binding.agentId, sessionId: binding.sessionId, presence: "online", agent: "claude" }] };
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "observe_tail") return { events: [{ id: "live", occurrenceId: "live-aggregate", messageId: "native", role: "agent", when: 1, text: "live reply" },
      ...(state.observeGeneration === "g1" ? [] : [{ id: `live-${state.observeGeneration}`, occurrenceId: `live-${state.observeGeneration}`,
        messageId: `native-${state.observeGeneration}`, role: "agent", when: 2, text: `reply under ${state.observeGeneration}` }])],
      turnActive: false, sourceGeneration: state.observeGeneration };
    if (verb === "session_transcript_cached") {
      if (!state.cached) return null;
      return { events: [savedRow(9)], head: { root_id: "file", revision: 9 }, cursors: {}, has_before: false, has_after: false,
        viewer: { gatewayUrl: binding.gateway, localOperatorName: state.operator, localOperatorProject: state.project } };
    }
    if (verb === "session_transcript") {
      if (args?.direction === "before" && args.anchorRowId && state.earlier) {
        earlierCalls.push(args);
        return state.earlier(args);
      }
      if (state.holdHistory) {
        const held = state.holdHistory;
        state.holdHistory = null;
        await held;
      }
      if (state.historyError) {
        const message = state.historyError;
        state.historyError = null;
        throw new Error(message);
      }
      return page();
    }
    return {};
  });
  const fail = vi.fn();
  const listeners = new Map<string, (payload: unknown) => void>();
  const on = (stream: string, listener: (payload: unknown) => void) => {
    listeners.set(stream, listener);
    return () => { listeners.delete(stream); };
  };
  const ctx = { backend: { invoke }, events: { on },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} }, fail } as unknown as PluginContext;
  const calls = (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).length;
  const push = (row: { id: string; text: string }, sourceGeneration?: string) =>
    listeners.get("session-stream")?.({ session: "one", gateway: binding.gateway, ...authority,
      runtimeSessionId: binding.sessionId, op: "upsert", ...(sourceGeneration ? { sourceGeneration } : {}),
      row: { id: row.id, occurrenceId: row.id, role: "agent", text: row.text, when: 5 } });
  return { state, invoke, fail, earlierCalls, calls, push, ui: new NexusUi(ctx) };
}

async function hydrate(ui: NexusUi) {
  await ui.store.refresh();
  const release = ui.retainSessionObserver("one", "s_one", authority);
  await ui.refreshSessionDelta("one", authority);
  const key = ui.sessionLaneKey("one", authority);
  const errors: Array<string | null> = [];
  const unsubscribe = ui.subscribeSessionHistory(key, (detail) => errors.push(detail));
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  return { key, errors, release: () => { unsubscribe(); release(); } };
}

const rows = (ui: NexusUi, key: string) => [...ui.sessionStream.getSnapshot(key).rows.keys()];
const uis: NexusUi[] = [];
afterEach(() => { for (const ui of uis.splice(0)) ui.dispose(); });
function make() { const h = harness(); uis.push(h.ui); return h; }

it("only a viewer key naming a minted local-operator identity counts as proof", () => {
  // The viewer key form the runtime compares (store.cacheAuthority).
  expect(provenViewerKey(viewerAuthorityKey(binding.gateway, false, "supervisor", "default"))).not.toBeNull();
  expect(provenViewerKey(viewerAuthorityKey(binding.gateway, true, null, null))).toBeNull();
  expect(provenViewerKey(null)).toBeNull();
  expect(provenViewerKey(undefined)).toBeNull();
});

it("status-first rotation (g1 -> g2, same proven viewer, no outage) keeps rows and cursors across store.refresh()", async () => {
  const { state, ui } = make();
  const { key, errors, release } = await hydrate(ui);
  const before = ui.sessionStream.getSnapshot(key);
  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  const after = ui.sessionStream.getSnapshot(key);
  expect(after.beforeCursor).toEqual(before.beforeCursor);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  expect(errors.filter((detail) => detail !== null)).toEqual([]);
  release();
});

it("observe-first rotation hides the lanes until a g2 status proves the same viewer, then the poll refills them", async () => {
  const { state, fail, ui } = make();
  const { key, errors, release } = await hydrate(ui);
  state.observeGeneration = "g2";
  state.historyError = "nexus.session_transcript: Gateway source scope changed; discard stale read";
  await expect(ui.refreshSessionDelta("one", authority)).resolves.toBeUndefined();
  // Unproved g2: nothing of the previous view is shown, and nothing read under g2 settles.
  expect(rows(ui, key)).toEqual([]);
  // Status proves g2 for the same viewer: the 2 s history poll re-reads, no manual refresh.
  state.statusGeneration = "g2";
  await ui.store.refresh();
  await vi.waitFor(() => expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD)), { timeout: 8_000, interval: 50 });
  expect(errors.filter((detail) => detail !== null)).toEqual([]);
  expect(fail).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    message: expect.stringContaining("discard stale read") }));
  release();
}, 15_000);

it("observe g2 arrives while the g2 status (held back) names another viewer: A's rows never show under g2", async () => {
  const { state, ui } = make();
  const { key, release } = await hydrate(ui);
  // g2 reaches the lane before its status; status is still g1/A.
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  expect(rows(ui, key)).not.toContain("live-g2");
  // A poll under unproved g2 still settles nothing.
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  // The held-back status arrives: g2 belongs to viewer B. A's rows stay gone.
  state.operator = "viewer-b";
  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(rows(ui, key).filter((id) => HELD.includes(id) && id !== "live-aggregate")).toEqual([]);
  release();
});

it("a Nexus of this computer that restarts keeps the open chat: the right to send goes and comes back, the person stays", async () => {
  const { state, ui } = make();
  state.gateway = "bridge://local";
  state.maySend = true;
  const { key, release } = await hydrate(ui);
  const cleared = ui.keptSessionsClearVersion();
  for (const maySend of [false, true]) {
    state.maySend = maySend;
    const epoch = ui.store.getSnapshot().sourceEpoch ?? 0;
    await ui.store.refresh();
    expect(ui.store.getSnapshot().sourceEpoch).toBeGreaterThan(epoch);
    expect(ui.store.getSnapshot().status?.writeAuthenticated === true).toBe(maySend);
    expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  }
  expect(ui.keptSessionsClearVersion()).toBe(cleared);
  state.operator = "someone-else";
  await ui.store.refresh();
  expect(rows(ui, key)).toEqual([]);
  release();
});

it("a real viewer change clears at once (status path)", async () => {
  const { state, ui } = make();
  const { key, release } = await hydrate(ui);
  state.operator = "someone-else";
  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(rows(ui, key)).toEqual([]);
  release();
});

it("an unknown identity (connected, no minted operator name/project) never authorizes keeping rows", async () => {
  const { state, ui } = make();
  state.operator = null;
  state.project = null;
  const { key, release } = await hydrate(ui);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  release();
});

it("the recording path's stale read before any g2 is advertised is retried by the poll timer, with no banner", async () => {
  const { state, ui } = make();
  const { key, errors, release } = await hydrate(ui);
  // backend.py _gateway_session_transcript; observe_tail and status still say g1.
  state.historyError = "nexus.session_transcript: Gateway history scope changed; discard stale read";
  state.revisions = [1, 2, 3, 4];
  await expect(ui.refreshSessionDelta("one", authority)).resolves.toBeUndefined();
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  // No manual refresh: the 2 s gateway history poll re-reads and picks up the new row.
  await vi.waitFor(() => expect(rows(ui, key)).toContain("nexus-evidence:v1:4"), { timeout: 8_000, interval: 50 });
  expect(errors.filter((detail) => detail !== null)).toEqual([]);
  release();
}, 15_000);

it("a same-viewer rotation during an earlier-page read releases its loading flag; the next earlier page is admitted", async () => {
  const { state, earlierCalls, ui } = make();
  state.hasBefore = true;
  const { key, release } = await hydrate(ui);
  let settleOld!: (value: unknown) => void;
  state.earlier = () => new Promise((resolve) => { settleOld = resolve; });
  const old = ui.loadEarlierSessionPage("one", authority);
  await vi.waitFor(() => expect(earlierCalls).toHaveLength(1));
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(true);

  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(ui.sessionStream.getSnapshot(key).loadingBefore).toBe(false);
  // The retired read settles late; it must not change the lane or reclaim the flag.
  settleOld({ events: [savedRow(0)], head: { root_id: "file", revision: 3 }, cursors: { before: { row_id: "b0" } },
    has_before: false, has_after: true, mode: "prepend" });
  await old.catch(() => undefined);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));

  state.earlier = async () => ({ events: [savedRow(0)], head: { root_id: "file", revision: 3 }, cursors: { before: { row_id: "b0" } },
    has_before: false, has_after: true, mode: "prepend" });
  await ui.loadEarlierSessionPage("one", authority);
  expect(earlierCalls).toHaveLength(2);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  release();
});

it("g1 status, g2 observed, then g3 published (g2 never is): reads resume under g3 without old rows", async () => {
  const { state, calls, ui } = make();
  const { key, release } = await hydrate(ui);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  // g2 status never publishes; g3 does (same proven viewer).
  state.statusGeneration = "g3";
  state.observeGeneration = "g3";
  await ui.store.refresh();
  expect(rows(ui, key).filter((id) => id.startsWith("nexus-evidence"))).toEqual([]);
  const before = calls("session_transcript");
  // The history poll keeps reading under g3 and the lane refills; nothing stays latched on g2.
  await vi.waitFor(() => expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD)), { timeout: 8_000, interval: 50 });
  expect(calls("session_transcript")).toBeGreaterThan(before);
  await ui.refreshSessionDelta("one", authority);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  release();
}, 15_000);

it("a reopen during the hold starts no kept-cache restore and settles nothing", async () => {
  const { state, calls, ui } = make();
  const { key, release } = await hydrate(ui);
  state.cached = true;
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  const cachedBefore = calls("session_transcript_cached");
  // Reopen the lane while g2 awaits proof: a new observer and an explicit restore.
  const again = ui.retainSessionObserver("one", "s_one", authority);
  await ui.restoreKeptSession("one", authority);
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(calls("session_transcript_cached")).toBe(cachedBefore);
  expect(rows(ui, key)).toEqual([]);
  again();
  release();
});

it("g1 -> g2 observe -> g3 observe; store notifications carrying g1 or g2 never lift the hold", async () => {
  const { state, calls, ui } = make();
  const { key, release } = await hydrate(ui);
  state.cached = true;
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  state.observeGeneration = "g3";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  const historyBefore = calls("session_transcript");
  const cachedBefore = calls("session_transcript_cached");
  // An unrelated store notification still carrying the original witness g1.
  await ui.store.refresh();
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  await ui.restoreKeptSession("one", authority);
  expect(rows(ui, key)).toEqual([]);
  // A status for the superseded observation g2 is fenced too.
  state.statusGeneration = "g2";
  await ui.store.refresh();
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  await ui.restoreKeptSession("one", authority);
  expect(rows(ui, key)).toEqual([]);
  // Nothing was admitted while held: no history read and no kept-cache restore reached the backend.
  expect(calls("session_transcript")).toBe(historyBefore);
  expect(calls("session_transcript_cached")).toBe(cachedBefore);
  // Only the status proving the current generation g3 (same viewer) releases it; the poll refills.
  state.statusGeneration = "g3";
  await ui.store.refresh();
  await vi.waitFor(() => expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD)), { timeout: 8_000, interval: 50 });
  release();
}, 15_000);

it("with the status reply held through a rotation, pushed rows settle nowhere until proof", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  expect(rows(ui, key)).toEqual([]);
  // Status still says g1 (the g2 reply is held). The backend pushes g2 rows, and generation-less ones.
  push({ id: "pushed-g2", text: "pushed under g2" }, "g2");
  push({ id: "pushed-bare", text: "pushed without a generation" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(rows(ui, key)).not.toContain("pushed-g2");
  expect(rows(ui, key)).not.toContain("pushed-bare");
  expect(rows(ui, key)).toEqual([]);
  // The g2 status publishes (same proven viewer): history refills, and later g2 pushes settle.
  state.statusGeneration = "g2";
  await ui.store.refresh();
  await vi.waitFor(() => expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD)), { timeout: 8_000, interval: 50 });
  push({ id: "pushed-after", text: "pushed after proof" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("pushed-after"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("pushed-g2");
  release();
}, 20_000);

it("g2 published under a different viewer; before the first g2 reread a delayed g1 push cannot settle", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  state.observeGeneration = "g2";
  await ui.refreshSessionDelta("one", authority).catch(() => undefined);
  // Hold the first g2 history reread so the interval between proof and reread stays open.
  let releaseReread!: () => void;
  const rereadHeld = new Promise<void>((resolve) => { releaseReread = resolve; });
  state.operator = "viewer-b";
  state.statusGeneration = "g2";
  state.holdHistory = rereadHeld;
  await ui.store.refresh();
  // Proof released the hold. A delayed g1 push (row and receipt-like) arrives before any g2 read settles.
  push({ id: "late-g1", text: "late under g1" }, "g1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(rows(ui, key)).not.toContain("late-g1");
  // The reread completes under g2 for viewer B; the late g1 row still never appears.
  releaseReread();
  await vi.waitFor(() => expect(rows(ui, key).length).toBeGreaterThan(0), { timeout: 8_000, interval: 50 });
  push({ id: "late-g1-again", text: "late under g1 again" }, "g1");
  push({ id: "fresh-g2", text: "fresh under g2" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g2"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g1");
  expect(rows(ui, key)).not.toContain("late-g1-again");
  release();
}, 20_000);

it("status-first g1 -> g2 for a different viewer, first g2 reread held: g1 pushes never land, a fresh g2 push does", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  // No observe-first hold: the g2 status and roster (viewer B) publish before any g2 observe call.
  let releaseReread!: () => void;
  state.holdHistory = new Promise<void>((resolve) => { releaseReread = resolve; });
  state.operator = "viewer-b";
  state.statusGeneration = "g2";
  state.observeGeneration = "g2";
  await ui.store.refresh();
  // The previous viewer's rows are gone at once.
  for (const row of HELD) expect(rows(ui, key)).not.toContain(row);
  // Before the held first g2 read completes: a delayed g1 push cannot land; a fresh g2 push can.
  push({ id: "late-g1", text: "late under g1" }, "g1");
  push({ id: "fresh-g2-early", text: "fresh under g2, before the reread" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g2-early"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g1");
  // The reread completes under g2; g1 still never lands, g2 still does.
  releaseReread();
  await new Promise((resolve) => setTimeout(resolve, 100));
  push({ id: "late-g1-again", text: "late under g1 again" }, "g1");
  push({ id: "fresh-g2", text: "fresh under g2" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g2"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g1");
  expect(rows(ui, key)).not.toContain("late-g1-again");
  release();
}, 20_000);

it("status-first g1 -> g2 for the SAME viewer admits g2 at the status: rows stay, g1 pushes are fenced, g2 pushes land", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  push({ id: "late-g1", text: "late under g1" }, "g1");
  push({ id: "fresh-g2", text: "fresh under g2" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g2"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g1");
  expect(rows(ui, key)).toEqual(expect.arrayContaining(HELD));
  release();
}, 20_000);

it("a pending sign-in blocks pushed rows at the shared fence, as it blocks reads", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  let finishLogin!: () => void;
  state.loginGate = new Promise<void>((resolve) => { finishLogin = resolve; });
  const login = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  push({ id: "during-login-g1", text: "tagged push during sign-in" }, "g1");
  push({ id: "during-login-untagged", text: "untagged push during sign-in" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(rows(ui, key)).not.toContain("during-login-g1");
  expect(rows(ui, key)).not.toContain("during-login-untagged");
  finishLogin();
  await expect(login).resolves.toBeNull();
  release();
}, 20_000);

it("a status that admits g2 during a held sign-in neither strands it nor unblocks pushes early; the sign-in completes and reads/pushes resume", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  let finishLogin!: () => void;
  state.loginGate = new Promise<void>((resolve) => { finishLogin = resolve; });
  state.loginGeneration = "g3"; // the reply carries the actual final generation
  const login = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The backend rotated before awaiting the login; a concurrent refresh publishes that interim generation.
  state.statusGeneration = "g2";
  await ui.store.refresh();
  push({ id: "during-login-g2", text: "g2 push while sign-in pending" }, "g2");
  push({ id: "during-login-g1", text: "g1 push while sign-in pending" }, "g1");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(rows(ui, key)).not.toContain("during-login-g2");
  expect(rows(ui, key)).not.toContain("during-login-g1");
  // The sole sign-in settles with its actual final generation; its own refresh publishes it.
  state.statusGeneration = "g3";
  state.observeGeneration = "g3";
  finishLogin();
  await expect(login).resolves.toBeNull();
  // Not stranded: a fresh read and a fresh push succeed under g3; retired generations stay out.
  await ui.refreshSessionDelta("one", authority);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(["nexus-evidence:v1:1", "nexus-evidence:v1:3"]));
  push({ id: "late-g2", text: "late under g2" }, "g2");
  push({ id: "fresh-g3", text: "fresh under g3" }, "g3");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g3"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g2");
  release();
}, 20_000);

it("a second sign-in still supersedes the first: only the newer one completes and clears the pending state", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  let finishFirst!: () => void;
  state.loginGate = new Promise<void>((resolve) => { finishFirst = resolve; });
  const first = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  let finishSecond!: () => void;
  state.loginGate = new Promise<void>((resolve) => { finishSecond = resolve; });
  const second = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  finishFirst();
  await expect(first).resolves.toBe("A newer sign-in replaced this request");
  // Still pending for the newer sign-in: pushes stay blocked.
  push({ id: "between-logins", text: "push between sign-ins" }, "g1");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(rows(ui, key)).not.toContain("between-logins");
  state.statusGeneration = "g4";
  state.observeGeneration = "g4";
  finishSecond();
  await expect(second).resolves.toBeNull();
  await ui.refreshSessionDelta("one", authority);
  push({ id: "fresh-g4", text: "fresh under g4" }, "g4");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g4"), { timeout: 4_000, interval: 25 });
  release();
}, 20_000);

it("a late sign-in reply captured as g2 never rolls back g3 that status proved during the RPC", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  let finishLogin!: () => void;
  state.loginGate = new Promise<void>((resolve) => { finishLogin = resolve; });
  state.loginGeneration = "g2";
  const login = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Status proves g3 while the sign-in RPC (captured as g2) is still pending.
  state.statusGeneration = "g3";
  state.observeGeneration = "g3";
  await ui.store.refresh();
  // Hold the first reread, then settle the same sign-in with its late g2 reply; its refresh sees unchanged g3.
  let releaseReread!: () => void;
  state.holdHistory = new Promise<void>((resolve) => { releaseReread = resolve; });
  finishLogin();
  await expect(login).resolves.toBeNull();
  // Pending cleared; g3 pushes are accepted at once (before the held reread), g2 never lands or is current.
  push({ id: "late-g2", text: "late under g2" }, "g2");
  push({ id: "fresh-g3-early", text: "fresh under g3 before the reread" }, "g3");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g3-early"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g2");
  releaseReread();
  await new Promise((resolve) => setTimeout(resolve, 100));
  push({ id: "late-g2-again", text: "late under g2 again" }, "g2");
  push({ id: "fresh-g3", text: "fresh under g3" }, "g3");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g3"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g2");
  expect(rows(ui, key)).not.toContain("late-g2-again");
  release();
}, 20_000);

it("a sign-in reply naming a stale generation is reconciled to the unchanged published status (no status change during the RPC)", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  // g3 is already published and admitted before the sign-in starts.
  state.statusGeneration = "g3";
  state.observeGeneration = "g3";
  await ui.store.refresh();
  // The reply carries a stale g2; the sign-in's own refresh sees the same g3 (no change to admit).
  state.loginGeneration = "g2";
  await expect(ui.completeFirstBoot("operator", "test-only")).resolves.toBeNull();
  push({ id: "late-g2", text: "late under g2" }, "g2");
  push({ id: "fresh-g3", text: "fresh under g3" }, "g3");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g3"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g2");
  release();
}, 20_000);

it("a superseded refresh (Auto reselects the same Gateway) never lets the stale g1 snapshot fence the signed-in g2", async () => {
  const { state, push, ui } = make();
  const { key, release } = await hydrate(ui);
  state.loginGeneration = "g2";
  let releaseFirst!: () => void;
  let releaseReplacement!: () => void;
  state.statusGates.push(new Promise<void>((resolve) => { releaseFirst = resolve; }));
  state.statusGates.push(new Promise<void>((resolve) => { releaseReplacement = resolve; }));
  // The reply establishes g2; the sign-in's own status refresh is held.
  const login = ui.completeFirstBoot("operator", "test-only");
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Auto is selected: same effective Gateway, but the source epoch advances and a replacement
  // refresh starts (held). The connected g1 status stays in the snapshot.
  ui.store.noteAuthorityChange();
  const replacement = ui.store.refresh();
  // The first refresh finishes under the retired epoch and publishes nothing.
  releaseFirst();
  await expect(login).resolves.toBeNull();
  expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("g1");
  // The replacement publishes the legitimate g2: it is admitted, and g2 reads and pushes work.
  state.statusGeneration = "g2";
  state.observeGeneration = "g2";
  releaseReplacement();
  await replacement;
  expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("g2");
  await ui.refreshSessionDelta("one", authority);
  expect(rows(ui, key)).toEqual(expect.arrayContaining(["nexus-evidence:v1:1", "nexus-evidence:v1:3"]));
  push({ id: "late-g1", text: "late under g1" }, "g1");
  push({ id: "fresh-g2", text: "fresh under g2" }, "g2");
  await vi.waitFor(() => expect(rows(ui, key)).toContain("fresh-g2"), { timeout: 4_000, interval: 25 });
  expect(rows(ui, key)).not.toContain("late-g1");
  release();
}, 20_000);

it("store proof for the sign-in: only a refresh started after the mark, published under the still-current epoch, proves a status", async () => {
  const { state, ui } = make();
  await ui.store.refresh();
  // A cycle already in flight at the mark: a refresh requested after the mark joins it, and its
  // publication (here g1) is not proof for the mark.
  let releaseEarly!: () => void;
  state.statusGates.push(new Promise<void>((resolve) => { releaseEarly = resolve; }));
  const early = ui.store.refresh();
  const mark = ui.store.refreshSequence();
  const joined = ui.store.refresh();
  expect(joined).toBe(early);
  releaseEarly();
  await early;
  expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("g1");
  expect(ui.store.provedStatusSince(mark)).toBeNull();
  // A refresh that starts after the mark proves its (unchanged or new) status.
  state.statusGeneration = "g2";
  await ui.store.refresh();
  expect(ui.store.provedStatusSince(mark)?.sourceGeneration).toBe("g2");
  // A refresh retired by an authority change (e.g. Auto reselecting the same Gateway) publishes
  // nothing and proves nothing; an earlier proof no longer counts under the new epoch.
  let releaseRetired!: () => void;
  state.statusGates.push(new Promise<void>((resolve) => { releaseRetired = resolve; }));
  const mark2 = ui.store.refreshSequence();
  const retired = ui.store.refresh();
  ui.store.noteAuthorityChange();
  state.statusGeneration = "g3";
  releaseRetired();
  await retired;
  expect(ui.store.provedStatusSince(mark2)).toBeNull();
  expect(ui.store.provedStatusSince(mark)).toBeNull();
  expect(ui.store.getSnapshot().status?.sourceGeneration).toBe("g2");
});
