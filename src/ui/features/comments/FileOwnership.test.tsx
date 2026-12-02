// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { defaultDecision } from "./recipientDecision";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentDeliveryBatchView,
  CommentFileOwnershipView,
  CommentFileOwnerView,
  CommentFileUnsentItemView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { FileOwnerChip } from "./FileOwnerChip";
import { FileOwnershipBar } from "./FileOwnershipBar";
import { batchIdempotencyKey } from "./batchSendFileComments";
import { resolveOwnerTarget, useFileOwnership } from "./useFileOwnership";
import { canDeliver } from "./useCommentThreads";

afterEach(cleanup);

const nelTarget: CommentDeliveryTarget = {
  linkId: "link-nel",
  label: "nel",
  recipient: {
    projectId: "proj-1",
    kind: "nexus_agent",
    source: "http://127.0.0.1:8788",
    targetId: "a_nel",
  },
  state: "online",
};

const designerTarget: CommentDeliveryTarget = {
  linkId: "link-pulse",
  label: "pulse",
  recipient: {
    projectId: "proj-1",
    kind: "nexus_agent",
    source: "http://127.0.0.1:8788",
    targetId: "a_pulse",
  },
  state: "online",
};

it("regression review: an exact retired owner never falls back to a same-name replacement", () => {
  const owner: CommentFileOwnerView = {
    kind: "agent",
    id: "nel",
    label: "nel",
    recipient: nelTarget.recipient,
  };
  const replacement: CommentDeliveryTarget = {
    ...nelTarget,
    linkId: "other-link",
    recipient: { ...nelTarget.recipient, targetId: "other-agent" },
  };
  expect(resolveOwnerTarget(owner, [replacement])).toBeNull();
});

it("resolves genuinely unbound legacy .mockup-owner handles only when unique", () => {
  const unbound: CommentFileOwnerView = { kind: "agent", id: "nel", label: "nel", recipient: null };
  expect(resolveOwnerTarget(unbound, [nelTarget, designerTarget])).toBe(nelTarget);
  const duplicateLabel: CommentDeliveryTarget = {
    ...nelTarget,
    linkId: "link-nel-2",
    recipient: { ...nelTarget.recipient, targetId: "a_nel_other" },
  };
  expect(resolveOwnerTarget(unbound, [nelTarget, duplicateLabel])).toBeNull();
});

function makeDraftMark(id: string, alias: string, body: string, createdAt: number): FileCommentMark {
  return {
    thread: {
      id,
      alias,
      subjectAlias: null,
      projectId: "proj-1",
      title: null,
      state: "open",
      createdAt,
      closedAt: null,
      closedReason: null,
      entryCount: 1,
      location: {
        path: "/repo/plan.md",
        startLine: 4,
        endLine: 4,
        placedStartLine: 4,
        placedEndLine: 4,
        block: "paragraph",
        anchor: "Line 4",
        state: "placed",
        changeAlias: null,
      },
    },
    latest: {
      id: `entry-${id}`,
      alias: `${alias}#1`,
      threadId: id,
      number: 1,
      author: { kind: "user", label: "Owner" },
      provenance: "local",
      body,
      createdAt,
      delivery: [],
    },
  };
}

function Harness({
  initialOwnership,
  marks,
  listedUnsent,
  targets = [nelTarget, designerTarget],
  send,
  onOwnerDelivery,
  readOwner,
}: {
  initialOwnership: CommentFileOwnershipView;
  marks: FileCommentMark[];
  listedUnsent?: CommentFileUnsentItemView[];
  targets?: readonly CommentDeliveryTarget[];
  send: CommentDelivery["send"];
  onOwnerDelivery?: (delivery: CommentDelivery | null) => void;
  readOwner?: () => Promise<CommentFileOwnershipView>;
}) {
  const [open, setOpen] = useState(false);
  const [liveMarks, setLiveMarks] = useState<FileCommentMark[]>(marks);
  const [port] = useState<DeliveringCommentsPort>(() => {
    let current = initialOwnership;
    const batches = new Map<string, CommentDeliveryBatchView>();
    const acceptedEntryIds = new Set<string>();
    return {
      subjectKey: () => `file:${initialOwnership.path}`,
      listThreads: vi.fn(),
      listEntries: vi.fn(),
      openThread: vi.fn(),
      appendComment: vi.fn(),
      closeThread: vi.fn(),
      reopenThread: vi.fn(),
      listRecipients: vi.fn(async () => []),
      listRecipientContext: vi.fn(async () => ({ recipients: [], repliers: [] })),
      addRecipient: vi.fn(async (threadId, recipient) => ({
        id: `rec-${threadId}`,
        projectId: recipient.projectId,
        kind: recipient.kind,
        source: recipient.source,
        targetId: recipient.targetId,
        label: recipient.targetId,
        removed: false,
      })),
      removeRecipient: vi.fn(),
      admitForDelivery: vi.fn(async (entryId, recipients) => ({
        entryId,
        entryAlias: `TH-${entryId}#1`,
        replayed: false,
        recipients: [
          {
            snapshotId: `snap-${entryId}`,
            recipient: current.owner?.recipient ?? designerTarget.recipient,
            label: recipients[0].label,
            deliveryState: "not_sent" as const,
            message: JSON.stringify({
              type: "message-thread",
              payload: { at: "/repo/plan.md, line 4", reply: `lens reply ${entryId}`, history: `lens history ${entryId}` },
            }),
          },
        ],
      })),
      recordReceipt: vi.fn(async () => undefined),
      prepareDeliveryBatch: vi.fn<NonNullable<DeliveringCommentsPort["prepareDeliveryBatch"]>>(
        async (args) => {
          if (args.replayOnly) {
            return { batch: null, replayed: false };
          }
          const batch: CommentDeliveryBatchView = {
            id: "batch-1",
            path: args.path,
            idempotencyKey: batchIdempotencyKey(
              args.members.map((m) => ({ snapshotId: m.entryRecipientId })),
            ),
            recipient: args.recipient,
            recipientLabel: args.recipientLabel,
            messageBody: args.messageBody,
            state: "pending",
            providerId: null,
            messageId: null,
            detail: "",
            members: args.members.map((m, ordinal) => ({ ordinal, ...m })),
            createdAt: 1,
            updatedAt: 1,
          };
          batches.set(batch.id, batch);
          return { batch, replayed: false };
        },
      ),
      recordBatchReceipt: vi.fn<NonNullable<DeliveringCommentsPort["recordBatchReceipt"]>>(
        async (batchId, receipt) => {
          const batch = batches.get(batchId)!;
          if (receipt.state === "accepted_by_bus") {
            batch.state = "accepted_by_bus";
            batch.providerId = receipt.providerId;
            batch.messageId = receipt.messageId;
            for (const member of batch.members) {
              acceptedEntryIds.add(member.entryId);
            }
            setLiveMarks((prev) =>
              prev.map((m) =>
                m.latest && acceptedEntryIds.has(m.latest.id)
                  ? {
                      ...m,
                      latest: {
                        ...m.latest,
                        delivery: [
                          {
                            snapshotId: `snap-${m.latest.id}`,
                            threadRecipientId: `rec-${m.thread.id}`,
                            recipientLabel: batch.recipientLabel,
                            targetId: batch.recipient.targetId,
                            recipient: batch.recipient,
                            state: "accepted_by_bus",
                            detail: "",
                            messageId: receipt.messageId,
                          },
                        ],
                      },
                    }
                  : m,
              ),
            );
          }
          return batch;
        },
      ),
      getFileOwner: vi.fn(readOwner ?? (async () => current)),
      setFileOwner: vi.fn(async (path, nextOwner) => {
        current = {
          path,
          storageKind: "record",
          owner: nextOwner,
          source: nextOwner ? "record" : "none",
          projectId: "proj-1",
        };
        return current;
      }),
      ...(listedUnsent !== undefined
        ? { listFileUnsent: vi.fn(async () => listedUnsent) }
        : {}),
      subscribe: () => () => undefined,
    };
  });

  const [delivery] = useState<CommentDelivery>(() => ({
    targets,
    projectManagerLinkId: targets.some((t) => t.linkId === designerTarget.linkId)
      ? designerTarget.linkId
      : null,
    assigneeLinkId: null,
    unavailableReason: null,
    send,
  }));

  const ownership = useFileOwnership({
    port,
    path: initialOwnership.path,
    marks: liveMarks,
    delivery,
  });
  onOwnerDelivery?.(ownership.ownerDelivery);

  return (
    <div>
      <FileOwnerChip
        ownership={ownership.ownership}
        targets={delivery.targets}
        pmLinkId={delivery.projectManagerLinkId}
        loading={ownership.loading}
        saving={ownership.saving}
        error={ownership.error}
        open={open}
        onOpenChange={setOpen}
        onSelectOwner={(next) => void ownership.setOwner(next)}
      />
      <FileOwnershipBar
        ownership={ownership.ownership}
        ownerTarget={ownership.ownerTarget}
        pmTarget={ownership.pmTarget}
        unsentCount={ownership.unsent.length}
        freshCount={ownership.freshCount}
        retryCount={ownership.retryCount}
        otherOwnerCount={ownership.otherOwnerCount}
        lastBatchSent={ownership.lastBatchSent}
        batchSending={ownership.batchSending}
        batchError={ownership.batchError}
        ownerError={ownership.error}
        canDeliver={canDeliver(port)}
        onSendBatch={() => void ownership.sendBatch()}
        onSaveLocalForHuman={ownership.saveLocalForHuman}
        onAssignPm={() => void ownership.assignPm()}
        onOpenOwnerPicker={() => setOpen(true)}
      />
    </div>
  );
}

describe("FileOwnerChip + FileOwnershipBar + useFileOwnership", () => {
  it.each(["pending", "failed"])("%s owner read never preselects the PM in a new thread", async (phase) => {
    const readOwner = vi.fn((): Promise<CommentFileOwnershipView> => phase === "failed"
      ? Promise.reject(new Error("Owner read failed"))
      : new Promise(() => {}));
    const captured: { current: CommentDelivery | null } = { current: null };
    render(
      <Harness
        initialOwnership={{
          path: "/repo/brief.md",
          storageKind: "record",
          source: "record",
          owner: { id: "nel", label: "nel", kind: "agent", recipient: nelTarget.recipient },
          projectId: "proj-1",
        }}
        marks={[makeDraftMark("t1", "TH-1", "Private note", 10)]}
        send={vi.fn()}
        readOwner={readOwner}
        onOwnerDelivery={(d) => { captured.current = d; }}
      />,
    );
    expect(readOwner).toHaveBeenCalled();
    if (phase === "failed") await screen.findByRole("alert");
    expect(defaultDecision(captured.current, null).targets?.map((t) => t.linkId) ?? []).toEqual([]);
  });

  it("clears ambient PM and assignee defaults when exact agent owner is settled", async () => {
    const captured: { current: CommentDelivery | null } = { current: null };
    render(
      <Harness
        initialOwnership={{
          path: "/repo/brief.md",
          storageKind: "record",
          source: "record",
          owner: { id: "nel", label: "nel", kind: "agent", recipient: nelTarget.recipient },
          projectId: "proj-1",
        }}
        marks={[makeDraftMark("t1", "TH-1", "Note", 10)]}
        send={vi.fn()}
        onOwnerDelivery={(d) => { captured.current = d; }}
      />,
    );
    await waitFor(() => expect(captured.current?.askerLinkId).toBe(nelTarget.linkId));
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(captured.current?.assigneeLinkId).toBeNull();
  });

  it("shows exact Send vs Retry counts when an individually refused comment sits alongside a fresh draft (regression )", async () => {
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };
    const refusedMark = makeDraftMark("t1", "TH-1", "Tried offline", 10);
    refusedMark.latest!.delivery = [{
      snapshotId: "snap-refused",
      threadRecipientId: "rec-t1",
      recipientLabel: "nel",
      targetId: "a_nel",
      recipient: nelTarget.recipient,
      state: "failed",
      detail: "offline",
      messageId: null,
    }];
    const freshMark = makeDraftMark("t2", "TH-2", "Fresh draft", 20);

    const { unmount } = render(
      <Harness
        initialOwnership={initial}
        marks={[refusedMark, freshMark]}
        send={vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" }))}
      />,
    );
    expect(await screen.findByRole("button", { name: "Send 1 comment to @nel" })).toBeTruthy();
    expect(screen.getByText(/1 draft · 1 to retry/i)).toBeTruthy();
    unmount();

    render(
      <Harness
        initialOwnership={initial}
        marks={[refusedMark]}
        send={vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-2" }))}
      />,
    );
    expect(await screen.findByRole("button", { name: "Retry 1 comment to @nel" })).toBeTruthy();
    expect(screen.getByText(/1 to retry/i)).toBeTruthy();
  });

  it("shows Owner chip, changes owner with one click, and sends all unsent drafts in ONE batch", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-batch-ok",
    }));
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };

    render(
      <Harness
        initialOwnership={initial}
        marks={[
          makeDraftMark("t1", "TH-1", "Check contrast", 10),
          makeDraftMark("t2", "TH-2", "Tighten spacing", 20),
        ]}
        send={send}
      />,
    );

    const chip = await screen.findByRole("button", { name: "File owner: @nel" });
    expect(chip).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send 2 comments to @nel" })).toBeTruthy();

    // Change owner to @pulse via one-click menu
    fireEvent.click(chip);
    const designerOption = await screen.findByRole("menuitemradio", { name: /@peeta/i });
    fireEvent.click(designerOption);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "File owner: @pulse" })).toBeTruthy(),
    );
    const sendBtn = screen.getByRole("button", { name: "Send 2 comments to @pulse" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(designerTarget);
    expect(send.mock.calls[0]![1].key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(await screen.findByText("Sent 2 comments to @pulse")).toBeTruthy();
  });

  it("shows 'owner not found' and never auto-pings a namesake when an exact owner is retired", async () => {
    const send = vi.fn<CommentDelivery["send"]>();
    const replacementNel: CommentDeliveryTarget = {
      ...nelTarget,
      linkId: "link-nel-new",
      recipient: { ...nelTarget.recipient, targetId: "a_nel_imposter" },
    };
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };
    const captured: { current: CommentDelivery | null } = { current: null };

    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Private note", 10)]}
        targets={[replacementNel, designerTarget]}
        send={send}
        onOwnerDelivery={(d) => {
          captured.current = d;
        }}
      />,
    );

    await screen.findByText(/Owner not found — @nel/i);
    expect(screen.queryByRole("button", { name: /^Send 1 comment/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Pick owner to send 1 comment" })).toBeTruthy();
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(captured.current?.askerLinkId).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("enumerates earlier unsent comments via listFileUnsent even when margin marks show only the accepted latest entry", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-earlier",
    }));
    const acceptedLatest = makeDraftMark("t1", "TH-1", "Latest already sent", 20);
    acceptedLatest.latest!.delivery = [
      {
        snapshotId: "snap-latest",
        threadRecipientId: "rec-t1",
        recipientLabel: "nel",
        targetId: "a_nel",
        recipient: nelTarget.recipient,
        state: "accepted_by_bus",
        detail: "",
        messageId: "m-latest",
      },
    ];
    const earlierDraft: CommentFileUnsentItemView = {
      thread: acceptedLatest.thread,
      entry: {
        ...acceptedLatest.latest!,
        id: "entry-t1-earlier",
        alias: "TH-1#1",
        body: "Earlier unsent draft on T1",
        createdAt: 10,
        delivery: [],
      },
    };
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };

    render(
      <Harness
        initialOwnership={initial}
        marks={[acceptedLatest]}
        listedUnsent={[earlierDraft]}
        send={send}
      />,
    );

    const sendBtn = await screen.findByRole("button", { name: "Send 1 comment to @nel" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it("saves locally with zero agent ping when owner is human (Operator)", async () => {
    const send = vi.fn<CommentDelivery["send"]>();
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "human", id: "owner", label: "Owner", recipient: null },
      source: "record",
      projectId: "proj-1",
    };

    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Personal note", 10)]}
        send={send}
      />,
    );

    await screen.findByRole("button", { name: "File owner: Owner" });
    const saveLocalBtn = screen.getByRole("button", { name: "Save 1 note for Owner" });
    fireEvent.click(saveLocalBtn);

    expect(await screen.findByText("Saved 1 local note")).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("shows unassigned guard with PM fallback and clears auto-ping defaults in individual compose", async () => {
    const send = vi.fn<CommentDelivery["send"]>();
    const initial: CommentFileOwnershipView = {
      path: "/repo/mockup.html",
      storageKind: "record",
      owner: null,
      source: "none",
      projectId: "proj-1",
    };
    const captured: { current: CommentDelivery | null } = { current: null };

    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Needs owner", 10)]}
        send={send}
        onOwnerDelivery={(d) => {
          captured.current = d;
        }}
      />,
    );

    await screen.findByRole("button", { name: "File owner: Unassigned" });
    expect(screen.getByText(/1 draft · no owner/i)).toBeTruthy();
    expect(captured.current?.projectManagerLinkId).toBeNull();
    const assignPmBtn = screen.getByRole("button", { name: "Assign PM @pulse" });
    fireEvent.click(assignPmBtn);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "File owner: @pulse" })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Send 1 comment to @pulse" })).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });
});
