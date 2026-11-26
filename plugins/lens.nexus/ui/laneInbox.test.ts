// The lane inbox model (card T-248): which Nexus deliveries are messages,
// which are notifications, which are neither; counts, read state, held and
// failed deliveries, the peek and the trace's words. Earl: "separate nexus
// notifications and messages"; "notifications are like the push pr,
// anything that isnt from a channel or dm".
import { describe, expect, it } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import {
  classifyBusBlock,
  groupItems,
  heldFor,
  inboxTime,
  itemTime,
  displayTime,
  inboxCounts,
  inboxItemsFromRows,
  inboxQuiet,
  inboxTabLabel,
  freshIds,
  anchorFor,
  inboxCountsKnown,
  mergeHeld,
  needsYou,
  parseDeliveryFailure,
  peekItems,
  rowInboxItems,
  rowTextOutsideBlocks,
  sessionDelivery,
  traceLabel,
  traceSenders,
  type InboxItem,
  type InboxReads,
} from "./laneInbox";
import { PASTED_DM_PAIR_TURN, PASTED_THREAD_TURN, PASTED_WITH_TRAILING_TEXT_TURN, QUEUED_AGENT_MESSAGE_TURN } from "./pastedContentFixtures";
import { unwrapPastedContent } from "./pastedContent";

const ME = "s_436c4b27e16f4767ab3ae8e5a93310e1";

function bus(attrs: Record<string, string>, body: string): string {
  const marks = Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ");
  return `<nexus ${marks}>${body}</nexus>`;
}

function batch(...blocks: string[]): string {
  return `<nexus-batch total="${blocks.length}" receiver="${ME}">\n${blocks.join("\n")}\n</nexus-batch>`;
}

function row(body: string, extra: Partial<NexusConversationRow> = {}): NexusConversationRow {
  return { key: "r1", author: "Earl Tan", authorKind: "human", sessionId: ME, mine: true, when: 1_000, body, ...extra };
}

// Shapes taken from trisha's record (2026-11-25).
const THREAD = bus({ from: "Earl Tan", kind: "agent", scope: "thread", id: "m_thread1", target: "thread:Nexus", thread: "Nexus" }, "any way can I restart");
const DM = bus({ from: "paul", kind: "agent", scope: "dm", id: "m_dm1", target: `dm:${ME}` }, "Official c41b7476 HELD on three P1s");
const REMINDER = bus({ from: "stale-check-reminder", kind: "notification", scope: "dm", id: "m_rem1", target: `dm:${ME}` },
  "Hourly reminder (set by Earl 2026-11-22): have a subagent check for stale branches");
const PR = bus({ from: "pr-watch", kind: "notification", scope: "dm", id: "m_pr1" }, "PR #32 Approvals: verify passed. 14 checks green");
const FAILED = bus({ from: "nexus", kind: "notification", scope: "dm", id: "m_fail1" },
  "Delivery to neon (s_6e6d256d53534e7c84828bb227833b22) failed (contract_error): headed raw PTY did not show the pasted turn in its composer within 5s; refusing to send Enter.");

describe("classification: message, notification, or neither", () => {
  it("a channel post is a channel post and a DM a DM, whoever wrote them (Earl: channels are not DMs)", () => {
    expect(classifyBusBlock({ kind: "agent", scope: "thread", thread: "Nexus" })).toBe("channel");
    expect(classifyBusBlock({ kind: "agent", scope: "dm", thread: null })).toBe("dm");
    expect(classifyBusBlock({ kind: "human", scope: "dm", thread: null })).toBe("dm");
    expect(classifyBusBlock({ kind: "agent", scope: "", thread: "Lens Team" })).toBe("channel");
  });

  it("kind=notification decides before scope: a notification marked scope=dm is still a notification", () => {
    expect(classifyBusBlock({ kind: "notification", scope: "dm", thread: null })).toBe("notification");
    expect(classifyBusBlock({ kind: "Notification", scope: "thread", thread: "Nexus" })).toBe("notification");
  });

  it("anything else Nexus delivers, not from a channel or a DM, is a notification", () => {
    expect(classifyBusBlock({ kind: "agent", scope: "post", thread: null })).toBe("notification");
    expect(classifyBusBlock({ kind: "", scope: "", thread: null })).toBe("notification");
  });

  it("reads every block of a delivered turn, each in its kind", () => {
    const items = rowInboxItems(row(batch(THREAD, DM, REMINDER, PR, FAILED)));
    expect(items.map((item) => [item.id, item.category])).toEqual([
      ["m_thread1", "channel"], ["m_dm1", "dm"], ["m_rem1", "notification"], ["m_pr1", "notification"], ["m_fail1", "notification"],
    ]);
    expect(items[0]).toMatchObject({ from: "Earl Tan", thread: "Nexus", body: "any way can I restart", rowKey: "r1", when: 1_000 });
  });

  it("reads real paste-wrapped turns once unwrapped", () => {
    expect(rowInboxItems(row(unwrapPastedContent(PASTED_THREAD_TURN))).map((item) => item.category)).toEqual(["channel"]);
    expect(rowInboxItems(row(unwrapPastedContent(PASTED_DM_PAIR_TURN))).map((item) => item.from)).toEqual(["paul", "paul"]);
  });

  it("the agent's own events and text are neither: a subagent's report, a task notification, its own words, a tool call", () => {
    expect(rowInboxItems(row(unwrapPastedContent(QUEUED_AGENT_MESSAGE_TURN)))).toEqual([]);
    expect(rowInboxItems(row("<task-notification><task-id>a1</task-id><status>completed</status></task-notification>"))).toEqual([]);
    expect(rowInboxItems(row(DM, { mine: false }))).toEqual([]);
    expect(rowInboxItems(row(DM, { tool: { id: "t1", name: "Bash", status: "done", args: "", result: "" } }))).toEqual([]);
    expect(rowInboxItems(row(DM, { channel: "reasoning" }))).toEqual([]);
    expect(rowInboxItems(row("plain words from Earl"))).toEqual([]);
  });

  it("is only for an agent's session lane", () => {
    expect(rowInboxItems(row(DM), "thread")).toEqual([]);
    expect(rowInboxItems(row(DM), "dm")).toEqual([]);
  });

  it("keeps what was typed after the paste for the conversation", () => {
    const body = unwrapPastedContent(PASTED_WITH_TRAILING_TEXT_TURN);
    expect(rowInboxItems(row(body))).toHaveLength(1);
    expect(rowTextOutsideBlocks(row(body))).toContain("can you run two subagents?");
    expect(rowTextOutsideBlocks(row(batch(DM)))).toBe("");
  });

  it("lists each item once across rows, oldest first", () => {
    const items = inboxItemsFromRows([
      row(batch(DM), { key: "a", when: 1 }),
      row("agent text", { key: "b", mine: false, when: 2 }),
      row(batch(DM, THREAD), { key: "c", when: 3 }),
    ]);
    expect(items.map((item) => [item.id, item.rowKey])).toEqual([["m_dm1", "a"], ["m_thread1", "c"]]);
  });

  it("suppresses messages from the quiet ticket-updates channel from entering the lane inbox", () => {
    const ticketUpdate = bus(
      { from: "neon", kind: "agent", scope: "thread", id: "m_tu1", target: "thread:ticket-updates", thread: "ticket-updates" },
      '{"type":"ticket-update","source":"action-board","v":1,"ticket":"T-278","kind":"note","body":"quiet"}',
    );
    expect(rowInboxItems(row(batch(ticketUpdate)))).toEqual([]);
    expect(sessionDelivery(row(batch(ticketUpdate)))).not.toBeNull();
    const mixed = rowInboxItems(row(batch(ticketUpdate, THREAD)));
    expect(mixed.map((item) => item.id)).toEqual(["m_thread1"]);
  });
});

// Reviewer probes (2d574538, L2 and L3) and the rule they led to: a row is a
// Nexus delivery only when it IS the envelope the daemon writes (a
// nexus-batch wrapper, or nothing but nexus elements), after the paste
// envelope is removed. Text the person typed beside a complete batch
// on its own line is cleanly separable and stays theirs; anything else keeps
// the whole turn in the conversation.
describe("only the daemon's envelope is a delivery", () => {
  const TAG = '<nexus from="paul" kind="agent" scope="dm" id="m_q1">test</nexus>';

  it("L3: a tag mentioned mid-sentence keeps the turn whole in the conversation", () => {
    const body = `Hey trisha, why did ${TAG} fail?`;
    expect(rowInboxItems(row(body))).toEqual([]);
    expect(sessionDelivery(row(body))).toBeNull();
  });

  it.each([
    ["inside a code block", "```\n" + batch(DM) + "\n```"],
    ["inside an indented code block", "    " + TAG],
    ["inside a quote", "> " + TAG],
    ["in an unclosed fence", "look at this:\n~~~xml\n" + batch(DM)],
    ["with words straight after it on the same line", batch(DM) + " and also this"],
  ])("a delivery %s is not one", (_label, body) => {
    expect(rowInboxItems(row(body))).toEqual([]);
  });

  it("L2: a pasted subagent report that quotes a nexus tag is a subagent report, never an inbox item", () => {
    const body = `<pasted_content id="7be1">\n<agent-message from="a92353a51fb90c00c">\nI saw ${TAG} in the lane.\n</agent-message>\n</pasted_content id="7be1">`;
    expect(sessionDelivery(row(body))).toBeNull();
    expect(inboxItemsFromRows([row(body)])).toEqual([]);
  });

  it("a whole batch, bare elements, and a pasted batch are deliveries", () => {
    expect(rowInboxItems(row(batch(DM, THREAD))).map((item) => item.id)).toEqual(["m_dm1", "m_thread1"]);
    expect(rowInboxItems(row(`${DM}\n${THREAD}`)).map((item) => item.id)).toEqual(["m_dm1", "m_thread1"]);
    expect(rowInboxItems(row(PASTED_THREAD_TURN)).map((item) => item.category)).toEqual(["channel"]);
  });

  it.each(["before", "after"])("keeps a literal batch marker in a DM queued %s the human text", position => {
    const text = "Is the `<nexus-batch>` marker required?";
    const envelope = batch(bus({ from: "paul", kind: "agent", scope: "dm", id: "m_marker" }, text));
    const delivery = sessionDelivery(row(position === "before" ? `${envelope}\na` : `a\n${envelope}`));
    expect(delivery?.typed).toBe("a");
    expect(delivery?.items).toMatchObject([{ id: "m_marker", body: text }]);
  });

  it("keeps unmatched backticks in adjacent messages with their own senders", () => {
    const first = bus({ from: "paul", scope: "dm", id: "m_first" }, "unfinished `command");
    const second = bus({ from: "Bob", scope: "dm", id: "m_second" }, "another `command");
    expect(rowInboxItems(row(first + second)).map(item => [item.from, item.body])).toEqual([
      ["paul", "unfinished `command"], ["Bob", "another `command"],
    ]);
  });

  it("preserves an unfinished opener and the words before a real trailing batch", () => {
    const typed = "Is this valid?\n<nexus-batch\nPlease keep this line.";
    const delivery = sessionDelivery(row(`${typed}\n${batch(DM)}`));
    expect(delivery?.typed).toBe(typed);
    expect(delivery?.items.map(item => item.id)).toEqual(["m_dm1"]);
  });

  it("keeps a batch with an unclosed child in the person's text", () => {
    const broken = batch('<nexus from="first" scope="dm">unfinished', DM);
    expect(sessionDelivery(row(broken))).toBeNull();
    const delivery = sessionDelivery(row(`${broken}\n${batch(THREAD)}`));
    expect(delivery?.typed).toBe(broken);
    expect(delivery?.items.map(item => item.id)).toEqual(["m_thread1"]);
  });

  it("preserves Markdown indentation and trailing spaces after a leading batch", () => {
    const typed = "    const x = 1  \r\n\tsecond line  ";
    expect(sessionDelivery(row(`${batch(DM)}\r\n${typed}`))?.typed).toBe(typed);
    expect(sessionDelivery(row(`${typed}\r\n\r\n${batch(DM)}`))?.typed).toBe(typed);
  });

  it("keeps an earlier batch example in the question and extracts the trailing delivery", () => {
    const typed = `I saw this transcript\n${batch(THREAD)}\nWhy was it rendered?`;
    const delivery = sessionDelivery(row(`${typed}\n${batch(DM)}`));
    expect(delivery?.typed).toBe(typed);
    expect(delivery?.items.map(item => item.id)).toEqual(["m_dm1"]);
  });

  // Re-review L3b (6bf68973): only the first batch was taken.
  it("two batches on separate lines: both go to the inbox, nothing is left as typed text", () => {
    const delivery = sessionDelivery(row(`${batch(DM)}\n${batch(THREAD)}`))!;
    expect(delivery.items.map((item) => item.id)).toEqual(["m_dm1", "m_thread1"]);
    expect(delivery.typed).toBe("");
  });

  it("two adjacent batches (as the daemon writes them): both go to the inbox", () => {
    const delivery = sessionDelivery(row(`${batch(DM)}${batch(THREAD)}`))!;
    expect(delivery.items.map((item) => item.id)).toEqual(["m_dm1", "m_thread1"]);
    expect(delivery.typed).toBe("");
  });

  it("three batches, and a batch followed by a bare nexus element: all items in order", () => {
    expect(rowInboxItems(row(`${batch(DM)}\n${batch(THREAD)}${batch(PR)}`)).map((item) => item.id)).toEqual(["m_dm1", "m_thread1", "m_pr1"]);
    expect(rowInboxItems(row(`${batch(DM)}\n${REMINDER}`)).map((item) => item.id)).toEqual(["m_dm1", "m_rem1"]);
  });

  it("batches followed by the person's own text on its own line: the batches to the inbox, the text stays theirs", () => {
    const delivery = sessionDelivery(row(`${batch(DM)}${batch(THREAD)}\ncan you look?`))!;
    expect(delivery.items).toHaveLength(2);
    expect(delivery.typed).toBe("can you look?");
    expect(sessionDelivery(row(`${batch(DM)}${batch(THREAD)} can you look?`))).toBeNull();
  });

  it("a batch with the person's own text after it on its own line: the batch to the inbox, the text stays theirs", () => {
    const delivery = sessionDelivery(row(PASTED_WITH_TRAILING_TEXT_TURN))!;
    expect(delivery.items).toHaveLength(1);
    expect(delivery.typed).toContain("can you run two subagents?");
  });
});

describe("failed deliveries", () => {
  it("reads a Nexus delivery report as a failed delivery", () => {
    const [item] = rowInboxItems(row(FAILED));
    expect(item!.delivery).toBe("failed");
    expect(item!.failure).toEqual({
      to: "neon",
      session: "s_6e6d256d53534e7c84828bb227833b22",
      error: "contract_error",
      reason: "headed raw PTY did not show the pasted turn in its composer within 5s; refusing to send Enter.",
    });
  });

  it("only Nexus reports deliveries: the same words from anyone else are an ordinary item", () => {
    expect(parseDeliveryFailure("neon", "agent", "Delivery to neon (s_1) failed (x): y")).toBeNull();
    expect(parseDeliveryFailure("nexus", "agent", "Delivery to neon (s_1) failed (x): y")).toBeNull();
    expect(parseDeliveryFailure("nexus", "notification", "Delivered to neon")).toBeNull();
  });

  it("needs the viewer until dismissed, read or not", () => {
    const [item] = rowInboxItems(row(FAILED));
    const read: InboxReads = { since: 0, read: new Set(["m_fail1"]), dismissed: new Set() };
    expect(needsYou(item!, read)).toBe(true);
    expect(needsYou(item!, { ...read, dismissed: new Set(["m_fail1"]) })).toBe(false);
  });
});

const READS = (read: string[] = [], since = 500, dismissed: string[] = []): InboxReads => ({
  since, read: new Set(read), dismissed: new Set(dismissed),
});

function items(): InboxItem[] {
  return inboxItemsFromRows([
    row(batch(DM, THREAD), { key: "a", when: 1_000 }),
    row(batch(REMINDER, PR, FAILED), { key: "b", when: 2_000 }),
  ]);
}

describe("counts and read state", () => {
  it("counts new DMs, channel posts and notifications apart; a failed delivery separately", () => {
    expect(inboxCounts(items(), READS())).toEqual({ dms: 1, channels: 1, notifications: 3, held: 0, failed: 1 });
  });

  it("an opened item is no longer new", () => {
    const counts = inboxCounts(items(), READS(["m_dm1", "m_pr1"]));
    expect(counts).toEqual({ dms: 0, channels: 1, notifications: 2, held: 0, failed: 1 });
  });

  it("what arrived before the viewer's first sight of this agent is not new", () => {
    expect(inboxCounts(items(), READS([], 1_500))).toEqual({ dms: 0, channels: 0, notifications: 3, held: 0, failed: 1 });
    expect(inboxCounts(items(), READS([], 5_000))).toEqual({ dms: 0, channels: 0, notifications: 0, held: 0, failed: 1 });
  });

  it("nothing is new before the read state is known", () => {
    const list = items();
    expect(freshIds(list, null).size).toBe(0);
    expect(inboxCounts(list, null).dms).toBe(0);
  });

  it("new is what arrived after the anchor, in order, whatever the arrival times (a restart replays a live lane)", () => {
    // A replayed lane: every row carries the same fresh arrival time.
    const list = inboxItemsFromRows([
      row(batch(DM, THREAD), { key: "a", when: 9_000 }),
      row(batch(REMINDER, PR, FAILED), { key: "b", when: 9_000 }),
    ]);
    const reads = (anchor: string | null, read: string[] = []): InboxReads => ({ since: 5_000, anchor, read: new Set(read), dismissed: new Set() });
    expect([...freshIds(list, reads("m_thread1"))]).toEqual(["m_rem1", "m_pr1", "m_fail1"]);
    expect([...freshIds(list, reads("m_thread1", ["m_pr1"]))]).toEqual(["m_rem1", "m_fail1"]);
    expect(inboxCounts(list, reads("m_fail1"))).toMatchObject({ dms: 0, channels: 0, notifications: 0 });
    // Not placed yet: nothing is new.
    expect(freshIds(list, reads(null)).size).toBe(0);
    // An anchor not (yet) among the loaded items: arrival times prove
    // nothing (all 9_000 here, a replay), so nothing undated is new.
    expect(freshIds(list, reads("m_gone")).size).toBe(0);
  });

  // Candidate a88b70c0 hand check: on every start the tab read "1363 new
  // messages, 77 notifications" for about ten seconds, while the lane's rows
  // were still arriving and the anchor was not among them yet.
  it("while the anchor is not among the loaded items, only an item the Gateway dated after the first sight is new", () => {
    const list = inboxItemsFromRows([
      row(batch(DM, THREAD), { key: "a", when: 9_000_000 }),
      row(batch(REMINDER), { key: "b", when: 9_000_000 }),
    ]).map((item) => ({ ...item, created: item.id === "m_rem1" ? 6_000 : item.id === "m_dm1" ? 4_000 : undefined }));
    const reads: InboxReads = { since: 5_000, anchor: "m_not_loaded_yet", read: new Set(), dismissed: new Set() };
    expect([...freshIds(list, reads)]).toEqual(["m_rem1"]);
    expect(inboxCounts(list, reads)).toMatchObject({ dms: 0, channels: 0, notifications: 1 });
  });

  it("the count is not known while the anchor is not among the items and some are not yet dated", () => {
    const list = inboxItemsFromRows([row(batch(DM, THREAD), { key: "a", when: 9_000_000 })]);
    const reads: InboxReads = { since: 5_000, anchor: "m_elsewhere", read: new Set(), dismissed: new Set() };
    expect(inboxCountsKnown(list, null)).toBe(false);
    expect(inboxCountsKnown(list, reads)).toBe(false);
    expect(inboxCountsKnown(list.map((item) => ({ ...item, created: null })), reads)).toBe(true);
    expect(inboxCountsKnown(list, { ...reads, anchor: "m_dm1" })).toBe(true);
    expect(inboxCountsKnown(list, { ...reads, anchor: null })).toBe(true);
    // The lane's rows not loaded yet: not "nothing new", not known.
    expect(inboxCountsKnown([], reads)).toBe(false);
    // Review of 3530d068: an item without a Gateway id (a key made from its
    // turn) can never be dated; it must not hold the count unknown forever.
    const synthetic = list.map((item, index) => ({ ...item, id: `r1#${index}`, created: undefined }));
    expect(inboxCountsKnown(synthetic, reads)).toBe(true);
  });

  it("the anchor placed at first sight is the newest delivered item", () => {
    const list = items();
    expect(anchorFor(list)).toBe("m_fail1");
    expect(anchorFor([])).toBeNull();
  });

  it("quiet means nothing new and nothing held; a failed delivery does not wake it", () => {
    const counts = inboxCounts(items(), READS([], 5_000));
    expect(inboxQuiet(counts)).toBe(true);
    expect(inboxTabLabel(counts)).toBe("Inbox, nothing new, 1 failed delivery");
    expect(inboxTabLabel(inboxCounts(items(), READS()))).toBe("Inbox, 1 new DM, 1 new channel post, 3 notifications, 1 failed delivery");
  });
});

describe("held messages", () => {
  const held: InboxItem = {
    id: "m_held1", rowKey: null, from: "Earl Tan", kind: "agent", scope: "thread", thread: "Nexus",
    category: "channel", body: "any way can I restart", when: 3_000, delivery: "held", heldSince: 3_000,
  };

  it("are counted as held, never as new", () => {
    const all = mergeHeld(items(), [held]);
    expect(inboxCounts(all, READS())).toEqual({ dms: 1, channels: 1, notifications: 3, held: 1, failed: 1 });
    expect(inboxQuiet({ dms: 0, channels: 0, notifications: 0, held: 1, failed: 0 })).toBe(false);
    expect(inboxTabLabel({ dms: 2, channels: 0, notifications: 3, held: 2, failed: 0 })).toBe("Inbox, 2 new DMs, 2 held, 3 notifications");
  });

  it("a held message that has since arrived is delivered, not both", () => {
    const all = mergeHeld(items(), [{ ...held, id: "m_dm1" }]);
    expect(all.filter((item) => item.id === "m_dm1").map((item) => item.delivery)).toEqual(["delivered"]);
  });

  it("sit in their own amber group at the top of their kind", () => {
    const groups = groupItems(mergeHeld(items(), [held]), "channel", READS(), "trisha");
    expect(groups.map((group) => [group.label, group.tone, group.items.map((item) => item.id)])).toEqual([
      ["Held, trisha is busy", "wait", ["m_held1"]],
      ["Delivered", "plain", ["m_thread1"]],
    ]);
  });

  it("an unknown time (a saved history row can carry none) is drawn as no time", () => {
    expect(inboxTime(0)).toBe("");
    expect(inboxTime(Date.UTC(2026, 10, 25, 6, 39))).not.toBe("");
  });

  it("say how long they have waited", () => {
    expect(heldFor(0, 40_000)).toBe("40s");
    expect(heldFor(0, 3 * 60_000 + 5_000)).toBe("3m");
    expect(heldFor(0, 2 * 3_600_000)).toBe("2h");
  });
});

describe("times", () => {
  const base = rowInboxItems(row(DM, { when: 9_999 }))[0]!;
  const note = rowInboxItems(row(REMINDER, { when: 9_999 }))[0]!;

  it("a message shows the Gateway's creation time, else nothing (never the time Lens received it)", () => {
    expect(itemTime({ ...base, created: 1_234 })).toBe(1_234);
    expect(itemTime({ ...base, created: null })).toBeNull();
    expect(itemTime(base)).toBeNull();
  });

  it("an item the Gateway could not date shows no time, a notification too (the turn's time is when Lens received it)", () => {
    expect(itemTime({ ...note, created: 5_555 })).toBe(5_555);
    expect(itemTime({ ...note, created: null })).toBeNull();
    expect(itemTime(note)).toBeNull();
  });

  it("reads as the design does: relative under an hour, the clock time today, date and time before", () => {
    const now = new Date(2026, 10, 25, 15, 0).getTime();
    expect(displayTime(now - 20_000, now)).toBe("now");
    expect(displayTime(now - 5 * 60_000, now)).toBe("5m");
    expect(displayTime(new Date(2026, 10, 25, 9, 4).getTime(), now)).toMatch(/^9:04\s?AM$/);
    expect(displayTime(new Date(2026, 10, 24, 22, 15).getTime(), now)).toMatch(/^Nov 24,? 10:15\s?PM$/);
  });
});

describe("groups, peek and trace", () => {
  it("pins failed deliveries under Needs you, above the other notifications", () => {
    const groups = groupItems(items(), "notification", READS(), "trisha");
    expect(groups.map((group) => [group.label, group.tone, group.items.map((item) => item.id)])).toEqual([
      ["Needs you", "danger", ["m_fail1"]],
      ["Earlier", "plain", ["m_pr1", "m_rem1"]],
    ]);
    const dismissed = groupItems(items(), "notification", READS([], 500, ["m_fail1"]), "trisha");
    expect(dismissed.map((group) => group.label)).toEqual([null]);
  });

  it("puts items opened from a trace first, in their own outlined group", () => {
    const more = [...items(), ...inboxItemsFromRows([row(bus({ from: "neon", kind: "agent", scope: "thread", id: "m_thread2", thread: "Nexus" }, "x"), { key: "c", when: 500 })])];
    const groups = groupItems(more, "channel", READS(), "trisha", { ids: new Set(["m_thread1"]), when: Date.UTC(2026, 10, 25, 6, 39) });
    expect(groups[0]).toMatchObject({ key: "trace", tone: "highlight" });
    expect(groups[0]!.label).toMatch(/^trisha received these at /);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["m_thread1"]);
    expect(groups[1]!.items.map((item) => item.id)).toEqual(["m_thread2"]);
  });

  it("the peek shows the newest three across the kinds", () => {
    const many = inboxItemsFromRows([1, 2, 3, 4].map((n) =>
      row(bus({ from: `a${n}`, kind: "agent", scope: "dm", id: `m_${n}` }, `hi ${n}`), { key: `k${n}`, when: n * 1_000 })));
    expect(peekItems([...many, ...items()]).map((item) => item.id)).toEqual(["m_4", "m_3", "m_fail1"]);
  });

  it("newest first even when times are equal or unknown: the later arrival first", () => {
    const same = inboxItemsFromRows([1, 2, 3].map((n) =>
      row(bus({ from: `a${n}`, kind: "agent", scope: "dm", id: `m_${n}` }, `hi ${n}`), { key: `k${n}`, when: 0 })));
    expect(peekItems(same).map((item) => item.id)).toEqual(["m_3", "m_2", "m_1"]);
  });

  it("the trace says who and how many", () => {
    const list = items();
    expect(traceLabel("trisha", list.slice(0, 2))).toBe("trisha received 1 DM and 1 channel post here");
    expect(traceLabel("trisha", list)).toBe("trisha received 1 DM, 1 channel post and 3 notifications here");
    expect(traceSenders([{ from: "neon" }, { from: "quill" }, { from: "neon" }])).toEqual([
      { from: "neon", count: 2 }, { from: "quill", count: 1 },
    ]);
  });
});
