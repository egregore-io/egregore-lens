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
import { CommentDeliveryNote } from "./CommentThreadParts";
import { batchIdempotencyKey } from "./batchSendFileComments";
import {
  AUTO_PICK_OWNER_ENABLED,
  matchAutoPickCandidateStrict,
  resolveAutoPickTarget,
  resolveOwnerTarget,
  useFileOwnership,
  type FileOwnerAutoPickCandidate,
  type FileOwnershipController,
} from "./useFileOwnership";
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

it("resolves a relinked/relaunched file owner by unique name within the exact same project and Gateway, while failing closed across Gateways, projects, or duplicates", () => {
  const owner: CommentFileOwnerView = {
    kind: "agent",
    id: "nel",
    label: "nel",
    recipient: nelTarget.recipient,
  };
  const relinkedSameScope: CommentDeliveryTarget = {
    ...nelTarget,
    linkId: "link-nel-relinked",
    recipient: { ...nelTarget.recipient, targetId: "a_nel_relaunched" },
  };
  expect(resolveOwnerTarget(owner, [relinkedSameScope, designerTarget])).toBe(relinkedSameScope);

  // Ambiguous duplicate same-name agent in same scope fails closed.
  const duplicate: CommentDeliveryTarget = {
    ...nelTarget,
    linkId: "link-nel-dup",
    recipient: { ...nelTarget.recipient, targetId: "a_nel_dup" },
  };
  expect(resolveOwnerTarget(owner, [relinkedSameScope, duplicate])).toBeNull();

  // Different Gateway or different project fails closed.
  const otherGateway: CommentDeliveryTarget = {
    ...relinkedSameScope,
    recipient: { ...relinkedSameScope.recipient, source: "http://127.0.0.1:9999" },
  };
  expect(resolveOwnerTarget(owner, [otherGateway])).toBeNull();
  const otherProject: CommentDeliveryTarget = {
    ...relinkedSameScope,
    recipient: { ...relinkedSameScope.recipient, projectId: "proj-other" },
  };
  expect(resolveOwnerTarget(owner, [otherProject])).toBeNull();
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

it("resolveOwnerTarget with allowHandleOnly: false rejects handle-only hints even when unique, while keeping exact recipient matches", () => {
  const unbound: CommentFileOwnerView = { kind: "agent", id: "nel", label: "nel", recipient: null };
  expect(resolveOwnerTarget(unbound, [nelTarget, designerTarget], { allowHandleOnly: false })).toBeNull();
  const exact: CommentFileOwnerView = {
    kind: "agent",
    id: "nel",
    label: "nel",
    recipient: nelTarget.recipient,
  };
  expect(resolveOwnerTarget(exact, [nelTarget, designerTarget], { allowHandleOnly: false })).toBe(nelTarget);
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
  allowHandleOnlyOwnerResolution = true,
  autoPickCandidates,
  send,
  onOwnerDelivery,
  onOwnership,
  readOwner,
  hideChip = false,
}: {
  initialOwnership: CommentFileOwnershipView;
  marks: FileCommentMark[];
  listedUnsent?: CommentFileUnsentItemView[];
  targets?: readonly CommentDeliveryTarget[];
  allowHandleOnlyOwnerResolution?: boolean;
  autoPickCandidates?: readonly FileOwnerAutoPickCandidate[];
  send: CommentDelivery["send"];
  onOwnerDelivery?: (delivery: CommentDelivery | null) => void;
  onOwnership?: (controller: FileOwnershipController) => void;
  readOwner?: () => Promise<CommentFileOwnershipView>;
  hideChip?: boolean;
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
          projectId: initialOwnership.projectId,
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
    allowHandleOnlyOwnerResolution,
    autoPickCandidates,
  });
  onOwnerDelivery?.(ownership.ownerDelivery);
  onOwnership?.(ownership);

  return (
    <div>
      {!hideChip ? (
        <FileOwnerChip
          ownership={ownership.ownership}
          targets={delivery.targets}
          pmLinkId={delivery.projectManagerLinkId}
          allowHandleOnly={allowHandleOnlyOwnerResolution}
          autoPickReason={ownership.autoPickReason}
          loading={ownership.loading}
          saving={ownership.saving}
          error={ownership.error}
          open={open}
          onOpenChange={setOpen}
          onSelectOwner={(next) => void ownership.setOwner(next)}
        />
      ) : null}
      <FileOwnershipBar
        ownership={ownership.ownership}
        ownerTarget={ownership.ownerTarget}
        pmTarget={ownership.pmTarget}
        targets={delivery.targets}
        pmLinkId={delivery.projectManagerLinkId}
        allowHandleOnlyOwnerResolution={allowHandleOnlyOwnerResolution}
        autoPickReason={ownership.autoPickReason}
        saving={ownership.saving}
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
        onSelectOwner={(next) => void ownership.setOwner(next)}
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

  it("heals a relinked same-scope owner automatically, and shows 'owner not found' only when unlinked or on another Gateway", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_relinked",
    }));
    const relinkedNel: CommentDeliveryTarget = {
      ...nelTarget,
      linkId: "link-nel-new",
      recipient: { ...nelTarget.recipient, targetId: "a_nel_new" },
    };
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };
    const captured: { current: CommentDelivery | null } = { current: null };

    const { unmount } = render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Private note", 10)]}
        targets={[relinkedNel, designerTarget]}
        send={send}
        onOwnerDelivery={(d) => {
          captured.current = d;
        }}
      />,
    );

    await screen.findByRole("button", { name: "Send 1 comment to @nel" });
    expect(screen.queryByText(/Owner not found/i)).toBeNull();
    expect(captured.current?.askerLinkId).toBe("link-nel-new");
    unmount();

    // When @nel is genuinely not linked on this Gateway/project, still fails closed.
    const otherGatewayNel: CommentDeliveryTarget = {
      ...relinkedNel,
      recipient: { ...relinkedNel.recipient, source: "http://127.0.0.1:9999" },
    };
    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Private note", 10)]}
        targets={[otherGatewayNel, designerTarget]}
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

  it("FileOwnershipBar Pick owner button opens an interactive picker directly on the bar even without header chip (narrow pane)", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-narrow-1",
    }));
    const initial: CommentFileOwnershipView = {
      path: "/home/developer/Downloads/temp/python-refresher.py",
      storageKind: "record",
      owner: null,
      source: "none",
      projectId: null,
    };

    render(
      <Harness
        hideChip
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Check syntax", 10)]}
        send={send}
      />,
    );

    const pickBtn = await screen.findByRole("button", { name: "Pick owner to send 1 comment" });
    fireEvent.click(pickBtn);
    const nelOption = await screen.findByRole("menuitemradio", { name: /@nel/i });
    fireEvent.click(nelOption);

    const sendBtn = await screen.findByRole("button", { name: "Send 1 comment to @nel" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(nelTarget);
    expect(await screen.findByText("Sent 1 comment to @nel")).toBeTruthy();
  });

  it("auto-pick is gated OFF and never selects an automatic owner or ambient PM/asker default", async () => {
    expect(AUTO_PICK_OWNER_ENABLED).toBe(false);
    const initial: CommentFileOwnershipView = {
      path: "/home/developer/Downloads/temp/python-refresher.py",
      storageKind: "record",
      owner: null,
      source: "none",
      projectId: null,
      lastWriter: {
        sessionId: "s-nel",
        agentId: nelTarget.recipient.targetId,
        agentName: "nel",
        projectId: "proj-1",
      },
    };
    const candidates: FileOwnerAutoPickCandidate[] = [
      { tier: 3, reason: "last commented agent", recipient: designerTarget.recipient },
      {
        tier: 2,
        reason: "active conversation",
        agentId: designerTarget.recipient.targetId,
        agentName: "pulse",
        source: designerTarget.recipient.source,
      },
      {
        tier: 1,
        reason: "wrote or edited this file",
        agentId: nelTarget.recipient.targetId,
        agentName: "nel",
        source: nelTarget.recipient.source,
      },
    ];
    const captured: { current: CommentDelivery | null } = { current: null };
    const send = vi.fn<CommentDelivery["send"]>();

    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Manual pick required", 10)]}
        autoPickCandidates={candidates}
        send={send}
        onOwnerDelivery={(d) => {
          captured.current = d;
        }}
      />,
    );

    expect(await screen.findByRole("button", { name: "File owner: Unassigned" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pick owner to send 1 comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Send 1 comment/i })).toBeNull();
    expect(screen.queryByText(/Auto-picked/i)).toBeNull();
    expect(captured.current?.askerLinkId).toBeNull();
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(captured.current?.assigneeLinkId).toBeNull();
    expect(resolveAutoPickTarget(candidates, [nelTarget, designerTarget])).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("strict identity matcher rejects remote peer, other Gateway, retired ID namesake, and cross-project ambiguity", () => {
    const targets = [nelTarget, designerTarget];

    // 1. Remote peer (node set or @peer) never matches a local target with the same agentId
    expect(
      matchAutoPickCandidateStrict(
        {
          tier: 2,
          reason: "active conversation",
          agentId: nelTarget.recipient.targetId,
          agentName: "nel@owner-test",
          node: "owner-test",
          source: nelTarget.recipient.source,
        },
        targets,
      ),
    ).toBeNull();

    // 2. Different Gateway never matches even with the same agentId
    expect(
      matchAutoPickCandidateStrict(
        {
          tier: 2,
          reason: "active conversation",
          agentId: nelTarget.recipient.targetId,
          agentName: "nel",
          source: "http://127.0.0.1:4299",
        },
        targets,
      ),
    ).toBeNull();

    // 3. Retired agentId never falls back to a live namesake
    expect(
      matchAutoPickCandidateStrict(
        {
          tier: 1,
          reason: "wrote or edited this file",
          agentId: "a_nel_retired",
          agentName: "nel",
          source: nelTarget.recipient.source,
        },
        targets,
      ),
    ).toBeNull();

    // 4. Ambiguous cross-project duplicate (same agentId + source in 2 projects, no projectId) -> null
    const nelProj2: CommentDeliveryTarget = {
      ...nelTarget,
      linkId: "link-nel-proj2",
      recipient: { ...nelTarget.recipient, projectId: "proj-2" },
    };
    expect(
      matchAutoPickCandidateStrict(
        {
          tier: 2,
          reason: "active conversation",
          agentId: nelTarget.recipient.targetId,
          agentName: "nel",
          source: nelTarget.recipient.source,
        },
        [nelTarget, nelProj2],
      ),
    ).toBeNull();

    // 5. Exact local identity + normalized trailing-slash source matches uniquely
    expect(
      matchAutoPickCandidateStrict(
        {
          tier: 2,
          reason: "active conversation",
          agentId: nelTarget.recipient.targetId,
          agentName: "nel",
          source: "HTTP://127.0.0.1:8788/",
        },
        targets,
      ),
    ).toBe(nelTarget);
  });

  it("CommentDeliveryNote displays 'Sent to <owner>' strictly on accepted_by_bus", () => {
    const baseEntry = makeDraftMark("t1", "TH-1", "Body", 10).latest!;
    const { rerender } = render(
      <CommentDeliveryNote
        entry={{
          ...baseEntry,
          delivery: [
            {
              snapshotId: "snap-ok",
              threadRecipientId: "rec-1",
              recipientLabel: "nel",
              targetId: "a_nel",
              recipient: nelTarget.recipient,
              state: "accepted_by_bus",
              detail: "",
              messageId: "m_99",
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(/Sent to nel/)).toBeTruthy();

    rerender(
      <CommentDeliveryNote
        entry={{
          ...baseEntry,
          delivery: [
            {
              snapshotId: "snap-fail",
              threadRecipientId: "rec-1",
              recipientLabel: "nel",
              targetId: "a_nel",
              recipient: nelTarget.recipient,
              state: "failed",
              detail: "bus offline",
              messageId: null,
            },
          ],
        }}
      />,
    );
    expect(screen.queryByText(/Sent to/)).toBeNull();
    expect(screen.getByText("Not sent")).toBeTruthy();

    rerender(
      <CommentDeliveryNote
        entry={{
          ...baseEntry,
          delivery: [
            {
              snapshotId: "snap-unk",
              threadRecipientId: "rec-1",
              recipientLabel: "nel",
              targetId: "a_nel",
              recipient: nelTarget.recipient,
              state: "unknown",
              detail: "timed out",
              messageId: null,
            },
          ],
        }}
      />,
    );
    expect(screen.queryByText(/Sent to/)).toBeNull();
  });

  it("cross-project mode suppresses legacy handle-only owner hints as send defaults while keeping manual picker available", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-cross-1",
    }));
    const crossNelTarget: CommentDeliveryTarget = {
      linkId: "link-nel-a",
      label: "nel",
      recipient: {
        projectId: "proj-a",
        kind: "nexus_agent",
        source: "http://127.0.0.1:8788",
        targetId: "a_nel",
      },
      state: "online",
    };
    const crossPeerTarget: CommentDeliveryTarget = {
      linkId: "link-osprey-b",
      label: "osprey",
      recipient: {
        projectId: "proj-b",
        kind: "nexus_agent",
        source: "http://127.0.0.1:8788",
        targetId: "a_osprey",
      },
      state: "online",
    };
    const initial: CommentFileOwnershipView = {
      path: "/home/developer/Downloads/temp/legacy-owned.py",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: null },
      source: "mockup_owner",
      projectId: null,
    };
    const capturedDelivery: { current: CommentDelivery | null } = { current: null };
    const capturedController: { current: FileOwnershipController | null } = { current: null };

    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "Check legacy hint", 10)]}
        targets={[crossNelTarget, crossPeerTarget]}
        allowHandleOnlyOwnerResolution={false}
        send={send}
        onOwnerDelivery={(d) => {
          capturedDelivery.current = d;
        }}
        onOwnership={(c) => {
          capturedController.current = c;
        }}
      />,
    );

    await screen.findByText(/Owner not found — @nel/i);
    expect(screen.queryByRole("button", { name: /^Send 1 comment/i })).toBeNull();
    expect(capturedController.current?.ownerTarget).toBeNull();
    expect(capturedDelivery.current?.targets.map((t) => t.label)).toEqual(["nel", "osprey"]);
    expect(capturedDelivery.current?.askerLinkId).toBeNull();
    expect(capturedDelivery.current?.assigneeLinkId).toBeNull();
    expect(capturedDelivery.current?.projectManagerLinkId).toBeNull();
    expect(defaultDecision(capturedDelivery.current, null).targets).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    // Manual picker stays available and unchecked until explicit pick.
    const pickBtn = screen.getByRole("button", { name: "Pick owner to send 1 comment" });
    fireEvent.click(pickBtn);
    const nelOption = await screen.findByRole("menuitemradio", { name: /@nel/i });
    expect(nelOption.getAttribute("aria-checked")).toBe("false");
    expect(await screen.findByRole("menuitemradio", { name: /@otto/i })).toBeTruthy();

    fireEvent.click(nelOption);

    await waitFor(() => {
      expect(capturedController.current?.ownerTarget).toBe(crossNelTarget);
      expect(capturedDelivery.current?.askerLinkId).toBe(crossNelTarget.linkId);
    });
    expect(capturedDelivery.current?.assigneeLinkId).toBeNull();
    expect(capturedDelivery.current?.projectManagerLinkId).toBeNull();

    const sendBtn = await screen.findByRole("button", { name: "Send 1 comment to @nel" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(crossNelTarget);
    expect(await screen.findByText("Sent 1 comment to @nel")).toBeTruthy();
  });
});
