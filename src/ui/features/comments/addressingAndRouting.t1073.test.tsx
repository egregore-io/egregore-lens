// @vitest-environment jsdom
// T-1073 (absorbs T-1055): comment addressing and routing integration tests.
// Covers:
// - Clearing and retargeting a stuck failed entry (thread UI + FileOwnershipBar)
// - Smart Retry auto-retargeting when a failed frozen agentId was relinked by name
// - Safety guard: accepted entries never offer Clear/Retarget
// - @mentions routing without a project link (both on projectless tasks and
//   alongside linked project recipients)
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  admitComment,
  appendComment,
  openCommentThread,
  recordCommentReceipt,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import {
  directAgentRecipient,
  type CommentFileOwnershipView,
  type CommentsPort,
} from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";
import { FileOwnershipBar } from "./FileOwnershipBar";
import { useFileOwnership } from "./useFileOwnership";
import type { FileCommentMark } from "./useFileComments";

const backend = createFakeActionItemsBackend();
const SOURCE = "http://127.0.0.1:4100";

function linkedTarget(name: string, targetId = `a_${name}`, linkId = `link-${name}`): CommentDeliveryTarget {
  return {
    linkId,
    label: name,
    state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId },
  };
}

function directTarget(name: string, agentId = `a_${name}`): CommentDeliveryTarget {
  const direct = { providerId: "lens.nexus", gatewayUrl: SOURCE, agentId, node: null };
  const recipient = directAgentRecipient(direct);
  return {
    linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
    label: name,
    state: "online",
    direct,
    unlinked: true,
    recipient,
  };
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function typeText(field: HTMLTextAreaElement, value: string) {
  fireEvent.change(field, { target: { value } });
  field.setSelectionRange(value.length, value.length);
}

beforeEach(() => {
  backend.reset();
  backend.install();
  backend.table.set("t-proj", {
    id: "t-proj", title: "Project task", status: "in_progress", egregoreProjectId: "p1", ref: "T-1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
  backend.table.set("t-noproj", {
    id: "t-noproj", title: "Projectless task", status: "in_progress", egregoreProjectId: "", ref: "T-1054", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
  installLensRuntime(
    createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
    }),
  );
});

afterEach(() => {
  backend.comments.reset();
  cleanup();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
});

describe("T-1073: stuck entry clear, retarget, and live relink retry", () => {
  it("clears a stuck failed entry back to a clean unsent draft", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const TRISHA = linkedTarget("trisha", "a_trisha", "link-trisha");
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const entry = await appendComment(thread.id, { kind: "note", body: "Section addressed pointers?" });
    const row = await addCommentRecipient(thread.id, identity(NEON_OLD));
    const admitted = await admitComment(entry.id, [{ thread_recipient_id: row.id, label: "neon" }]);
    await recordCommentReceipt(admitted.recipients[0]!.snapshot_id, {
      state: "failed",
      detail: "Not on this Gateway",
    });

    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_1" }));
    const delivery: CommentDelivery = {
      targets: [TRISHA],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    const clearBtn = await screen.findByRole("button", { name: /Clear stuck delivery for TH-1#1/i });
    fireEvent.click(clearBtn);
    await screen.findByText(/Not sent/i);
    expect(screen.queryByRole("button", { name: /Clear stuck delivery for TH-1#1/i })).toBeNull();
  });

  it("retargets a stuck failed entry to another live agent and delivers it", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const TRISHA = linkedTarget("trisha", "a_trisha", "link-trisha");
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const entry = await appendComment(thread.id, { kind: "note", body: "Please check this" });
    const row = await addCommentRecipient(thread.id, identity(NEON_OLD));
    const admitted = await admitComment(entry.id, [{ thread_recipient_id: row.id, label: "neon" }]);
    await recordCommentReceipt(admitted.recipients[0]!.snapshot_id, {
      state: "failed",
      detail: "Not on this Gateway",
    });

    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_retarget" }));
    const delivery: CommentDelivery = {
      targets: [TRISHA],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Retarget TH-1#1/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Send to trisha/i }));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].recipient.targetId).toBe("a_trisha");
    await screen.findByText(/Sent to trisha/i);
    // Accepted entries never show Clear/Retarget.
    expect(screen.queryByRole("button", { name: /Retarget TH-1#1/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Clear stuck delivery for TH-1#1/i })).toBeNull();
  });

  it("auto-heals Retry on a failed entry when the same agent was relinked under a new agentId", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const NEON_NEW = linkedTarget("neon", "a_neon_new", "link-neon-new");
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const entry = await appendComment(thread.id, { kind: "note", body: "Retrying after relink" });
    const row = await addCommentRecipient(thread.id, identity(NEON_OLD));
    const admitted = await admitComment(entry.id, [{ thread_recipient_id: row.id, label: "neon" }]);
    await recordCommentReceipt(admitted.recipients[0]!.snapshot_id, {
      state: "failed",
      detail: "Not on this Gateway",
    });

    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_healed" }));
    const delivery: CommentDelivery = {
      targets: [NEON_NEW],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Send TH-1#1 to neon again/i }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].recipient.targetId).toBe("a_neon_new");
    await screen.findByText(/Sent to neon/i);
  });

  it("FileOwnershipBar offers Retarget & send and Clear for a failed stuck comment targeting a retired agentId", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const NEON_NEW = linkedTarget("neon", "a_neon_new", "link-neon-new");
    const resetDelivery = vi.fn<(entryId: string) => Promise<boolean>>(async () => true);
    let cleared = false;
    const makeItem = (): FileCommentMark => ({
      thread: {
        id: "th-396",
        alias: "TH-396",
        subjectAlias: null,
        projectId: "p1",
        title: null,
        state: "open",
        entryCount: 1,
        createdAt: 10,
        closedAt: null,
        location: { path: "/repo/prior-art.md", startLine: 11, endLine: 11, block: "list_item", anchor: "item", state: "placed", placedStartLine: 11, placedEndLine: 11, changeAlias: null },
      },
      latest: {
        id: "e-1",
        alias: "TH-396#1",
        number: 1,
        threadId: "th-396",
        author: { kind: "user", label: "Earl" },
        provenance: "local",
        body: "what do you mean?",
        createdAt: 10,
        delivery: cleared
          ? []
          : [
              {
                snapshotId: "snap-dead",
                threadRecipientId: "tr-dead",
                recipientLabel: "neon",
                targetId: "a_neon_old",
                recipient: NEON_OLD.recipient,
                state: "failed",
                detail: "Not on this Gateway",
                messageId: null,
              },
            ],
      },
    });
    const ownership: CommentFileOwnershipView = {
      path: "/repo/prior-art.md",
      storageKind: "record",
      owner: { kind: "agent", id: "neon", label: "neon", recipient: NEON_OLD.recipient },
      source: "record",
      projectId: "p1",
    };
    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_batch_1" }));
    const delivery: CommentDelivery = {
      targets: [NEON_NEW],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };
    const port: CommentsPort = {
      subjectKey: (s) => (s.kind === "file" ? s.path : ""),
      listThreads: async () => ({ threads: [], olderThreads: null }),
      listEntries: async (id) => ({ threadId: id, entries: [], olderEntries: null }),
      openThread: async () => { throw new Error("unused"); },
      appendComment: async () => { throw new Error("unused"); },
      closeThread: async () => { throw new Error("unused"); },
      reopenThread: async () => { throw new Error("unused"); },
      listRecipients: async () => [],
      listRecipientContext: async () => ({ recipients: [], repliers: [] }),
      addRecipient: async (_t, r) => ({ id: "tr-new", ...r, label: "neon", removed: false }),
      removeRecipient: async () => { throw new Error("unused"); },
      admitForDelivery: async (entryId) => ({
        entryId,
        entryAlias: "TH-396#1",
        replayed: false,
        recipients: [
          {
            snapshotId: "snap-live",
            recipient: NEON_NEW.recipient,
            label: "neon",
            deliveryState: null,
            message: '{"type":"message-thread","source":"file","payload":{"id":"TH-396","type":"file","seq":0,"content":"what do you mean?"}}',
          },
        ],
      }),
      recordReceipt: async () => undefined,
      resetDelivery: async (id) => {
        cleared = true;
        return resetDelivery(id);
      },
      getFileOwner: async () => ownership,
      setFileOwner: async () => ownership,
      listFileUnsent: async () => {
        const mark = makeItem();
        return [{ thread: mark.thread, entry: mark.latest! }];
      },
      prepareDeliveryBatch: async (args) => ({
        replayed: false,
        batch: {
          id: "batch-1",
          path: args.path,
          idempotencyKey: "lens-comment:snap-live",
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
        },
      }),
      recordBatchReceipt: async (batchId) => ({
        id: batchId,
        path: "/repo/prior-art.md",
        idempotencyKey: "lens-comment:snap-live",
        recipient: NEON_NEW.recipient,
        recipientLabel: "neon",
        messageBody: "msg",
        state: "accepted_by_bus",
        providerId: "lens.nexus",
        messageId: "m_batch_1",
        detail: "",
        members: [],
        createdAt: 1,
        updatedAt: 2,
      }),
      subscribe: () => () => undefined,
    };

    const initialMarks = [makeItem()];
    function BarHarness() {
      const ctrl = useFileOwnership({
        port,
        path: "/repo/prior-art.md",
        marks: initialMarks,
        delivery,
      });
      return (
        <FileOwnershipBar
          ownership={ctrl.ownership}
          ownerTarget={ctrl.ownerTarget}
          pmTarget={ctrl.pmTarget}
          targets={delivery.targets}
          unsentCount={ctrl.unsent.length}
          freshCount={ctrl.freshCount}
          retryCount={ctrl.retryCount}
          otherOwnerCount={ctrl.otherOwnerCount}
          retargetableOtherCount={ctrl.retargetableOtherCount}
          lastBatchSent={ctrl.lastBatchSent}
          batchSending={ctrl.batchSending}
          batchError={ctrl.batchError}
          ownerError={ctrl.error}
          canDeliver
          onSendBatch={() => void ctrl.sendBatch()}
          onRetargetAndSendBatch={() => void ctrl.retargetAndSendBatch()}
          onClearStuck={() => void ctrl.clearStuckBatch()}
          onSaveLocalForHuman={ctrl.saveLocalForHuman}
          onAssignPm={() => void ctrl.assignPm()}
          onOpenOwnerPicker={() => undefined}
        />
      );
    }

    render(<BarHarness />);
    const retargetBtn = await screen.findByRole("button", { name: "Retarget & send 1 comment to @neon" });
    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();
    fireEvent.click(retargetBtn);
    await waitFor(() => expect(resetDelivery).toHaveBeenCalledWith("e-1"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].recipient.targetId).toBe("a_neon_new");
  });
});

describe("T-1073 / T-1055: @mentions route without a project link", () => {
  it("routes an @mention on a projectless task directly to that live agent", async () => {
    const TRISHA_DIRECT = directTarget("trisha", "a_trisha_live");
    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_direct_1" }));
    const delivery: CommentDelivery = {
      targets: [],
      rosterTargets: [TRISHA_DIRECT],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-noproj", alias: "T-1054", title: "Projectless task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Start a comment thread/i });
    typeText(field, "@tri");
    fireEvent.keyDown(field, { key: "Enter" });
    typeText(field, "@trisha why does this need me?");
    const sendBtn = await screen.findByRole("button", { name: "Send to trisha" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].direct?.agentId).toBe("a_trisha_live");
    await screen.findByText(/Sent to trisha/i);
  });

  it("routes an @mention of an unlinked agent alongside a linked project recipient in one send", async () => {
    const BOB_LINKED = linkedTarget("bob", "a_bob", "link-bob");
    const TRISHA_DIRECT = directTarget("trisha", "a_trisha_unlinked");
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Opening note" });
    await addCommentRecipient(thread.id, identity(BOB_LINKED));

    let sendSeq = 0;
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: `m_${++sendSeq}`,
    }));
    const delivery: CommentDelivery = {
      targets: [BOB_LINKED],
      rosterTargets: [TRISHA_DIRECT],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    await screen.findByRole("button", { name: "Send to bob" });
    typeText(field, "looping in @tri");
    fireEvent.keyDown(field, { key: "Enter" });
    const sendBtn = await screen.findByRole("button", { name: "Send to bob and trisha" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const sentAgentIds = send.mock.calls.map((call) => call[0].direct?.agentId ?? call[0].recipient.targetId);
    expect(sentAgentIds).toContain("a_bob");
    expect(sentAgentIds).toContain("a_trisha_unlinked");
  });

  it("T-978: dedupes a stale unavailable identity alongside a live identity of the same name into one @neon chip", async () => {
    const NEON_STALE: CommentDeliveryTarget = {
      ...linkedTarget("neon", "a_neon_old", "link-neon-old"),
      state: "unavailable",
    };
    const NEON_LIVE: CommentDeliveryTarget = {
      ...linkedTarget("neon", "a_neon_live", "link-neon-live"),
      state: "online",
    };
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Opening note" });
    await addCommentRecipient(thread.id, identity(NEON_LIVE));

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_neon_1",
    }));
    const delivery: CommentDelivery = {
      targets: [NEON_STALE, NEON_LIVE],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    await screen.findByRole("button", { name: "Send to neon" });
    typeText(field, "this is just a test @ne");
    const listbox = await screen.findByRole("listbox", { name: "Mention an agent" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(field, { key: "Enter" });

    const mentionsGroup = screen.getByRole("group", { name: "Mentions" });
    const chips = mentionsGroup.querySelectorAll(".lens-comments-mention-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.getAttribute("data-notified")).toBe("true");
    expect(screen.queryByText(/Not in Send to/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Send to neon" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].recipient.targetId).toBe("a_neon_live");
  });

  it("T-978: suppresses shadowed roster copies and duplicate cross-project links for @neon", async () => {
    const NEON_DIRECT = directTarget("neon", "a_neon_live");
    const NEON_SHADOWED: CommentDeliveryTarget = {
      ...linkedTarget("neon", "a_neon_live", "link-neon-p1"),
      shadowedByRoster: true,
      state: "online",
    };
    const NEON_OTHER_PROJECT: CommentDeliveryTarget = {
      linkId: "link-neon-p2",
      label: "neon",
      state: "online",
      recipient: { projectId: "p2", kind: "nexus-agent", source: SOURCE, targetId: "a_neon_live" },
    };

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_neon_direct",
    }));
    const delivery: CommentDelivery = {
      targets: [NEON_DIRECT, NEON_SHADOWED, NEON_OTHER_PROJECT],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="full"
        />
      </Bridge>,
    );

    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    typeText(field, "this is just a test @ne");
    const listbox = await screen.findByRole("listbox", { name: "Mention an agent" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(field, { key: "Enter" });

    const mentionsGroup = screen.getByRole("group", { name: "Mentions" });
    const chips = mentionsGroup.querySelectorAll(".lens-comments-mention-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]!.getAttribute("data-notified")).toBe("true");
    expect(screen.queryByText(/Not in Send to/i)).toBeNull();
  });
});
