// Unit tests of the one send path ("check how many are mentioned,
// send them all in nexus"): who a comment goes to is resolved from live data at Send (owner
// by exact id, then each @mention), and each recipient gets one ordinary Nexus send.
import { describe, expect, it, vi } from "vitest";
import { mentionedNames, notLiveAgent, notOneLiveAgent } from "@/threads/recipients";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, type CommentsPort } from "@/ports/comments/CommentsPort";
import {
  canSend,
  documentMentionDispatch,
  ownerUnreachable,
  receiptFor,
  resolveCommentRecipients,
  sendComment,
  sendOutcomeSummary,
  sendThrough,
} from "./sendComment";

const GATEWAY = "http://127.0.0.1:4100";

function linked(name: string, state: CommentDeliveryTarget["state"] = "online", agent = `a_${name}`): CommentDeliveryTarget {
  return {
    linkId: `l-${name}`,
    label: name,
    recipient: { projectId: "p1", kind: "nexus-agent", source: GATEWAY, targetId: agent },
    state,
  };
}

function roster(name: string, agent = `a_${name}`, state: CommentDeliveryTarget["state"] = "online"): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: GATEWAY, agentId: agent, node: null };
  return { linkId: `direct:${agent}`, label: name, recipient: directAgentRecipient(direct), direct, unlinked: true, state };
}

function delivery(overrides: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_1" }));
  return {
    targets: [],
    ownerLinkId: null,
    unavailableReason: null,
    send,
    ...overrides,
  } as CommentDelivery & { send: ReturnType<typeof vi.fn> };
}

it("plan and diff notes notify explicit mentions once after save, not the runtime owner again", async () => {
  const worker = linked("bot");
  const host = delivery({ targets: [worker, linked("owner")], ownerLinkId: "l-owner" });
  const afterSave = documentMentionDispatch(host, "Ask @bot and @Bot, also @absent");
  expect(host.send).not.toHaveBeenCalled();
  expect(await afterSave()).toContain("@absent");
  expect(host.send).toHaveBeenCalledExactlyOnceWith(worker, {
    text: "Ask @bot and @Bot, also @absent", key: expect.any(String),
  });
});

function fakePort() {
  let snapshots = 0;
  const addressEntry = vi.fn(async (entryId: string, recipients: readonly { recipient: unknown; label: string }[]) => ({
    entryId,
    entryAlias: "TH-1#1",
    recipients: recipients.map((item) => ({
      snapshotId: `snap-${(snapshots += 1)}`,
      recipient: item.recipient,
      label: item.label,
      deliveryState: null,
      message: `envelope for ${item.label}`,
    })),
  }));
  const recordReceipt = vi.fn(async () => undefined);
  return { addressEntry, recordReceipt } as unknown as CommentsPort & {
    addressEntry: typeof addressEntry;
    recordReceipt: typeof recordReceipt;
  };
}

describe("mentionedNames", () => {
  it("reads each @name once, in text order, known names with spaces as the chip shows them", () => {
    expect(mentionedNames("@bot and @Analyst, then @bot again and @ghost.", ["bot", "analyst"])).toEqual(["bot", "analyst", "ghost"]);
    expect(mentionedNames("ask @Peer Smith please", ["Peer Smith"])).toEqual(["Peer Smith"]);
    expect(mentionedNames("mail me@example.com")).toEqual([]);
    expect(mentionedNames("no mentions")).toEqual([]);
  });
});

describe("resolveCommentRecipients", () => {
  it("is the owner (by exact link) then each mentioned live agent, de-duplicated, owner first", () => {
    const d = delivery({ targets: [linked("triage"), linked("bot"), linked("analyst")], ownerLinkId: "l-triage", ownerId: "a_triage" });
    const out = resolveCommentRecipients(d, "@analyst @triage @bot @analyst look");
    expect(out.recipients.map(({ target, role }) => [target.label, role])).toEqual([
      ["triage", "owner"], ["analyst", "mention"], ["bot", "mention"],
    ]);
    expect(out.unreachable).toEqual([]);
  });

  it("reaches a mentioned live roster agent when there is no project (projectless subject)", () => {
    const d = delivery({ rosterTargets: [roster("navigator"), roster("bot")], ownerLinkId: "direct:a_navigator", ownerId: "a_navigator" });
    const out = resolveCommentRecipients(d, "@bot @navigator hi");
    expect(out.recipients.map(({ target, role }) => [target.direct?.agentId, role])).toEqual([
      ["a_navigator", "owner"], ["a_bot", "mention"],
    ]);
  });

  it("never falls back to a name: an owner id that is not live gets nothing, even when a live agent has its old name", () => {
    // The owner's stored id is a_old; the only live "manager" is a different agent.
    const d = delivery({ rosterTargets: [roster("triage", "a_new")], ownerLinkId: null, ownerId: "a_old" });
    const out = resolveCommentRecipients(d, "please look");
    expect(out.recipients).toEqual([]);
    // Never a raw id inline (coordinator 12-10): "Unknown agent", the id only on hover.
    expect(out.unreachable).toEqual([
      { role: "owner", name: "Unknown agent", reason: ownerUnreachable("Unknown agent"), title: "a_old" },
    ]);
    expect(JSON.stringify(out.unreachable.map(({ name, reason }) => [name, reason]))).not.toContain("a_old");
  });

  it("the saved owner lead (@<owner's name>) never routes to a live namesake when the owner id is gone", () => {
    // The owner's link (a_manager) is not live; a different live agent is named manager now.
    const d = delivery({
      targets: [linked("triage", "unresolved")],
      rosterTargets: [roster("triage", "a_new")],
      ownerLinkId: "l-triage",
      ownerId: "a_triage",
    });
    const out = resolveCommentRecipients(d, "@triage please look");
    expect(out.recipients).toEqual([]);
    expect(out.unreachable).toEqual([{ role: "owner", name: "triage", reason: ownerUnreachable("triage") }]);
  });

  it("an owner link that is not live is unreachable, named by its label", () => {
    const d = delivery({ targets: [linked("triage", "unresolved")], ownerLinkId: "l-triage", ownerId: "a_triage" });
    expect(resolveCommentRecipients(d, "hi").unreachable).toEqual([
      { role: "owner", name: "triage", reason: ownerUnreachable("triage") },
    ]);
  });

  it("a name with no live agent, or with several, is not sent and says why", () => {
    const d = delivery({
      targets: [linked("bot", "unavailable")],
      rosterTargets: [roster("analyst"), roster("twin", "a_twin_1"), roster("twin", "a_twin_2")],
    });
    const out = resolveCommentRecipients(d, "@bot @ghost @twin @analyst");
    expect(out.recipients.map(({ target }) => target.label)).toEqual(["analyst"]);
    expect(out.unreachable).toEqual([
      { role: "mention", name: "bot", reason: notLiveAgent("bot") },
      { role: "mention", name: "ghost", reason: "@ghost isn't a live agent." },
      { role: "mention", name: "twin", reason: notOneLiveAgent("twin") },
    ]);
  });

  it("one agent reached by a link and the roster is one recipient", () => {
    const d = delivery({ targets: [linked("bot")], rosterTargets: [roster("bot")], ownerLinkId: "l-bot", ownerId: "a_bot" });
    const out = resolveCommentRecipients(d, "@bot hi");
    expect(out.recipients).toHaveLength(1);
    expect(out.recipients[0]!.role).toBe("owner");
  });

  it("no delivery: nobody", () => {
    expect(resolveCommentRecipients(null, "@bot")).toEqual({ recipients: [], unreachable: [] });
  });

  it("starts with a name: only to the names in it, and the owner is not missed", () => {
    const d = delivery({ targets: [linked("bot"), linked("analyst")], ownerId: "a_gone", ownerLabel: "triage" });
    const out = resolveCommentRecipients(d, "@bot hi, and @analyst too");
    expect(out.recipients.map(({ target, role }) => [target.label, role])).toEqual([["bot", "mention"], ["analyst", "mention"]]);
    expect(out.unreachable).toEqual([]);
  });
});

describe("sendComment", () => {
  it("addresses once, then sends each recipient exactly one Nexus send of its envelope, owner first", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("triage"), linked("bot")], ownerLinkId: "l-triage", ownerId: "a_triage" });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "hi @bot") });

    expect(port.addressEntry).toHaveBeenCalledTimes(1);
    expect(port.addressEntry.mock.calls[0]![1].map((item: { label: string }) => item.label)).toEqual(["triage", "bot"]);
    expect(d.send).toHaveBeenCalledTimes(2);
    expect(d.send.mock.calls.map(([target, message]) => [target.label, message.text])).toEqual([
      ["triage", "envelope for triage"],
      ["bot", "envelope for bot"],
    ]);
    // Only the text and the send's own key; nothing attached.
    for (const [, message] of d.send.mock.calls) expect(Object.keys(message).sort()).toEqual(["key", "text"]);
    expect(port.recordReceipt.mock.calls).toEqual([
      ["snap-1", { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" }],
      ["snap-2", { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" }],
    ]);
    expect(outcomes).toEqual([
      { label: "triage", role: "owner", ok: true, error: null },
      { label: "bot", role: "mention", ok: true, error: null },
    ]);
  });

  it("a Nexus error is that recipient's outcome with Nexus's words; the others are still sent; nothing retries", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("triage"), linked("bot"), linked("analyst")], ownerLinkId: "l-triage" });
    d.send.mockImplementation(async (target: CommentDeliveryTarget) =>
      target.label === "bot"
        ? { status: "refused", reason: "agent not found" }
        : { status: "accepted", providerId: "lens.nexus", messageId: `m_${target.label}` });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "see @bot @analyst") });

    expect(d.send).toHaveBeenCalledTimes(3);
    expect(outcomes).toEqual([
      { label: "triage", role: "owner", ok: true, error: null },
      { label: "bot", role: "mention", ok: false, error: "agent not found" },
      { label: "analyst", role: "mention", ok: true, error: null },
    ]);
    expect(port.recordReceipt).toHaveBeenCalledWith("snap-2", { state: "failed", detail: "agent not found" });
    expect(sendOutcomeSummary(outcomes)).toEqual({ sent: ["triage", "analyst"], failed: [{ label: "bot", error: "agent not found" }] });
  });

  it("unreachable names follow the outcomes and nothing is sent to them", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("bot")], ownerId: "a_gone" });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "see @bot @ghost") });
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      { label: "bot", role: "mention", ok: true, error: null },
      // Never the raw id inline: "Unknown agent", the id only on hover.
      { label: "Unknown agent", role: "owner", ok: false, error: ownerUnreachable("Unknown agent"), title: "a_gone" },
      { label: "ghost", role: "mention", ok: false, error: "@ghost isn't a live agent." },
    ]);
  });

  it("with nobody to send to, nothing is addressed or sent", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("bot")] });
    expect(await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "no one") })).toEqual([]);
    expect(port.addressEntry).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  it("a store that cannot address says so per recipient and sends nothing", async () => {
    const d = delivery({ targets: [linked("bot")] });
    const readOnly = {} as CommentsPort;
    expect(canSend(readOnly)).toBe(false);
    expect(await sendComment({ port: readOnly, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bot") }))
      .toEqual([{ label: "bot", role: "mention", ok: false, error: "This comment store cannot send to agents." }]);
    const failing = fakePort();
    failing.addressEntry.mockRejectedValueOnce(new Error("store is busy"));
    expect(await sendComment({ port: failing, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bot") }))
      .toEqual([{ label: "bot", role: "mention", ok: false, error: "Not sent: store is busy" }]);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("a receipt that cannot be recorded does not change Nexus's answer, is said and tried again until it is stored", async () => {
    vi.useFakeTimers();
    try {
      const port = fakePort();
      for (let n = 0; n < 3; n++) port.recordReceipt.mockRejectedValueOnce(new Error("disk full"));
      const d = delivery({ targets: [linked("bot")] });
      expect(await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bot") }))
        .toEqual([{ label: "bot", role: "mention", ok: true, error: null, unnoted: true }]);
      expect(port.recordReceipt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(port.recordReceipt).toHaveBeenCalledTimes(4);
      expect(new Set(port.recordReceipt.mock.calls.map((call) => JSON.stringify(call))).size).toBe(1);
      // Only the receipt is repeated, never the message.
      expect(d.send).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sendThrough and receiptFor", () => {
  it("contains a throw and a malformed answer as Nexus's (or a plain) error", async () => {
    const d = delivery();
    const target = linked("bot");
    d.send.mockRejectedValueOnce(new Error("socket closed"));
    expect(await sendThrough(d, target, { text: "t", key: "k" })).toEqual({ status: "unknown", reason: "socket closed" });
    d.send.mockResolvedValueOnce({ status: "accepted" });
    expect(await sendThrough(d, target, { text: "t", key: "k" })).toEqual({ status: "unknown", reason: "Nexus did not answer the send." });
    d.send.mockResolvedValueOnce({ status: "refused", reason: " " });
    expect(await sendThrough(d, target, { text: "t", key: "k" })).toEqual({ status: "refused", reason: "Nexus did not send it." });
    expect(receiptFor({ status: "unknown", reason: "x" })).toEqual({ state: "unknown", detail: "x" });
    expect(receiptFor({ status: "refused", reason: "y" })).toEqual({ state: "failed", detail: "y" });
  });
});

it("waits for the committed address, then reuses its exact message and dispatch key on recovery", async () => {
  const port = fakePort();
  const bot = linked("bot");
  const host = delivery({ targets: [bot] });
  const dispatchKey = "lens-comment:0ffaf567-6232-42ec-86c4-cc87dc9faaa5";
  const addressed = { entryId: "e1", entryAlias: "TH-1#1", recipients: [
    { snapshotId: "s1", recipient: bot.recipient, label: "bot", deliveryState: null, dispatchKey, message: "stored envelope" },
  ] };
  let acknowledge!: () => void;
  port.addressEntry.mockImplementationOnce(() => new Promise(resolve => { acknowledge = () => resolve(addressed); }))
    .mockResolvedValueOnce(addressed);
  host.send.mockRejectedValueOnce(new Error("lost response"));
  const args = { port, delivery: host, entryId: "e1", addressing: resolveCommentRecipients(host, "@bot hi") };
  const first = sendComment(args);
  await Promise.resolve();
  expect(host.send).not.toHaveBeenCalled();
  expect(port.recordReceipt).not.toHaveBeenCalled();
  acknowledge();
  expect(await first).toMatchObject([{ ok: false, pending: true }]);
  expect(await sendComment(args)).toMatchObject([{ ok: true }]);
  expect(host.send.mock.calls).toEqual([
    [bot, { text: "stored envelope", key: dispatchKey }],
    [bot, { text: "stored envelope", key: dispatchKey }],
  ]);
  expect(port.recordReceipt.mock.calls).toEqual([
    ["s1", { state: "unknown", detail: "lost response", dispatchKey }],
    ["s1", { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1", dispatchKey }],
  ]);
});

it("never substitutes a fresh provider key for an invalid stored key", async () => {
  const port = fakePort();
  const bot = linked("bot");
  const host = delivery({ targets: [bot] });
  for (const dispatchKey of ["", null, "bad\nkey"]) {
    const saved = { snapshotId: "s1", recipient: bot.recipient, label: "bot", deliveryState: null, dispatchKey, message: "stored" };
    port.addressEntry.mockResolvedValueOnce({ entryId: "e1", entryAlias: "TH-1#1", recipients: [saved] });
    const result = await sendComment({ port, delivery: host, entryId: "e1", addressing: resolveCommentRecipients(host, "@bot") });
    expect(result).toMatchObject([{ ok: false }]);
  }
  expect(host.send).not.toHaveBeenCalled();
  expect(port.recordReceipt).not.toHaveBeenCalled();
});

it("warns before Send on Windows and addresses only the other recipients", async () => {
  const { recipientsDecision } = await import("./recipientDecision");
  const peer = roster("bot@desk");
  peer.direct = { ...peer.direct!, node: "desk" };
  const d = delivery({ targets: [linked("triage"), linked("local")], ownerLinkId: "l-triage", rosterTargets: [peer] });
  const text = "see @bot@desk @local";
  expect(recipientsDecision(d, text).targets).toContain(peer);
  vi.stubGlobal("window", { lensElectron: { discussions: { localAgentRepliesOnly: true } } });
  try {
    const preview = recipientsDecision(d, text);
    expect(preview.note).toContain("@bot@desk can’t reply");
    expect(preview.targets?.map(t => t.label)).toEqual(["triage", "local"]);
    const port = fakePort();
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, text) });
    expect(port.addressEntry.mock.calls[0]![1].map((item: { label: string }) => item.label)).toEqual(["triage", "local"]);
    expect(d.send).toHaveBeenCalledTimes(2);
    expect(outcomes.at(-1)).toMatchObject({ label: "bot@desk", ok: false, error: preview.note });
    expect(recipientsDecision(delivery({ rosterTargets: [peer] }), "@bot@desk").targets).toEqual([]);
    expect(recipientsDecision(delivery({ rosterTargets: [{ ...peer, memberKind: "human" }] }), "@bot@desk").note).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("TH-693 · answering one entry", () => {
  const reviewer = linked("reviewer");
  const designer = linked("Designer");
  const host = delivery({ targets: [linked("owner"), reviewer, designer], ownerLinkId: "l-owner" });
  const answered = {
    author: { kind: "agent", id: "a_reviewer", label: "reviewer" }, delivery: [],
  } as const;
  it("replaces the author when a reply starts with a mention, without the owner", () => {
    expect(resolveCommentRecipients(host, "@Designer please", answered).recipients.map(r => r.target)).toEqual([designer]);
    expect(resolveCommentRecipients(host, "please @Designer", answered).recipients.map(r => r.target)).toEqual([reviewer, designer]);
  });
  it("reaches the original author by stable ID after a rename", () => {
    const renamed = { ...reviewer, label: "New" };
    expect(resolveCommentRecipients({ ...host, targets: [renamed, linked("reviewer", "online", "other")] }, "ok", answered)
      .recipients.map(r => r.target)).toEqual([renamed]);
  });
  it("does not redirect a missing author to a namesake or owner", () => {
    const result = resolveCommentRecipients(host, "ok", { ...answered, author: { ...answered.author, id: "gone" } });
    expect(result.recipients).toEqual([]);
    expect(result.unreachable[0]?.name).toBe("reviewer");
  });
  it("answers a local entry using its stored recipient identities unless overridden by a leading mention", () => {
    expect(resolveCommentRecipients(host, "please @Designer", {
      author: { kind: "user", label: "You" },
      delivery: [{ recipient: reviewer.recipient, recipientLabel: "Old", targetId: "a_reviewer" }],
    }).recipients.map(r => r.target)).toEqual([reviewer, designer]);
    expect(resolveCommentRecipients(host, "@Designer", {
      author: { kind: "user", label: "You" },
      delivery: [{ recipient: reviewer.recipient, recipientLabel: "Old", targetId: "a_reviewer" }],
    }).recipients.map(r => r.target)).toEqual([designer]);
  });
});
