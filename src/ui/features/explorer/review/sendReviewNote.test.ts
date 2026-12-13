import { expect, it, vi } from "vitest";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import { reviewSendReportLines, sendWaitingReviewNotes, type WaitingReviewNote } from "./sendReviewNote";
import { addressingPort, kitDelivery, nexusSend, rosterAgent } from "./reviewSendTestKit";

// T-981 (Owner 12-10): the review Send is a parser. Each waiting note goes to its owner plus the
// agents its own text mentions, resolved at Send, one ordinary Nexus send each; no Retry.

const owner = rosterAgent("triage-id", "triage");
const worker = rosterAgent("bravo-id", "bravo");

function run({
  bodies,
  delivery,
  deliveryNow,
}: {
  bodies: Record<string, string>;
  delivery?: CommentDelivery;
  deliveryNow?: (note: WaitingReviewNote) => CommentDelivery | null;
}) {
  const port = addressingPort((entryId) => bodies[entryId.replace("entry-", "")] ?? "");
  const entryFor = vi.fn(async ({ threadId }: WaitingReviewNote) =>
    ({ id: `entry-${threadId}`, body: bodies[threadId] ?? "" }) as CommentEntry);
  const notes = Object.keys(bodies).map((threadId, i) => ({ threadId, number: i + 1 }));
  return {
    port,
    entryFor,
    result: sendWaitingReviewNotes({
      port: port as unknown as CommentsPort,
      notes,
      deliveryNow: deliveryNow ?? (() => delivery ?? null),
      entryFor,
    }),
  };
}

it("sends a note to its owner then to the agent it mentions, one Nexus send each with the note's text", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const { result, port } = run({ bodies: { t1: "@triage ask @bravo to tighten this" }, delivery });
  const report = await result;
  expect(nexus.calls).toEqual([
    ["triage", "@triage ask @bravo to tighten this"],
    ["bravo", "@triage ask @bravo to tighten this"],
  ]);
  expect(port.addressEntry).toHaveBeenCalledExactlyOnceWith("entry-t1", [
    expect.objectContaining({ label: "triage" }),
    expect.objectContaining({ label: "bravo" }),
  ]);
  expect(reviewSendReportLines(report)).toEqual({ sent: "Sent to @triage @bravo", problems: [] });
});

it("sends to the owner once when the note mentions the owner, and to nobody else", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  await run({ bodies: { t1: "@triage shorter, thanks @triage" }, delivery }).result;
  expect(nexus.calls.map(([label]) => label)).toEqual(["triage"]);
});

it("shows Nexus's error for one recipient, still sends the other, and never sends again", async () => {
  const nexus = nexusSend({ trisha: "Gateway refused: session closed" });
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const report = await run({ bodies: { t1: "@triage and @bravo" }, delivery }).result;
  expect(nexus.send).toHaveBeenCalledTimes(2);
  expect(reviewSendReportLines(report)).toEqual({
    sent: "Sent to @bravo",
    problems: ["Not sent to @triage: Gateway refused: session closed"],
  });
});

it("sends nothing to an owner id that is not a live agent, says so, and still reaches the mentioned agent", async () => {
  const nexus = nexusSend();
  const gone = rosterAgent("triage-id", "triage", "unavailable");
  const delivery = kitDelivery([], { rosterTargets: [gone, worker], owner: gone, send: nexus.send });
  const report = await run({ bodies: { t1: "@triage @bravo fix the label, cc @zed" }, delivery }).result;
  expect(nexus.calls.map(([label]) => label)).toEqual(["bravo"]);
  const lines = reviewSendReportLines(report);
  expect(lines.sent).toBe("Sent to @bravo");
  expect(lines.problems).toEqual([
    "The owner triage isn't a live agent, so it was not sent to them.",
    "@zed isn't a live agent.",
  ]);
});

it("an owner stored by id with no target at all is unreachable; it is never found by name", async () => {
  const nexus = nexusSend();
  const namesake = rosterAgent("other-triage", "triage");
  const delivery = { ...kitDelivery([], { rosterTargets: [worker, namesake], send: nexus.send }), ownerId: "triage-id" };
  const report = await run({ bodies: { t1: "tighten this" }, delivery }).result;
  expect(nexus.send).not.toHaveBeenCalled();
  expect(reviewSendReportLines(report).problems).toEqual([
    "The owner triage-id isn't a live agent, so it was not sent to them.",
  ]);
});

it("resolves each note at Send from the delivery current then, not one captured earlier", async () => {
  const nexus = nexusSend();
  const before = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const newWorker = rosterAgent("bravo-2", "bravo");
  const after = kitDelivery([], { rosterTargets: [owner, newWorker], owner, send: nexus.send });
  let current = before;
  const port = addressingPort();
  // The roster changes while the first note's entry is being picked: both notes go to the live bravo.
  const entryFor = vi.fn(async ({ threadId }: WaitingReviewNote) => {
    current = after;
    return { id: `entry-${threadId}`, body: "@bravo note" } as CommentEntry;
  });
  await sendWaitingReviewNotes({
    port: port as unknown as CommentsPort,
    notes: [{ threadId: "t1", number: 1 }, { threadId: "t2", number: 2 }],
    deliveryNow: () => current,
    entryFor,
  });
  const sentTo = nexus.send.mock.calls.map(([target]) => target.direct?.agentId);
  expect(sentTo).toEqual(["triage-id", "bravo-2", "triage-id", "bravo-2"]);
});

it("a note with no owner and no mention is not sent and says why", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [worker], send: nexus.send });
  const report = await run({ bodies: { t1: "tighten this" }, delivery }).result;
  expect(nexus.send).not.toHaveBeenCalled();
  expect(report.notices).toEqual(["Note 1 has no owner and mentions no agent, so it was not sent."]);
});
