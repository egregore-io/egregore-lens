import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    command,
    args,
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import { createFakeActionItemsBackend } from "../agui/__tests__/fakeActionItemsBackend";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";
import {
  addActionItemDocument,
  addActionItemLink,
  answerActionDecision,
  createActionDecision,
  createActionItem,
  createActionTrack,
  deleteActionTrack,
  listActionDecisionEvents,
  listActionDecisions,
  listActionItemAssociations,
  listActionTracks,
  lookupRef,
  readActionItemDocumentImage,
  removeActionItemDocument,
  removeActionItemLink,
  reopenActionDecision,
  reorderActionTracks,
  updateActionItem,
  updateActionItemLink,
  updateActionTrack,
  withdrawActionDecision,
  type ActionDecision,
  type ActionDecisionEvent,
  type ActionTrack,
  type PersistedActionItem,
  type RefLookupResult,
} from "./tauriDomains";

const track: ActionTrack = {
  id: "track-1",
  ref: "TR-1",
  project_id: "project-1",
  name: "Daemon",
  summary: "",
  position: 0,
  state: "active",
  created_at: 1,
  updated_at: 1,
};

it("routes ticket activity, suppression, ownership and attribution through distinct board commands", async () => {
  vi.mocked(invokeBackend).mockClear();
  const board = createTauriPythonRuntime().actionItems;
  const action = { itemId: "i" };
  await board.listBoardActivity!({ itemId: "i", cursor: "c", kinds: ["cmd.exec"] });
  await board.removeBoardLink!({ itemId: "i", linkId: "l", suppressAuto: true });
  await board.startBoardItem!({ ...action, parkCurrentItemId: "other" });
  await board.pauseBoardItem!(action);
  await board.closeBoardItem!({ ...action, expectedUpdatedAt: 123, expectedProjectId: "project" });
  await board.requestBoardSwitch!({ fromItemId: "i", toItemId: "j", agentId: "agent" });
  await board.listBoardUnattributed!();
  await board.resolveBoardUnattributed!({ id: "u", action: "link", itemId: "i" });
  expect(vi.mocked(invokeBackend).mock.calls).toEqual([
    ["board.activity_list", { itemId: "i", cursor: "c", kinds: ["cmd.exec"] }],
    ["board.link_remove", { itemId: "i", linkId: "l", suppressAuto: true }],
    ["board.item_start", { ...action, parkCurrentItemId: "other" }],
    ["board.item_pause", action],
    ["board.item_close", { ...action, expectedUpdatedAt: 123, expectedProjectId: "project" }],
    ["board.switch_request", { fromItemId: "i", toItemId: "j", agentId: "agent" }],
    ["board.unattributed_list", {}],
    ["board.unattributed_resolve", { id: "u", action: "link", itemId: "i" }],
  ]);
});

describe("action board runtime domain: tracks", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends track commands with exact snake_case arguments", async () => {
    await listActionTracks();
    await listActionTracks("project-1");
    await createActionTrack("project-1", { name: "Daemon" });
    await createActionTrack("project-1", { name: "SDK hooks", summary: "Kernel\nsplit" });
    await updateActionTrack("track-1", { name: "Renamed" });
    await updateActionTrack("track-1", { summary: "", state: "archived" });
    await reorderActionTracks("project-1", ["track-2", "track-1"]);
    await deleteActionTrack("track-1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_tracks_list", {}],
      ["projects.action_tracks_list", { project_id: "project-1" }],
      ["projects.action_track_create", { project_id: "project-1", name: "Daemon" }],
      [
        "projects.action_track_create",
        { project_id: "project-1", name: "SDK hooks", summary: "Kernel\nsplit" },
      ],
      ["projects.action_track_update", { id: "track-1", name: "Renamed" }],
      ["projects.action_track_update", { id: "track-1", summary: "", state: "archived" }],
      [
        "projects.action_tracks_reorder",
        { project_id: "project-1", track_ids: ["track-2", "track-1"] },
      ],
      ["projects.action_track_delete", { id: "track-1" }],
    ]);
  });

  it("normalises track list results to an array", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({ tracks: [track] });
    await expect(listActionTracks("project-1")).resolves.toStrictEqual({ tracks: [track] });

    vi.mocked(invokeBackend).mockResolvedValueOnce({});
    await expect(listActionTracks("project-1")).resolves.toStrictEqual({ tracks: [] });

    vi.mocked(invokeBackend).mockResolvedValueOnce(null);
    await expect(reorderActionTracks("project-1", [])).resolves.toStrictEqual({ tracks: [] });
  });

  it("returns created, updated and deleted track records as given", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(track);
    await expect(createActionTrack("project-1", { name: "Daemon" })).resolves.toBe(track);

    const receipt = { id: "track-1", project_id: "project-1", cleared_task_count: 2 };
    vi.mocked(invokeBackend).mockResolvedValueOnce(receipt);
    await expect(deleteActionTrack("track-1")).resolves.toBe(receipt);
  });

  it("carries a task's trackId through create and update unchanged", async () => {
    const item = {
      id: "item-1",
      title: "Ship",
      egregoreProjectId: "project-1",
      trackId: "track-1",
    } as PersistedActionItem;

    await createActionItem(item);
    await updateActionItem("item-1", { trackId: null });
    await updateActionItem("item-1", { egregoreProjectId: "project-2", trackId: "track-9" });

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["board.item_create", { projection: "lens", item }],
      ["board.item_update", { projection: "lens", id: "item-1", patch: { trackId: null } }],
      [
        "board.item_update",
        { projection: "lens", id: "item-1", patch: { egregoreProjectId: "project-2", trackId: "track-9" } },
      ],
    ]);
  });

  it("uses fenced Board planning moves and never closes via an update", async () => {
    const api = createTauriPythonRuntime().actionItems;
    const fence = { expectedUpdatedAt: 123, expectedProjectId: "p" };
    await expect(api.update("a", { status: "done" })).rejects.toThrow("Ready");
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ok: false, message: "stale" });
    await expect(api.movePlanning!("a", "todo", fence)).rejects.toThrow("stale");
    await api.reorderTodo!({ orderedItemIds: ["b", "a"], projectId: "p" });
    await api.getNudgePause!("bot");
    await api.setNudgePause!({ agentId: "bot", paused: true });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["board.item_move_planning", { projection: "lens", itemId: "a", targetStatus: "todo", ...fence }],
      ["board.todo_reorder", { orderedItemIds: ["b", "a"], projectId: "p" }],
      ["board.nudge_pause_get", { agentId: "bot" }],
      ["board.nudge_pause_set", { agentId: "bot", paused: true }],
    ]);
  });

  it("routes the Jira door to the board.jira_* wires with the locked shapes", async () => {
    const api = createTauriPythonRuntime().actionItems;
    const fakeToken = "FAKE-jira-token-0000-not-real";
    await api.jiraConnections!();
    await api.jiraStatus!({ projectId: "" });
    await api.jiraConnect!({ projectId: "p", siteUrl: "https://fake.example.invalid", email: "a@example.invalid", token: fakeToken });
    await api.jiraConnect!({ label: "Work Jira", siteUrl: "https://fake.example.invalid", email: "a@example.invalid", token: fakeToken });
    await api.jiraConnect!({ connectionId: "jira_abc", label: "Renamed Jira" });
    await api.jiraListProjects!({ projectId: "p" });
    await api.jiraListProjects!({ connectionId: "jira_abc" });
    await api.jiraProjectLinks!();
    await api.jiraLinkProject!({ projectId: "p", connectionId: "jira_abc", jiraProjectKey: "DEMO", jiraProjectName: "Demo" });
    await api.jiraLinkProject!({ projectId: "p", connectionId: null, jiraProjectKey: null });
    await api.jiraListStatuses!({ projectId: "p" });
    await api.jiraListStatuses!({ connectionId: "jira_abc", jiraProjectKey: "DEMO" });
    await api.jiraSetProject!({ projectId: "p", projectKey: "DEMO" });
    await api.jiraSetProject!({ projectId: "p", projectKey: "DEMO", projectName: "Demo" });
    await api.jiraSetStatusMapping!({ projectId: "p", statusMapping: { todo: "10001", done: "10004" } });
    await api.jiraListUsers!({ projectId: "p", query: "dev" });
    await api.jiraListPeople!({ projectId: "p" });
    await api.jiraUpsertPerson!({ projectId: "p", name: "Collaborator", kind: "contact" });
    await api.jiraLinkPerson!({ projectId: "p", personId: "you", jiraAccountId: "acc-1", jiraDisplayName: "Operator" });
    await api.jiraDisconnectImpact!({ connectionId: "jira_abc" });
    await api.jiraDisconnect!({ projectId: "p" });
    await api.jiraDisconnect!({ connectionId: "jira_abc" });
    await api.jiraSyncNow!({ projectId: "p" });
    await api.jiraSyncNow!({ projectId: "p", itemId: "i" });
    await api.jiraSyncNow!({ connectionId: "jira_abc" });
    await api.searchBoardItems!({ query: "phone thing covering send button", projectId: "p", limit: 25 });
    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["board.jira_connections", {}],
      ["board.jira_status", { projectId: "" }],
      ["board.jira_connect", { projectId: "p", siteUrl: "https://fake.example.invalid", email: "a@example.invalid", token: fakeToken }],
      ["board.jira_connect", { label: "Work Jira", siteUrl: "https://fake.example.invalid", email: "a@example.invalid", token: fakeToken }],
      ["board.jira_connect", { connectionId: "jira_abc", label: "Renamed Jira" }],
      ["board.jira_list_projects", { projectId: "p" }],
      ["board.jira_list_projects", { connectionId: "jira_abc" }],
      ["board.jira_project_links", {}],
      ["board.jira_link_project", { projectId: "p", connectionId: "jira_abc", jiraProjectKey: "DEMO", jiraProjectName: "Demo" }],
      ["board.jira_link_project", { projectId: "p", connectionId: null, jiraProjectKey: null }],
      ["board.jira_list_statuses", { projectId: "p" }],
      ["board.jira_list_statuses", { connectionId: "jira_abc", jiraProjectKey: "DEMO" }],
      ["board.jira_set_project", { projectId: "p", projectKey: "DEMO" }],
      ["board.jira_set_project", { projectId: "p", projectKey: "DEMO", projectName: "Demo" }],
      ["board.jira_set_status_mapping", { projectId: "p", statusMapping: { todo: "10001", done: "10004" } }],
      ["board.jira_list_users", { projectId: "p", query: "dev" }],
      ["board.jira_list_people", { projectId: "p" }],
      ["board.jira_upsert_person", { projectId: "p", name: "Collaborator", kind: "contact" }],
      ["board.jira_link_person", { projectId: "p", personId: "you", jiraAccountId: "acc-1", jiraDisplayName: "Operator" }],
      ["board.jira_disconnect_impact", { connectionId: "jira_abc" }],
      ["board.jira_disconnect", { projectId: "p" }],
      ["board.jira_disconnect", { connectionId: "jira_abc" }],
      ["board.jira_sync_now", { projectId: "p" }],
      ["board.jira_sync_now", { projectId: "p", itemId: "i" }],
      ["board.jira_sync_now", { connectionId: "jira_abc" }],
      [
        "projects.action_items_search",
        {
          query: "phone thing covering send button",
          project_id: "p",
          include_closed: true,
          include_ideas: true,
          include_archived: false,
          limit: 25,
        },
      ],
    ]);
  });

  it("routes the runtime contract's track methods to the track wires", async () => {
    const runtime = createTauriPythonRuntime();

    await runtime.actionItems.listTracks("project-1");
    await runtime.actionItems.createTrack("project-1", { name: "Daemon" });
    await runtime.actionItems.updateTrack("track-1", { state: "archived" });
    await runtime.actionItems.reorderTracks("project-1", ["track-1"]);
    await runtime.actionItems.deleteTrack("track-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_tracks_list",
      "projects.action_track_create",
      "projects.action_track_update",
      "projects.action_tracks_reorder",
      "projects.action_track_delete",
    ]);
  });
});

describe("display alias lookup", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends the alias exactly and returns the record", async () => {
    const found = { ref: "TR-1", kind: "track", task: null, track };
    vi.mocked(invokeBackend).mockResolvedValueOnce(found);

    await expect(lookupRef("TR-1")).resolves.toBe(found);
    await lookupRef(" T-12 ");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.ref_lookup", { ref: "TR-1" }],
      ["projects.ref_lookup", { ref: " T-12 " }],
    ]);
  });

  it("routes the projects runtime lookupRef to the lookup wire", async () => {
    await createTauriPythonRuntime().projects.lookupRef("T-1");
    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual(["projects.ref_lookup"]);
  });
});

// ----- Decisions (C43) --------------------------------------------------------

const USER = { type: "user", id: "user", label: "User" } as const;

const answerEvent: ActionDecisionEvent = {
  id: "event-1",
  decision_id: "decision-1",
  number: 1,
  action: "approve",
  option_key: "a",
  option_label: "Ship now",
  text: null,
  note: "",
  by: USER,
  source: "local_user",
  decision_revision: 2,
  created_at: 2,
};

const decision: ActionDecision = {
  id: "decision-1",
  ref: "D-1",
  project_id: "project-1",
  track_id: null,
  title: "Ship?",
  context: "",
  area: "",
  options: [{ key: "a", label: "Ship now", description: "" }],
  recommended_key: "a",
  recommendation: "",
  state: "decided",
  origin: "local_user",
  asked_by: USER,
  answer: answerEvent,
  revision: 2,
  created_at: 1,
  updated_at: 2,
  decided_at: 2,
};

const page = {
  decisions: [decision],
  counts: { open: 0, decided: 1, withdrawn: 0 },
  has_more: false,
  next_cursor: null,
};

function validResults(command: string): unknown {
  if (command === "projects.action_decision_get") return decision;
  if (command === "projects.action_decisions_list") return page;
  if (command === "projects.action_decision_create") return decision;
  if (command === "projects.action_decision_events_list") {
    return { decision_id: "decision-1", events: [answerEvent], total: 1, has_more: false, next_cursor: null };
  }
  return { status: "ok", decision };
}

describe("action board runtime domain: decisions", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockReset();
    vi.mocked(invokeBackend).mockImplementation(async (command: string) => validResults(command) as never);
  });

  it("sends decision commands with exact snake_case arguments and omits what is not given", async () => {
    await listActionDecisions();
    await listActionDecisions({ project_id: "project-1", state: "open", limit: 10, cursor: "4" });
    await createActionDecision({ title: "Ship?" });
    await createActionDecision({
      project_id: "project-1",
      track_id: "track-1",
      title: "Ship?",
      context: "Why\nnow",
      area: "release",
      options: [{ label: "Now" }, { label: "Later", description: "after QA" }],
      recommended_key: "b",
      recommendation: "Later is safer",
    });
    await answerActionDecision("decision-1", 1, { via: "approve" });
    await answerActionDecision("decision-1", 1, { via: "approve", note: "ok" });
    await answerActionDecision("decision-1", 3, { via: "change", option_key: "b" });
    await answerActionDecision("decision-1", 3, { via: "change", text: "Neither", note: "" });
    await reopenActionDecision("decision-1", 4);
    await reopenActionDecision("decision-1", 4, "new facts");
    await withdrawActionDecision("decision-1", 5);
    await withdrawActionDecision("decision-1", 5, "moot");
    await listActionDecisionEvents("decision-1");
    await listActionDecisionEvents("decision-1", { limit: 5, cursor: "2" });

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_decisions_list", {}],
      ["projects.action_decisions_list", { project_id: "project-1", state: "open", limit: 10, cursor: "4" }],
      ["projects.action_decision_create", { title: "Ship?" }],
      [
        "projects.action_decision_create",
        {
          project_id: "project-1",
          track_id: "track-1",
          title: "Ship?",
          context: "Why\nnow",
          area: "release",
          options: [{ label: "Now" }, { label: "Later", description: "after QA" }],
          recommended_key: "b",
          recommendation: "Later is safer",
        },
      ],
      ["projects.action_decision_answer", { id: "decision-1", expected_revision: 1, via: "approve" }],
      ["projects.action_decision_answer", { id: "decision-1", expected_revision: 1, via: "approve", note: "ok" }],
      ["projects.action_decision_answer", { id: "decision-1", expected_revision: 3, via: "change", option_key: "b" }],
      [
        "projects.action_decision_answer",
        { id: "decision-1", expected_revision: 3, via: "change", text: "Neither", note: "" },
      ],
      ["projects.action_decision_reopen", { id: "decision-1", expected_revision: 4 }],
      ["projects.action_decision_reopen", { id: "decision-1", expected_revision: 4, note: "new facts" }],
      ["projects.action_decision_withdraw", { id: "decision-1", expected_revision: 5 }],
      ["projects.action_decision_withdraw", { id: "decision-1", expected_revision: 5, note: "moot" }],
      ["projects.action_decision_events_list", { id: "decision-1" }],
      ["projects.action_decision_events_list", { id: "decision-1", limit: 5, cursor: "2" }],
    ]);
  });

  it("sends only the verbs' own fields: never an id, state, revision, origin, asker or option key", async () => {
    const sneaky = {
      title: "Ship?",
      options: [{ label: "Now", key: "z" }],
      id: "mine",
      state: "decided",
      revision: 9,
      origin: "agent_door",
      asked_by: { type: "agent", id: "x", label: "x" },
    } as unknown as Parameters<typeof createActionDecision>[0];
    await createActionDecision(sneaky);
    const answer = { via: "approve", option_key: "z", text: "t", by: USER } as unknown as Parameters<
      typeof answerActionDecision
    >[2];
    await answerActionDecision("decision-1", 1, answer);

    // An option or text given with approve is sent, so the backend refuses it
    // rather than approving the stored recommendation in its place.
    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_decision_create", { title: "Ship?", options: [{ label: "Now" }] }],
      [
        "projects.action_decision_answer",
        { id: "decision-1", expected_revision: 1, via: "approve", option_key: "z", text: "t" },
      ],
    ]);
  });

  it("returns records and results as the backend gave them", async () => {
    await expect(createActionDecision({ title: "Ship?" })).resolves.toBe(decision);
    await expect(listActionDecisions()).resolves.toStrictEqual(page);
    vi.mocked(invokeBackend).mockResolvedValueOnce({ status: "conflict", decision });
    await expect(reopenActionDecision("decision-1", 1)).resolves.toStrictEqual({ status: "conflict", decision });
    await expect(withdrawActionDecision("decision-1", 2)).resolves.toStrictEqual({ status: "ok", decision });
    await expect(listActionDecisionEvents("decision-1")).resolves.toStrictEqual({
      decision_id: "decision-1",
      events: [answerEvent],
      total: 1,
      has_more: false,
      next_cursor: null,
    });
  });

  it.each([
    ["a missing page", null],
    ["no decision array", { ...page, decisions: null }],
    ["counts that are not totals", { ...page, counts: { open: 1, decided: -1, withdrawn: 0 } }],
    ["no counts", { ...page, counts: undefined }],
    ["more rows without a cursor", { ...page, has_more: true, next_cursor: null }],
    ["a cursor on the last page", { ...page, has_more: false, next_cursor: "1" }],
    ["a malformed decision", { ...page, decisions: [{ ...decision, revision: 0 }] }],
    ["an unknown state", { ...page, decisions: [{ ...decision, state: "closed" }] }],
    ["a foreign alias", { ...page, decisions: [{ ...decision, ref: "T-1" }] }],
  ])("refuses a decisions page with %s", async (_label, raw) => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(raw as never);
    await expect(listActionDecisions()).rejects.toThrow("invalid action decisions page");
  });

  it.each([
    ["an unknown status", { status: "committed", decision }],
    ["no decision", { status: "ok" }],
    ["a malformed decision", { status: "conflict", decision: { ...decision, id: "" } }],
  ])("refuses a write result with %s", async (_label, raw) => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(raw as never);
    await expect(answerActionDecision("decision-1", 1, { via: "approve" })).rejects.toThrow(
      "invalid action decision result",
    );
  });

  it("refuses a history page whose total is not a count or whose cursor is inconsistent", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce({
      decision_id: "decision-1",
      events: [answerEvent],
      total: 0.5,
      has_more: false,
      next_cursor: null,
    } as never);
    await expect(listActionDecisionEvents("decision-1")).rejects.toThrow("invalid action decision events page");
    vi.mocked(invokeBackend).mockResolvedValueOnce({
      decision_id: "decision-1",
      events: [{ ...answerEvent, number: 0 }],
      total: 1,
      has_more: false,
      next_cursor: null,
    } as never);
    await expect(listActionDecisionEvents("decision-1")).rejects.toThrow("invalid action decision events page");
  });

  it("reads only the requested decision by ID and rejects mismatched or malformed results", async () => {
    const { getDecision } = createTauriPythonRuntime().actionItems;
    await expect(getDecision!("decision-1")).resolves.toEqual(decision);
    expect(invokeBackend).toHaveBeenCalledWith("projects.action_decision_get", { id: "decision-1" });
    await expect(getDecision!("other")).rejects.toThrow("invalid action decision result");
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ...decision, project_id: 42 } as never);
    await expect(getDecision!("decision-1")).rejects.toThrow("invalid action decision result");
  });

  it("routes the runtime contract's decision methods to the decision wires", async () => {
    const runtime = createTauriPythonRuntime();

    await runtime.actionItems.listDecisions({ project_id: "project-1" });
    await runtime.actionItems.createDecision({ title: "Ship?" });
    await runtime.actionItems.answerDecision("decision-1", 1, { via: "approve" });
    await runtime.actionItems.reopenDecision("decision-1", 2);
    await runtime.actionItems.withdrawDecision("decision-1", 3);
    await runtime.actionItems.listDecisionEvents("decision-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "projects.action_decisions_list",
      "projects.action_decision_create",
      "projects.action_decision_answer",
      "projects.action_decision_reopen",
      "projects.action_decision_withdraw",
      "projects.action_decision_events_list",
    ]);
  });

  it("types a D-<n> lookup as a decision", async () => {
    const found: RefLookupResult = {
      ref: "D-1",
      kind: "decision",
      task: null,
      track: null,
      thread: null,
      comment: null,
      decision,
    };
    vi.mocked(invokeBackend).mockResolvedValueOnce(found as never);
    await expect(lookupRef("D-1")).resolves.toBe(found);
  });
});

// The shared fake backend (used by the UI slices) follows the same rules as
// lens/domains/projects/action_decisions.py: same refusal texts, conflicts,
// pagination and events. Parity is pinned here through the real domain
// functions.
describe("fake backend parity: decisions", () => {
  let fake: ReturnType<typeof createFakeActionItemsBackend>;
  let frames: Array<Record<string, unknown>>;

  beforeEach(() => {
    fake = createFakeActionItemsBackend();
    frames = [];
    fake.channels.set(
      "agui",
      new Set([
        (frame: unknown) => {
          const value = JSON.parse(String(frame).replace(/^data: /, "")) as { name: string; value: Record<string, unknown> };
          if (value.name === "action_items_changed") frames.push(value.value);
        },
      ]),
    );
    vi.mocked(invokeBackend).mockReset();
    vi.mocked(invokeBackend).mockImplementation(
      (command: string, args?: Record<string, unknown>) => fake.invoke(command, args ?? {}) as never,
    );
  });

  const refused = (message: string) =>
    expect.objectContaining({ message: expect.stringMatching(new RegExp(`: ${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)) });

  it("creates insert-only with host-assigned id, alias, keys, state and asker", async () => {
    fake.seedTrack({ project_id: "p1", name: "Seeded" });
    const first = await createActionDecision({
      project_id: "p1",
      title: "  Ship?  ",
      options: [{ label: " Now " }, { label: "Later", description: "after QA" }],
      recommended_key: "b",
    });
    expect(first).toMatchObject({
      ref: "D-1",
      title: "Ship?",
      options: [
        { key: "a", label: "Now", description: "" },
        { key: "b", label: "Later", description: "after QA" },
      ],
      state: "open",
      origin: "local_user",
      asked_by: USER,
      answer: null,
      revision: 1,
      decided_at: null,
      track_id: null,
    });
    const second = await createActionDecision({ title: "Ship?" });
    expect(second.ref).toBe("D-2");
    expect(second.id).not.toBe(first.id);
    expect(frames).toEqual([
      { kind: "decision", change: "created", decisionId: first.id, projectId: "p1", revision: 1 },
      { kind: "decision", change: "created", decisionId: second.id, projectId: null, revision: 1 },
    ]);
    await expect(fake.invoke("projects.action_decision_create", { title: "x", state: "decided" })).rejects.toThrow(
      "Extra inputs are not permitted",
    );
    await expect(
      fake.invoke("projects.action_decision_create", { title: "x", options: [{ key: "z", label: "Mine" }] }),
    ).rejects.toThrow("Extra inputs are not permitted");
  });

  it.each([
    [{ title: " " }, "decision title cannot be empty"],
    [{ title: "x".repeat(201) }, "decision title exceeds 200 characters"],
    [{ title: "two\nlines" }, "decision title contains control characters"],
    [{ title: "t", context: "c".repeat(8001) }, "decision context exceeds 8000 characters"],
    [{ title: "t", area: "a".repeat(61) }, "decision area exceeds 60 characters"],
    [{ title: "t", options: "abcdefghi".split("").map((label) => ({ label })) }, "decision options exceed 8"],
    [{ title: "t", options: [{ label: "" }] }, "decision option label cannot be empty"],
    [{ title: "t", options: [{ label: "l".repeat(301) }] }, "decision option label exceeds 300 characters"],
    [{ title: "t", options: [{ label: "x", description: "d".repeat(2001) }] }, "decision option description exceeds 2000 characters"],
    [{ title: "t", options: [{ label: "Same" }, { label: " Same " }] }, "decision option labels must be unique"],
    [{ title: "t", recommendation: "r".repeat(2001) }, "decision recommendation exceeds 2000 characters"],
    [{ title: "t", recommended_key: "a" }, "recommended_key must be one of the option keys"],
    [{ title: "t", project_id: "../x" }, "invalid project id"],
    [{ title: "t", project_id: "nope" }, "project not found: nope"],
    [{ title: "t", track_id: "track-1" }, "a decision needs a project to have a track"],
    [{ title: "t", project_id: "p1", track_id: "missing" }, "action track not found: missing"],
  ])("refuses create input %# like the backend", async (input, message) => {
    await expect(createActionDecision(input as Parameters<typeof createActionDecision>[0])).rejects.toEqual(
      refused(message),
    );
    expect(fake.decisions.size).toBe(0);
    expect(frames).toEqual([]);
  });

  it("checks track membership and keeps archived tracks eligible", async () => {
    const foreign = fake.seedTrack({ project_id: "p2", name: "Other" });
    await expect(createActionDecision({ title: "t", project_id: "p1", track_id: foreign.id })).rejects.toEqual(
      refused(`action track ${foreign.id} belongs to another project`),
    );
    const archived = fake.seedTrack({ project_id: "p1", name: "Old", state: "archived" });
    await expect(createActionDecision({ title: "t", project_id: "p1", track_id: archived.id })).resolves.toMatchObject({
      track_id: archived.id,
    });
  });

  it("refuses approve options, missing recommendations and bad changes with the backend's words", async () => {
    const d = await createActionDecision({ title: "t", options: [{ label: "A" }, { label: "B" }], recommended_key: "b" });
    const bare = await createActionDecision({ title: "t", options: [{ label: "A" }] });
    frames.length = 0;
    const calls: Array<[Record<string, unknown>, string]> = [
      [{ id: d.id, expected_revision: 1, via: "approve", option_key: "a" }, "approve takes no option_key or text; it selects the stored recommendation"],
      [{ id: d.id, expected_revision: 1, via: "approve", text: "mine" }, "approve takes no option_key or text; it selects the stored recommendation"],
      [{ id: bare.id, expected_revision: 1, via: "approve" }, "D-2 has no recommended option to approve"],
      [{ id: d.id, expected_revision: 1, via: "change" }, "change takes exactly one of option_key or text"],
      [{ id: d.id, expected_revision: 1, via: "change", option_key: "a", text: "t" }, "change takes exactly one of option_key or text"],
      [{ id: d.id, expected_revision: 1, via: "change", option_key: "z" }, "D-1 has no option z"],
      [{ id: d.id, expected_revision: 1, via: "change", text: "  " }, "answer text cannot be empty"],
      [{ id: d.id, expected_revision: 1, via: "change", text: "t".repeat(4001) }, "answer text exceeds 4000 characters"],
      [{ id: d.id, expected_revision: 1, via: "change", text: "ok", note: "n".repeat(4001) }, "decision note exceeds 4000 characters"],
      [{ id: d.id, expected_revision: 1, via: "choose" }, "via must be approve or change"],
      [{ id: d.id, expected_revision: 0, via: "approve" }, "invalid expected_revision"],
      [{ id: "nope", expected_revision: 1, via: "approve" }, "action decision not found: nope"],
      [{ id: " ", expected_revision: 1, via: "approve" }, "decision id cannot be empty"],
    ];
    for (const [args, message] of calls) {
      await expect(fake.invoke("projects.action_decision_answer", args)).rejects.toEqual(refused(message));
    }
    expect(fake.decisionEvents.length).toBe(0);
    expect(frames).toEqual([]);

    const approved = await answerActionDecision(d.id, 1, { via: "approve", note: "go" });
    expect(approved.status).toBe("ok");
    expect(approved.decision).toMatchObject({ state: "decided", revision: 2 });
    expect(approved.decision.answer).toMatchObject({
      action: "approve",
      option_key: "b",
      option_label: "B",
      text: null,
      note: "go",
      number: 1,
      decision_revision: 2,
      by: USER,
      source: "local_user",
    });
    const written = await answerActionDecision(bare.id, 1, { via: "change", text: "Neither" });
    expect(written.decision.answer).toMatchObject({ action: "change", option_key: null, option_label: null, text: "Neither" });
    expect(frames.map((frame) => frame.change)).toEqual(["answered", "answered"]);
  });

  it("refuses every illegal transition and returns the current row on a stale revision", async () => {
    const d = await createActionDecision({ title: "t", options: [{ label: "A" }], recommended_key: "a" });
    await expect(reopenActionDecision(d.id, 1)).rejects.toEqual(refused("D-1 is already open"));
    const decided = (await answerActionDecision(d.id, 1, { via: "approve" })).decision;
    await expect(answerActionDecision(d.id, 2, { via: "approve" })).rejects.toEqual(
      refused("D-1 is decided; reopen it before answering again"),
    );
    await expect(withdrawActionDecision(d.id, 2)).rejects.toEqual(refused("D-1 is decided; reopen it before withdrawing"));
    frames.length = 0;
    const history = fake.decisionEvents.length;
    // The revision is compared before the state.
    for (const result of [
      await answerActionDecision(d.id, 1, { via: "change", text: "mine" }),
      await reopenActionDecision(d.id, 1),
      await withdrawActionDecision(d.id, 1),
    ]) {
      expect(result).toStrictEqual({ status: "conflict", decision: decided });
    }
    expect(frames).toEqual([]);
    expect(fake.decisionEvents.length).toBe(history);

    const reopened = (await reopenActionDecision(d.id, 2, "new facts")).decision;
    expect(reopened).toMatchObject({ state: "open", revision: 3, answer: null, decided_at: null });
    const withdrawn = (await withdrawActionDecision(d.id, 3)).decision;
    expect(withdrawn.state).toBe("withdrawn");
    await expect(withdrawActionDecision(d.id, 4)).rejects.toEqual(refused("D-1 is already withdrawn"));
    await expect(answerActionDecision(d.id, 4, { via: "approve" })).rejects.toEqual(
      refused("D-1 is withdrawn; reopen it before answering"),
    );
    expect((await reopenActionDecision(d.id, 4)).decision.state).toBe("open");
    expect(frames.map((frame) => frame.change)).toEqual(["reopened", "withdrawn", "reopened"]);
    const events = await listActionDecisionEvents(d.id);
    expect(events.events.map((event) => [event.number, event.action])).toEqual([
      [1, "approve"],
      [2, "reopen"],
      [3, "withdraw"],
      [4, "reopen"],
    ]);
    expect(events.events[0]).toStrictEqual(decided.answer);
  });

  it("pages in D-<n> order with true totals, cursors and the same bounds", async () => {
    for (let i = 0; i < 5; i += 1) await createActionDecision({ title: `d${i}`, project_id: i < 4 ? "p1" : "p2" });
    const list = await listActionDecisions({ project_id: "p1", limit: 2 });
    expect(list.decisions.map((d) => d.ref)).toEqual(["D-1", "D-2"]);
    expect(list).toMatchObject({ has_more: true, next_cursor: "2", counts: { open: 4, decided: 0, withdrawn: 0 } });
    await createActionDecision({ title: "late", project_id: "p1" });
    const next = await listActionDecisions({ project_id: "p1", limit: 2, cursor: list.next_cursor! });
    expect(next.decisions.map((d) => d.ref)).toEqual(["D-3", "D-4"]);
    const last = await listActionDecisions({ project_id: "p1", limit: 2, cursor: next.next_cursor! });
    expect(last).toMatchObject({ has_more: false, next_cursor: null, counts: { open: 5 } });
    expect(last.decisions.map((d) => d.ref)).toEqual(["D-6"]);
    expect((await listActionDecisions({ state: "decided" })).decisions).toEqual([]);
    expect((await listActionDecisions()).counts).toEqual({ open: 6, decided: 0, withdrawn: 0 });
    for (const [args, message] of [
      [{ limit: 0 }, "limit must be 1-100"],
      [{ limit: 101 }, "limit must be 1-100"],
      [{ cursor: "01" }, "invalid cursor"],
      [{ state: "closed" }, "invalid decision state: must be open, decided or withdrawn"],
    ] as const) {
      await expect(fake.invoke("projects.action_decisions_list", args)).rejects.toEqual(refused(message));
    }
    const defaults = await listActionDecisions();
    expect(defaults.decisions).toHaveLength(6);
  });

  it("stops a page at the byte budget and pages history with a true total", async () => {
    const wide = "\u{1F600}";
    for (let i = 0; i < 10; i += 1) {
      await createActionDecision({
        title: wide.repeat(200),
        context: wide.repeat(8000),
        options: Array.from({ length: 8 }, (_v, k) => ({ label: `${k}${wide.repeat(299)}`, description: wide.repeat(2000) })),
        recommendation: wide.repeat(2000),
      });
    }
    const first = await listActionDecisions({ limit: 100 });
    expect(first.decisions.length).toBeGreaterThan(0);
    expect(first.decisions.length).toBeLessThan(10);
    expect(first.has_more).toBe(true);
    const rest = await listActionDecisions({ limit: 100, cursor: first.next_cursor! });
    expect([...first.decisions, ...rest.decisions].map((d) => d.ref)).toEqual(
      Array.from({ length: 10 }, (_v, i) => `D-${i + 1}`),
    );

    const d = await createActionDecision({ title: "h", options: [{ label: "A" }], recommended_key: "a" });
    let revision = 1;
    for (let i = 0; i < 3; i += 1) {
      revision = (await answerActionDecision(d.id, revision, { via: "approve" })).decision.revision;
      revision = (await reopenActionDecision(d.id, revision)).decision.revision;
    }
    const page1 = await listActionDecisionEvents(d.id, { limit: 4 });
    expect(page1).toMatchObject({ decision_id: d.id, total: 6, has_more: true, next_cursor: "4" });
    const page2 = await listActionDecisionEvents(d.id, { limit: 4, cursor: page1.next_cursor! });
    expect(page2.events.map((event) => event.number)).toEqual([5, 6]);
    expect(page2).toMatchObject({ has_more: false, next_cursor: null, total: 6 });
    await expect(listActionDecisionEvents("nope")).rejects.toEqual(refused("action decision not found: nope"));
  });

  it("refuses deleting a track a decision names, before detaching any task", async () => {
    const track = fake.seedTrack({ project_id: "p1", name: "Used" });
    fake.table.set("task-1", { id: "task-1", title: "T", egregoreProjectId: "p1", trackId: track.id, updatedAt: 1 } as PersistedActionItem);
    await createActionDecision({ title: "t", project_id: "p1", track_id: track.id });
    frames.length = 0;
    await expect(deleteActionTrack(track.id)).rejects.toEqual(
      refused(`action track ${track.ref} cannot be deleted: 1 decision refers to it; archive the track instead`),
    );
    expect(fake.table.get("task-1")?.trackId).toBe(track.id);
    expect(fake.tracks.has(track.id)).toBe(true);
    expect(frames).toEqual([]);
    await createActionDecision({ title: "t2", project_id: "p1", track_id: track.id });
    await expect(deleteActionTrack(track.id)).rejects.toEqual(
      refused(`action track ${track.ref} cannot be deleted: 2 decisions refer to it; archive the track instead`),
    );
    await expect(updateActionTrack(track.id, { state: "archived" })).resolves.toMatchObject({ state: "archived" });
  });

  it("forgets decisions on reset", async () => {
    await createActionDecision({ title: "t" });
    fake.reset();
    expect(fake.decisions.size).toBe(0);
    vi.mocked(invokeBackend).mockImplementation(
      (command: string, args?: Record<string, unknown>) => fake.invoke(command, args ?? {}) as never,
    );
    await expect(createActionDecision({ title: "again" })).resolves.toMatchObject({ ref: "D-1" });
  });
});

// The backend's argument models type-check before any rule runs: an explicit
// null is refused for every StrictStr / list field with a default (only an
// omitted field takes the default), and text that cannot be encoded as UTF-8
// (a lone UTF-16 surrogate) is "<label> is not valid text".
describe("fake backend parity: null fields and lone surrogates", () => {
  let fake: ReturnType<typeof createFakeActionItemsBackend>;
  let frames: Array<Record<string, unknown>>;

  beforeEach(() => {
    fake = createFakeActionItemsBackend();
    frames = [];
    fake.channels.set(
      "agui",
      new Set([
        (frame: unknown) => {
          const value = JSON.parse(String(frame).replace(/^data: /, "")) as { name: string; value: Record<string, unknown> };
          if (value.name === "action_items_changed") frames.push(value.value);
        },
      ]),
    );
  });

  it.each([
    [{ context: null }, "context: Input should be a valid string"],
    [{ area: null }, "area: Input should be a valid string"],
    [{ recommendation: null }, "recommendation: Input should be a valid string"],
    [{ options: null }, "options: Input should be a valid list"],
    [{ options: [{ label: "A", description: null }] }, "description: Input should be a valid string"],
    [{ title: null }, "title: Input should be a valid string"],
  ])("refuses an explicit null on create (%o) with no write and no frame", async (fields, message) => {
    await expect(fake.invoke("projects.action_decision_create", { title: "t", ...fields })).rejects.toThrow(message);
    expect(fake.decisions.size).toBe(0);
    expect(frames).toEqual([]);
  });

  it("still takes null for the nullable fields, as the backend does", async () => {
    const created = (await fake.invoke("projects.action_decision_create", {
      title: "t",
      project_id: null,
      track_id: null,
      recommended_key: null,
      options: [{ label: "A" }],
    })) as ActionDecision;
    expect(created).toMatchObject({ project_id: null, track_id: null, recommended_key: null });
    await expect(
      fake.invoke("projects.action_decision_answer", {
        id: created.id,
        expected_revision: 1,
        via: "change",
        option_key: null,
        text: "words",
      }),
    ).resolves.toMatchObject({ status: "ok" });
  });

  it.each(["projects.action_decision_answer", "projects.action_decision_reopen", "projects.action_decision_withdraw"])(
    "refuses an explicit null note on %s with no write and no frame",
    async (command) => {
      const created = (await fake.invoke("projects.action_decision_create", {
        title: "t",
        options: [{ label: "A" }],
        recommended_key: "a",
      })) as ActionDecision;
      let revision = 1;
      if (command === "projects.action_decision_reopen") {
        revision = ((await fake.invoke("projects.action_decision_answer", {
          id: created.id,
          expected_revision: 1,
          via: "approve",
        })) as { decision: ActionDecision }).decision.revision;
      }
      frames.length = 0;
      const history = fake.decisionEvents.length;
      const args: Record<string, unknown> = { id: created.id, expected_revision: revision, note: null };
      if (command === "projects.action_decision_answer") args.via = "approve";
      await expect(fake.invoke(command, args)).rejects.toThrow("note: Input should be a valid string");
      expect(fake.decisionEvents.length).toBe(history);
      expect(fake.decisions.get(created.id)?.revision).toBe(revision);
      expect(frames).toEqual([]);
    },
  );

  it.each([
    [{ title: "a\ud800b" }, "decision title is not valid text"],
    [{ title: "t", context: "lone \udc00 low" }, "decision context is not valid text"],
    [{ title: "t", area: "\ud83d" }, "decision area is not valid text"],
    [{ title: "t", options: [{ label: "A\udfff" }] }, "decision option label is not valid text"],
    [{ title: "t", options: [{ label: "A", description: "x\ud800" }] }, "decision option description is not valid text"],
    [{ title: "t", recommendation: "\udc00\ud800" }, "decision recommendation is not valid text"],
  ])("refuses a lone surrogate on create (%o) with no write and no frame", async (fields, message) => {
    await expect(fake.invoke("projects.action_decision_create", fields)).rejects.toThrow(message);
    expect(fake.decisions.size).toBe(0);
    expect(frames).toEqual([]);
  });

  it("refuses a lone surrogate in an answer or a note, and keeps paired surrogates", async () => {
    const created = (await fake.invoke("projects.action_decision_create", {
      title: "Paired \u{1F600} is fine",
      options: [{ label: "A" }],
    })) as ActionDecision;
    expect(created.title).toBe("Paired \u{1F600} is fine");
    frames.length = 0;
    await expect(
      fake.invoke("projects.action_decision_answer", { id: created.id, expected_revision: 1, via: "change", text: "x\ud800" }),
    ).rejects.toThrow("answer text is not valid text");
    await expect(
      fake.invoke("projects.action_decision_withdraw", { id: created.id, expected_revision: 1, note: "\udc00" }),
    ).rejects.toThrow("decision note is not valid text");
    expect(fake.decisionEvents.length).toBe(0);
    expect(frames).toEqual([]);
  });
});

describe("action board runtime domain: associations", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockReset();
    vi.mocked(invokeBackend).mockImplementation(async (command: string, args?: Record<string, unknown>) => ({
      command,
      args,
    }) as never);
  });

  it("sends association commands with exact snake_case arguments", async () => {
    await listActionItemAssociations("item-1");
    await addActionItemDocument({ item_id: "item-1", kind: "file", target: "/tmp/spec.md", label: "Spec" });
    await removeActionItemDocument("doc_1");
    await readActionItemDocumentImage("doc_2");
    await addActionItemLink({ source_item_id: "item-1", target_item_id: "item-2", kind: "blocked_by" });
    await updateActionItemLink({ id: "lnk_1", kind: "relates_to", item_id: "item-1" });
    await removeActionItemLink("lnk_1");

    expect(vi.mocked(invokeBackend).mock.calls).toStrictEqual([
      ["projects.action_item_associations_list", { item_id: "item-1" }],
      ["projects.action_item_document_add", { item_id: "item-1", kind: "file", target: "/tmp/spec.md", label: "Spec" }],
      ["projects.action_item_document_remove", { id: "doc_1" }],
      ["projects.action_item_document_read_image", { document_id: "doc_2" }],
      ["projects.action_item_link_add", { source_item_id: "item-1", target_item_id: "item-2", kind: "blocked_by" }],
      ["projects.action_item_link_update", { id: "lnk_1", kind: "relates_to", item_id: "item-1" }],
      ["projects.action_item_link_remove", { id: "lnk_1" }],
    ]);
  });

  it("binds all association methods on the tauri python runtime", () => {
    const runtime = createTauriPythonRuntime();
    expect(runtime.actionItems.listAssociations).toBe(listActionItemAssociations);
    expect(runtime.actionItems.addDocument).toBe(addActionItemDocument);
    expect(runtime.actionItems.removeDocument).toBe(removeActionItemDocument);
    expect(runtime.actionItems.readDocumentImage).toBe(readActionItemDocumentImage);
    expect(runtime.actionItems.addLink).toBe(addActionItemLink);
    expect(runtime.actionItems.updateLink).toBe(updateActionItemLink);
    expect(runtime.actionItems.removeLink).toBe(removeActionItemLink);
  });
});
