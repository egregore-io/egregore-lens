// The file reader's Send of waiting comments (T-981, Owner 12-10): replaces the T-660 durable
// batch tests (batchSendFileComments.test.ts). Each waiting comment goes, on its own, to the
// file owner (its stored exact id) plus whom it @mentions, resolved from the delivery as it is
// when Send runs; one ordinary Nexus send per recipient with the comment's envelope text.
import { describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentAddressInput,
  CommentEntryView,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { sendFileComments, typedFileComment, unsentFileComments, type UnsentFileComment } from "./sendFileComments";

const link = (label: string, targetId: string, state: CommentDeliveryTarget["state"] = "online"): CommentDeliveryTarget => ({
  linkId: `link-${targetId}`,
  label,
  recipient: { projectId: "proj-1", kind: "nexus_agent", source: "http://127.0.0.1:4100", targetId },
  state,
});
const nel = link("nel", "a_nel");
const worker = link("bravo", "a_bravo");
const ray = link("ray", "a_ray");

function thread(id: string, alias: string, state: "open" | "closed" = "open"): CommentThreadView {
  return {
    id, alias, subjectAlias: null, projectId: "proj-1", title: null, state, createdAt: 1, closedAt: null,
    closedReason: null, entryCount: 1, location: null,
  } as unknown as CommentThreadView;
}

function entry(id: string, body: string, createdAt: number, extra: Partial<CommentEntryView> = {}): CommentEntryView {
  return {
    id, alias: `${id}#1`, threadId: id, number: 1, author: { kind: "user", label: "Owner" },
    provenance: "local", body, createdAt, delivery: [], ...extra,
  } as CommentEntryView;
}

function item(id: string, body: string, createdAt = 10): UnsentFileComment {
  return { thread: thread(`t-${id}`, `TH-${id}`), entry: entry(`e-${id}`, body, createdAt) };
}

const envelope = (entryId: string, label: string) => `{"type":"message-thread","entry":"${entryId}","to":"${label}"}`;

function makePort() {
  const addressEntry = vi.fn(async (entryId: string, recipients: readonly CommentAddressInput[]) => ({
    entryId,
    entryAlias: `${entryId}#1`,
    recipients: recipients.map((asked, index) => ({
      snapshotId: `snap-${entryId}-${index}`,
      recipient: asked.recipient,
      label: asked.label,
      deliveryState: null,
      message: envelope(entryId, asked.label),
    })),
  }));
  const recordReceipt = vi.fn(async () => undefined);
  return { port: { addressEntry, recordReceipt } as unknown as CommentsPort, addressEntry, recordReceipt };
}

function deliveryOf(targets: CommentDeliveryTarget[], send: CommentDelivery["send"], owner: { linkId?: string | null; id?: string | null }): CommentDelivery {
  return {
    targets,
    projectManagerLinkId: null,
    ownerLinkId: owner.linkId ?? null,
    ownerId: owner.id ?? null,
    unavailableReason: null,
    send,
  };
}

const accepted = (id: string) => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: id });

describe("waiting file comments", () => {
  it("are open local user comments never sent; a comment already sent (accepted or not) is not offered again", () => {
    const mark = (id: string, body: string, at: number, extra: Partial<CommentEntryView> = {}, state: "open" | "closed" = "open"): FileCommentMark =>
      ({ thread: thread(`t-${id}`, `TH-${id}`, state), latest: entry(`e-${id}`, body, at, extra) }) as unknown as FileCommentMark;
    const row = (state: "accepted_by_bus" | "failed") => ({
      snapshotId: "s", threadRecipientId: null, recipientLabel: "nel", targetId: "a_nel", recipient: nel.recipient,
      state, detail: state === "failed" ? "agent not found" : "", messageId: state === "failed" ? null : "m",
    });
    const pending = unsentFileComments([
      mark("1", "First", 20),
      mark("2", "Second", 10),
      mark("3", "Closed", 5, {}, "closed"),
      mark("4", "Agent reply", 15, { provenance: "script" } as Partial<CommentEntryView>),
      mark("5", "Sent", 25, { delivery: [row("accepted_by_bus")] } as Partial<CommentEntryView>),
      mark("6", "Failed earlier", 30, { delivery: [row("failed")] } as Partial<CommentEntryView>),
    ]);
    expect(pending.map((one) => one.thread.alias)).toEqual(["TH-2", "TH-1"]);
  });

  it("the owner's lead mention is stripped before parsing (the owner is reached by id only)", () => {
    expect(typedFileComment("@nel check @bravo", ["nel"])).toBe("check @bravo");
    expect(typedFileComment("@NEL check", [null, "nel"])).toBe("check");
    expect(typedFileComment("check @nel", ["nel"])).toBe("check @nel");
  });
});

describe("sendFileComments", () => {
  it("file-reader thread: recipients = owner + the comment's own mentions, de-duplicated, owner first; one send each with its envelope text", async () => {
    const { port, addressEntry } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) => accepted(`m-${target.label}`));
    const delivery = deliveryOf([nel, worker, ray], send, { linkId: nel.linkId, id: "a_nel" });
    const results = await sendFileComments({
      port,
      delivery: () => delivery,
      items: [item("1", "@nel @bravo look @nel again @bravo", 10), item("2", "@nel only the owner", 20)],
      ownerLabels: ["nel"],
    });
    expect(addressEntry).toHaveBeenCalledTimes(2);
    expect(addressEntry.mock.calls[0]![1].map((asked) => asked.label)).toEqual(["nel", "bravo"]);
    expect(send.mock.calls.map(([target, message]) => [target.label, message.text])).toEqual([
      ["nel", envelope("e-1", "nel")],
      ["bravo", envelope("e-1", "bravo")],
      ["nel", envelope("e-2", "nel")],
    ]);
    // Nothing else is attached: the message is the text and its send key, no more.
    for (const [, message] of send.mock.calls) expect(Object.keys(message).sort()).toEqual(["key", "text"]);
    expect(results.map((result) => result.sent)).toEqual([["nel", "bravo"], ["nel"]]);
  });

  it("a Nexus error is shown for that recipient with Nexus's text; the others are still sent and nothing is sent again", async () => {
    const { port, recordReceipt } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) =>
      target.label === "bravo" ? { status: "refused", reason: "agent not found" } : accepted(`m-${target.label}`));
    const delivery = deliveryOf([nel, worker, ray], send, { linkId: nel.linkId, id: "a_nel" });
    const [result] = await sendFileComments({ port, delivery: () => delivery, items: [item("1", "fix @bravo @ray")] });
    expect(send).toHaveBeenCalledTimes(3);
    expect(result!.sent).toEqual(["nel", "ray"]);
    expect(result!.failed).toEqual([{ label: "bravo", error: "agent not found" }]);
    expect(recordReceipt).toHaveBeenCalledWith("snap-e-1-1", { state: "failed", detail: "agent not found" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("no name matching: an owner id that is not live gets nothing, even when a live agent has the owner's old name", async () => {
    const { port } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) => accepted(`m-${target.label}`));
    const namesake = link("nel", "a_nel_new");
    // The stored owner a_nel is not among the targets; a live "nel" (another agent) is.
    const delivery = deliveryOf([namesake, worker], send, { linkId: null, id: "a_nel" });
    const [result] = await sendFileComments({
      port, delivery: () => delivery, items: [item("1", "@nel please check @bravo")], ownerLabels: ["nel"],
    });
    expect(send.mock.calls.map(([target]) => target.recipient.targetId)).toEqual(["a_bravo"]);
    expect(result!.sent).toEqual(["bravo"]);
    expect(result!.unreachable).toEqual(["The owner Unknown agent isn't a live agent, so it was not sent to them."]);
  });

  it("an owner whose exact link is not live (offline provider gone) gets nothing and says so", async () => {
    const { port } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) => accepted(`m-${target.label}`));
    const gone = link("nel", "a_nel", "unavailable");
    const delivery = deliveryOf([gone, worker], send, { linkId: gone.linkId, id: "a_nel" });
    const [result] = await sendFileComments({ port, delivery: () => delivery, items: [item("1", "@bravo go")] });
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["bravo"]);
    expect(result!.unreachable).toEqual(["The owner nel isn't a live agent, so it was not sent to them."]);
  });

  it("an @name with no live agent says '@ghost isn't a live agent.' and the others are still sent", async () => {
    const { port } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) => accepted(`m-${target.label}`));
    const delivery = deliveryOf([nel, worker], send, { linkId: nel.linkId, id: "a_nel" });
    const [result] = await sendFileComments({ port, delivery: () => delivery, items: [item("1", "@ghost and @bravo")] });
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["nel", "bravo"]);
    expect(result!.sent).toEqual(["nel", "bravo"]);
    expect(result!.unreachable).toEqual(["@ghost isn't a live agent."]);
  });

  it("send-time resolution: the delivery is read at each comment's send, so @worker reaches the CURRENT worker (or nobody, said so)", async () => {
    const { port } = makePort();
    const send = vi.fn<CommentDelivery["send"]>(async (target) => accepted(`m-${target.recipient.targetId}`));
    const newWorker = link("bravo", "a_bravo_2");
    let current = deliveryOf([nel, worker], send, { linkId: nel.linkId, id: "a_nel" });
    const read = vi.fn(() => current);
    // The host's delivery changes (bravo replaced by another agent named bravo) before Send.
    current = deliveryOf([nel, newWorker], send, { linkId: nel.linkId, id: "a_nel" });
    const [first] = await sendFileComments({ port, delivery: read, items: [item("1", "@bravo here")] });
    expect(send.mock.calls.map(([target]) => target.recipient.targetId)).toEqual(["a_nel", "a_bravo_2"]);
    expect(first!.sent).toEqual(["nel", "bravo"]);
    // bravo gone: nobody named bravo, and the comment says so.
    current = deliveryOf([nel], send, { linkId: nel.linkId, id: "a_nel" });
    send.mockClear();
    const [second] = await sendFileComments({ port, delivery: read, items: [item("2", "@bravo here")] });
    expect(send.mock.calls.map(([target]) => target.label)).toEqual(["nel"]);
    expect(second!.unreachable).toEqual(["@bravo isn't a live agent."]);
  });
});
