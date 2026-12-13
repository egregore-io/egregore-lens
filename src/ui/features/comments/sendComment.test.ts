// Unit tests of the one send path (T-981, Owner 2026-12-10: "check how many are mentioned,
// send them all in nexus"): who a comment goes to is resolved from live data at Send (owner
// by exact id, then each @mention), and each recipient gets one ordinary Nexus send.
import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient, type CommentsPort } from "@/ports/comments/CommentsPort";
import {
  canSend,
  documentMentionDispatch,
  mentionedNames,
  notLiveAgent,
  notOneLiveAgent,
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
  const worker = linked("bravo");
  const host = delivery({ targets: [worker, linked("owner")], ownerLinkId: "l-owner" });
  const afterSave = documentMentionDispatch(host, "Ask @bravo and @Bravo, also @absent");
  expect(host.send).not.toHaveBeenCalled();
  expect(await afterSave()).toContain("@absent");
  expect(host.send).toHaveBeenCalledExactlyOnceWith(worker, {
    text: "Ask @bravo and @Bravo, also @absent", key: expect.any(String),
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
    expect(mentionedNames("@bravo and @Atlas, then @bravo again and @ghost.", ["bravo", "atlas"])).toEqual(["bravo", "atlas", "ghost"]);
    expect(mentionedNames("ask @Prism Smith please", ["Prism Smith"])).toEqual(["Prism Smith"]);
    expect(mentionedNames("mail me@example.com")).toEqual([]);
    expect(mentionedNames("no mentions")).toEqual([]);
  });
});

describe("resolveCommentRecipients", () => {
  it("is the owner (by exact link) then each mentioned live agent, de-duplicated, owner first", () => {
    const d = delivery({ targets: [linked("triage"), linked("bravo"), linked("atlas")], ownerLinkId: "l-triage", ownerId: "a_triage" });
    const out = resolveCommentRecipients(d, "@atlas @triage @bravo @atlas look");
    expect(out.recipients.map(({ target, role }) => [target.label, role])).toEqual([
      ["triage", "owner"], ["atlas", "mention"], ["bravo", "mention"],
    ]);
    expect(out.unreachable).toEqual([]);
  });

  it("reaches a mentioned live roster agent when there is no project (projectless subject)", () => {
    const d = delivery({ rosterTargets: [roster("nimbus"), roster("bravo")], ownerLinkId: "direct:a_nimbus", ownerId: "a_nimbus" });
    const out = resolveCommentRecipients(d, "@bravo @nimbus hi");
    expect(out.recipients.map(({ target, role }) => [target.direct?.agentId, role])).toEqual([
      ["a_nimbus", "owner"], ["a_bravo", "mention"],
    ]);
  });

  it("never falls back to a name: an owner id that is not live gets nothing, even when a live agent has its old name", () => {
    // The owner's stored id is a_old; the only live "triage" is a different agent.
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
    // The owner's link (a_triage) is not live; a different live agent is named triage now.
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
      targets: [linked("bravo", "unavailable")],
      rosterTargets: [roster("atlas"), roster("twin", "a_twin_1"), roster("twin", "a_twin_2")],
    });
    const out = resolveCommentRecipients(d, "@bravo @ghost @twin @atlas");
    expect(out.recipients.map(({ target }) => target.label)).toEqual(["atlas"]);
    expect(out.unreachable).toEqual([
      { role: "mention", name: "bravo", reason: notLiveAgent("bravo") },
      { role: "mention", name: "ghost", reason: "@ghost isn't a live agent." },
      { role: "mention", name: "twin", reason: notOneLiveAgent("twin") },
    ]);
  });

  it("one agent reached by a link and the roster is one recipient", () => {
    const d = delivery({ targets: [linked("bravo")], rosterTargets: [roster("bravo")], ownerLinkId: "l-bravo", ownerId: "a_bravo" });
    const out = resolveCommentRecipients(d, "@bravo hi");
    expect(out.recipients).toHaveLength(1);
    expect(out.recipients[0]!.role).toBe("owner");
  });

  it("no delivery: nobody", () => {
    expect(resolveCommentRecipients(null, "@bravo")).toEqual({ recipients: [], unreachable: [] });
  });
});

describe("sendComment", () => {
  it("addresses once, then sends each recipient exactly one Nexus send of its envelope, owner first", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("triage"), linked("bravo")], ownerLinkId: "l-triage", ownerId: "a_triage" });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo hi") });

    expect(port.addressEntry).toHaveBeenCalledTimes(1);
    expect(port.addressEntry.mock.calls[0]![1].map((item: { label: string }) => item.label)).toEqual(["triage", "bravo"]);
    expect(d.send).toHaveBeenCalledTimes(2);
    expect(d.send.mock.calls.map(([target, message]) => [target.label, message.text])).toEqual([
      ["triage", "envelope for triage"],
      ["bravo", "envelope for bravo"],
    ]);
    // Only the text and the send's own key; nothing attached.
    for (const [, message] of d.send.mock.calls) expect(Object.keys(message).sort()).toEqual(["key", "text"]);
    expect(port.recordReceipt.mock.calls).toEqual([
      ["snap-1", { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" }],
      ["snap-2", { state: "accepted_by_bus", providerId: "lens.nexus", messageId: "m_1" }],
    ]);
    expect(outcomes).toEqual([
      { label: "triage", role: "owner", ok: true, error: null },
      { label: "bravo", role: "mention", ok: true, error: null },
    ]);
  });

  it("a Nexus error is that recipient's outcome with Nexus's words; the others are still sent; nothing retries", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("triage"), linked("bravo"), linked("atlas")], ownerLinkId: "l-triage" });
    d.send.mockImplementation(async (target: CommentDeliveryTarget) =>
      target.label === "bravo"
        ? { status: "refused", reason: "agent not found" }
        : { status: "accepted", providerId: "lens.nexus", messageId: `m_${target.label}` });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo @atlas") });

    expect(d.send).toHaveBeenCalledTimes(3);
    expect(outcomes).toEqual([
      { label: "triage", role: "owner", ok: true, error: null },
      { label: "bravo", role: "mention", ok: false, error: "agent not found" },
      { label: "atlas", role: "mention", ok: true, error: null },
    ]);
    expect(port.recordReceipt).toHaveBeenCalledWith("snap-2", { state: "failed", detail: "agent not found" });
    expect(sendOutcomeSummary(outcomes)).toEqual({ sent: ["triage", "atlas"], failed: [{ label: "bravo", error: "agent not found" }] });
  });

  it("unreachable names follow the outcomes and nothing is sent to them", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("bravo")], ownerId: "a_gone" });
    const outcomes = await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo @ghost") });
    expect(d.send).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      { label: "bravo", role: "mention", ok: true, error: null },
      // Never the raw id inline: "Unknown agent", the id only on hover.
      { label: "Unknown agent", role: "owner", ok: false, error: ownerUnreachable("Unknown agent"), title: "a_gone" },
      { label: "ghost", role: "mention", ok: false, error: "@ghost isn't a live agent." },
    ]);
  });

  it("with nobody to send to, nothing is addressed or sent", async () => {
    const port = fakePort();
    const d = delivery({ targets: [linked("bravo")] });
    expect(await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "no one") })).toEqual([]);
    expect(port.addressEntry).not.toHaveBeenCalled();
    expect(d.send).not.toHaveBeenCalled();
  });

  it("a store that cannot address says so per recipient and sends nothing", async () => {
    const d = delivery({ targets: [linked("bravo")] });
    const readOnly = {} as CommentsPort;
    expect(canSend(readOnly)).toBe(false);
    expect(await sendComment({ port: readOnly, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo") }))
      .toEqual([{ label: "bravo", role: "mention", ok: false, error: "This comment store cannot send to agents." }]);
    const failing = fakePort();
    failing.addressEntry.mockRejectedValueOnce(new Error("store is busy"));
    expect(await sendComment({ port: failing, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo") }))
      .toEqual([{ label: "bravo", role: "mention", ok: false, error: "Not sent: store is busy" }]);
    expect(d.send).not.toHaveBeenCalled();
  });

  it("a receipt that cannot be recorded does not change Nexus's answer", async () => {
    const port = fakePort();
    port.recordReceipt.mockRejectedValue(new Error("disk full"));
    const d = delivery({ targets: [linked("bravo")] });
    expect(await sendComment({ port, delivery: d, entryId: "e1", addressing: resolveCommentRecipients(d, "@bravo") }))
      .toEqual([{ label: "bravo", role: "mention", ok: true, error: null }]);
  });
});

describe("sendThrough and receiptFor", () => {
  it("contains a throw and a malformed answer as Nexus's (or a plain) error", async () => {
    const d = delivery();
    const target = linked("bravo");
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
