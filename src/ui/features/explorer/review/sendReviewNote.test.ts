import { expect, it, vi } from "vitest";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentsPort } from "@/ports/comments/CommentsPort";
import type { CommentEntry } from "@/runtime/types/comments";
import { reviewSendReportLines, sendWaitingReviewNotes, type WaitingReviewNote } from "./sendReviewNote";
import { addressingPort, kitDelivery, nexusSend, rosterAgent } from "./reviewSendTestKit";

// the review Send is a parser. Each waiting note goes to its owner plus the
// agents its own text mentions, resolved at Send, one ordinary Nexus send each; no Retry.

const owner = rosterAgent("triage-id", "triage");
const worker = rosterAgent("bot-id", "bot");

function run({
  bodies,
  delivery,
}: {
  bodies: Record<string, string>;
  delivery?: CommentDelivery;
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
      delivery,
      entryFor,
    }),
  };
}

it("sends a note to its owner then to the agent it mentions, one Nexus send each with the note's text", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const { result, port } = run({ bodies: { t1: "@triage ask @bot to tighten this" }, delivery });
  const report = await result;
  expect(nexus.calls).toEqual([
    ["triage", "@triage ask @bot to tighten this"],
    ["bot", "@triage ask @bot to tighten this"],
  ]);
  expect(port.addressEntry).toHaveBeenCalledExactlyOnceWith("entry-t1", [
    expect.objectContaining({ label: "triage" }),
    expect.objectContaining({ label: "bot" }),
  ]);
  expect(reviewSendReportLines(report)).toEqual({ sent: "Sent to @triage @bot", problems: [] });
});

it("sends to the owner once when the note mentions the owner, and to nobody else", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  await run({ bodies: { t1: "@triage shorter, thanks @triage" }, delivery }).result;
  expect(nexus.calls.map(([label]) => label)).toEqual(["triage"]);
});

it("shows Nexus's error for one recipient, still sends the other, and never sends again", async () => {
  const nexus = nexusSend({ triage: "Gateway refused: session closed" });
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const report = await run({ bodies: { t1: "@triage and @bot" }, delivery }).result;
  expect(nexus.send).toHaveBeenCalledTimes(2);
  expect(reviewSendReportLines(report)).toEqual({
    sent: "Sent to @bot",
    problems: ["Not sent to @triage: Gateway refused: session closed"],
  });
});

it("sends nothing to an owner id that is not a live agent, says so, and still reaches the mentioned agent", async () => {
  const nexus = nexusSend();
  const gone = rosterAgent("triage-id", "triage", "unavailable");
  const delivery = kitDelivery([], { rosterTargets: [gone, worker], owner: gone, send: nexus.send });
  const report = await run({ bodies: { t1: "@triage @bot fix the label, cc @zed" }, delivery }).result;
  expect(nexus.calls.map(([label]) => label)).toEqual(["bot"]);
  const lines = reviewSendReportLines(report);
  expect(lines.sent).toBe("Sent to @bot");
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

it("sends every note to whom the delivery named at the press, also when its agent is gone by then", async () => {
  const nexus = nexusSend({ bot: "This agent is no longer available on the connected Gateway." });
  const delivery = kitDelivery([], { rosterTargets: [owner, worker], owner, send: nexus.send });
  const report = await run({ bodies: { t1: "@bot note", t2: "@bot another" }, delivery }).result;
  expect(nexus.send.mock.calls.map(([target]) => target.direct?.agentId)).toEqual(["triage-id", "bot-id", "triage-id", "bot-id"]);
  expect(reviewSendReportLines(report)).toEqual({
    sent: "Sent to @triage", problems: ["Not sent to @bot: This agent is no longer available on the connected Gateway."],
  });
});

it("a note with no owner and no mention is not sent and says why", async () => {
  const nexus = nexusSend();
  const delivery = kitDelivery([], { rosterTargets: [worker], send: nexus.send });
  const report = await run({ bodies: { t1: "tighten this" }, delivery }).result;
  expect(nexus.send).not.toHaveBeenCalled();
  expect(report.notices).toEqual(["Note 1 has no owner and mentions no agent, so it was not sent."]);
});

it("sends several comments of one note one by one, keeps what failed and says so, and never repeats one that is taken", async () => {
  const nexus = nexusSend();
  nexus.send.mockResolvedValueOnce({ status: "refused", reason: "not reachable" });
  const delivery = kitDelivery([], { rosterTargets: [owner], owner, send: nexus.send });
  const port = addressingPort((id) => id);
  const report = await sendWaitingReviewNotes({
    port: port as unknown as CommentsPort, delivery,
    notes: ["e1", "e2", "e3"].map((entryId) => ({ threadId: "t", number: 1, entryId })),
    entryFor: async ({ entryId }) => ({ id: entryId, body: entryId, recipients: entryId === "e3" ? [{ delivery: { state: "unknown" } }] : [] }) as unknown as CommentEntry,
  });
  expect(port.addressEntry.mock.calls.map(([id]) => id)).toEqual(["e1", "e2"]);
  expect(report.untaken).toEqual(["e1"]);
  expect(reviewSendReportLines(report)).toEqual({ sent: "Sent to @triage",
    problems: ["Not sent to @triage: not reachable", "1 of 3 comments was not sent and is still here."] });
});
