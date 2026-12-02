// @vitest-environment jsdom
// Mounted UI tests for T-660 File Ownership (one-click Owner chip + Batch Send Bar).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFileOwnershipView,
  CommentFileOwnerView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { FileOwnerChip } from "./FileOwnerChip";
import { FileOwnershipBar } from "./FileOwnershipBar";
import { useFileOwnership } from "./useFileOwnership";
import { canDeliver } from "./useCommentThreads";

afterEach(cleanup);

const trishaTarget: CommentDeliveryTarget = {
  linkId: "link-trisha",
  label: "trisha",
  recipient: { projectId: "p1", kind: "nexus", source: "nexus", targetId: "a_trisha" },
  state: "online",
};

const nelTarget: CommentDeliveryTarget = {
  linkId: "link-nel",
  label: "nel",
  recipient: { projectId: "p1", kind: "nexus", source: "nexus", targetId: "a_nel" },
  state: "online",
};

const peetaTarget: CommentDeliveryTarget = {
  linkId: "link-peeta",
  label: "peeta",
  recipient: { projectId: "p1", kind: "nexus", source: "nexus", targetId: "a_peeta" },
  state: "online",
};

function makeDraftMark(id: string, alias: string, body: string, createdAt: number): FileCommentMark {
  return {
    thread: {
      id,
      alias,
      state: "open",
      title: null,
      subjectAlias: null,
      entryCount: 1,
      createdAt,
      closedAt: null,
    },
    latest: {
      id: `entry-${id}`,
      alias: `${alias}#1`,
      number: 1,
      threadId: id,
      author: { kind: "user", label: "Earl" },
      provenance: "local",
      body,
      createdAt,
      delivery: [],
    },
  };
}

function Harness({
  path,
  initialOwnership,
  marks,
  sendSpy,
  onFrontmatterSaved,
  disabledReason = null,
}: {
  path: string;
  initialOwnership: CommentFileOwnershipView;
  marks: readonly FileCommentMark[];
  sendSpy: ReturnType<typeof vi.fn<CommentDelivery["send"]>>;
  onFrontmatterSaved?: () => void;
  disabledReason?: string | null;
}) {
  const [stored, setStored] = useState<CommentFileOwnershipView>(initialOwnership);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [port] = useState<DeliveringCommentsPort>(() => {
    let current = initialOwnership;
    return {
      subjectKey: () => path,
      listThreads: vi.fn(),
      listEntries: vi.fn(),
      openThread: vi.fn(),
      appendComment: vi.fn(),
      closeThread: vi.fn(),
      reopenThread: vi.fn(),
      listRecipients: vi.fn(async () => []),
      addRecipient: vi.fn(async (threadId: string, recipient) => ({
        id: `rec-${threadId}`,
        threadId,
        ...recipient,
        addedAt: 1,
        removed: false,
      })),
      removeRecipient: vi.fn(),
      admitForDelivery: vi.fn(async (entryId: string, recipients) => {
        const tid = entryId.replace(/^entry-/, "");
        const alias = `TH-${tid.replace(/^t/, "")}`;
        const label = recipients[0]!.label;
        const target =
          [trishaTarget, nelTarget, peetaTarget].find((t) => t.label === label) ?? trishaTarget;
        return {
          entryId,
          entryAlias: `${alias}#1`,
          replayed: false,
          recipients: [{
            snapshotId: `snap-${tid}`,
            recipient: target.recipient,
            label,
            deliveryState: null,
            message: JSON.stringify({
              type: "message-thread",
              source: "file-reader",
              payload: {
                id: alias,
                type: "file",
                seq: 0,
                content: `content ${alias}`,
                at: `${path}:1`,
                reply: `python3 -I lens_thread.py reply ${alias} "<your reply>"`,
                history: `python3 -I lens_thread.py history ${alias}`,
              },
            }),
          }],
        };
      }),
      recordReceipt: vi.fn(async () => undefined),
      getFileOwner: vi.fn(async () => current),
      setFileOwner: vi.fn(async (_p: string, owner: CommentFileOwnerView | null) => {
        current = {
          ...current,
          owner,
          source: owner ? current.storageKind : "none",
          contentHash: current.storageKind === "frontmatter" ? "sha256:updated" : null,
        };
        setStored(current);
        return current;
      }),
      subscribe: vi.fn(() => () => undefined),
    } as unknown as DeliveringCommentsPort;
  });

  const delivery: CommentDelivery = {
    targets: [trishaTarget, nelTarget, peetaTarget],
    projectManagerLinkId: peetaTarget.linkId,
    assigneeLinkId: null,
    unavailableReason: null,
    send: sendSpy as unknown as CommentDelivery["send"],
  };

  const ownership = useFileOwnership({
    port,
    path,
    contentHash: stored.contentHash,
    marks,
    delivery,
    onFrontmatterSaved,
  });

  return (
    <div>
      <FileOwnerChip
        ownership={ownership.ownership}
        targets={delivery.targets}
        pmLinkId={delivery.projectManagerLinkId}
        loading={ownership.loading}
        saving={ownership.saving}
        disabledReason={disabledReason}
        error={ownership.error}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onSelectOwner={(next) => void ownership.setOwner(next)}
      />
      <FileOwnershipBar
        ownership={ownership.ownership}
        ownerTarget={ownership.ownerTarget}
        pmTarget={ownership.pmTarget}
        unsentCount={ownership.unsent.length}
        lastBatchSent={ownership.lastBatchSent}
        batchSending={ownership.batchSending}
        batchError={ownership.batchError}
        ownerError={ownership.error}
        canDeliver={canDeliver(port)}
        onSendBatch={() => void ownership.sendBatch()}
        onSaveLocalForHuman={ownership.saveLocalForHuman}
        onAssignPm={() => void ownership.assignPm()}
        onOpenOwnerPicker={() => setPickerOpen(true)}
      />
    </div>
  );
}

describe("T-660 File Ownership UI", () => {
  it("switches Markdown front-matter owner and batch-sends drafts in one Nexus call", async () => {
    const sendSpy = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m_1",
    }));
    const onFrontmatterSaved = vi.fn();
    const marks = [
      makeDraftMark("t1", "TH-1", "Check table rendering", 1),
      makeDraftMark("t2", "TH-2", "Verify chip punctuation", 2),
    ];
    const view = render(
      <Harness
        path="/repo/close-brief.md"
        initialOwnership={{
          path: "/repo/close-brief.md",
          storageKind: "frontmatter",
          owner: { kind: "agent", id: "trisha", label: "trisha", recipient: trishaTarget.recipient },
          source: "frontmatter",
          projectId: "p1",
          contentHash: "sha256:v1",
        }}
        marks={marks}
        sendSpy={sendSpy}
        onFrontmatterSaved={onFrontmatterSaved}
      />,
    );

    const chip = await screen.findByRole("button", { name: "File owner: @trisha" });
    expect(screen.getByRole("button", { name: "Send 2 comments to @trisha" })).toBeTruthy();

    fireEvent.click(chip);
    const nelOption = await screen.findByRole("menuitemradio", { name: /@nel/ });
    fireEvent.click(nelOption);

    await waitFor(() => expect(screen.getByRole("button", { name: "File owner: @nel" })).toBeTruthy());
    expect(onFrontmatterSaved).toHaveBeenCalledTimes(1);
    const sendBtn = screen.getByRole("button", { name: "Send 2 comments to @nel" });

    await act(async () => {
      fireEvent.click(sendBtn);
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0]![0]).toBe(nelTarget);
    // Rerender with marks cleared (simulating post-send accepted receipts refresh).
    view.rerender(
      <Harness
        path="/repo/close-brief.md"
        initialOwnership={{
          path: "/repo/close-brief.md",
          storageKind: "frontmatter",
          owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
          source: "frontmatter",
          projectId: "p1",
          contentHash: "sha256:updated",
        }}
        marks={[]}
        sendSpy={sendSpy}
        onFrontmatterSaved={onFrontmatterSaved}
      />,
    );
    expect(screen.getByText("Sent 2 comments to @nel")).toBeTruthy();
  });

  it("saves locally for human owner Earl with zero Nexus sends", async () => {
    const sendSpy = vi.fn<CommentDelivery["send"]>();
    const marks = [makeDraftMark("t1", "TH-1", "Personal note", 1)];
    render(
      <Harness
        path="/repo/notes.md"
        initialOwnership={{
          path: "/repo/notes.md",
          storageKind: "frontmatter",
          owner: { kind: "human", id: "earl", label: "Earl", recipient: null },
          source: "frontmatter",
          projectId: "p1",
          contentHash: "sha256:v1",
        }}
        marks={marks}
        sendSpy={sendSpy}
      />,
    );

    await screen.findByRole("button", { name: "File owner: Earl" });
    const saveBtn = screen.getByRole("button", { name: "Save 1 note for Earl" });
    fireEvent.click(saveBtn);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Saved 1 local note")).toBeTruthy();
  });

  it("guards unassigned non-Markdown files with Assign PM and Pick owner controls", async () => {
    const sendSpy = vi.fn<CommentDelivery["send"]>();
    const marks = [
      makeDraftMark("t1", "TH-1", "Check webhook cadence", 1),
      makeDraftMark("t2", "TH-2", "Check token rotation", 2),
    ];
    render(
      <Harness
        path="/repo/imported-spec.pdf"
        initialOwnership={{
          path: "/repo/imported-spec.pdf",
          storageKind: "record",
          owner: null,
          source: "none",
          projectId: "p1",
          contentHash: null,
        }}
        marks={marks}
        sendSpy={sendSpy}
      />,
    );

    await screen.findByRole("button", { name: "File owner: Unassigned" });
    expect(screen.getByText("2 drafts · no owner")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pick owner to send 2 comments" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Assign PM @peeta" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "File owner: @peeta" })).toBeTruthy());
    expect(screen.getByRole("button", { name: "Send 2 comments to @peeta" })).toBeTruthy();
  });

  it("disables the owner chip while dirty editor guard is active", async () => {
    const sendSpy = vi.fn<CommentDelivery["send"]>();
    render(
      <Harness
        path="/repo/close-brief.md"
        initialOwnership={{
          path: "/repo/close-brief.md",
          storageKind: "frontmatter",
          owner: { kind: "agent", id: "trisha", label: "trisha", recipient: trishaTarget.recipient },
          source: "frontmatter",
          projectId: "p1",
          contentHash: "sha256:v1",
        }}
        marks={[]}
        sendSpy={sendSpy}
        disabledReason="Save or discard edits before changing front-matter owner"
      />,
    );

    const chip = await screen.findByRole("button", { name: "File owner: @trisha" });
    expect((chip as HTMLButtonElement).disabled).toBe(true);
  });
});
