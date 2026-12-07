// @vitest-environment jsdom
// T-1073 (absorbs T-1055): comment addressing and routing integration tests.
// Covers:
// - Clearing and retargeting a stuck failed entry (thread UI + FileOwnershipBar)
// - Smart Retry auto-retargeting when a failed frozen agentId was relinked by name
// - Safety guard: accepted entries never offer Clear/Retarget
// - @mentions routing without a project link (both on projectless tasks and
//   alongside linked project recipients)
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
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
import { useCommentThreads } from "./useCommentThreads";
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

describe("T-1073 r2: L4 complete-audience retry & partial retarget, L5 click-time authority, L8 direct receipt loss", () => {
  it("L4: retrying a direct recipient of a mixed or multi-direct audience replays the complete frozen set without digest refusal", async () => {
    const NEON = linkedTarget("neon", "a_neon", "link-neon");
    const TRISHA_DIRECT = directTarget("trisha", "a_trisha_live");
    const NEL_DIRECT = directTarget("nel", "a_nel_live");

    // 1. Mixed [linked neon, direct trisha]: neon accepted, trisha failed.
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const neonRow = await addCommentRecipient(thread.id, identity(NEON));
    const entry = await appendComment(thread.id, { kind: "note", body: "Mixed audience @trisha" });
    const admitted = await admitComment(
      entry.id,
      [{ thread_recipient_id: neonRow.id, label: "neon" }],
      undefined,
      undefined,
      undefined,
      undefined,
      [{ endpoint: { provider_id: "lens.nexus", gateway_url: SOURCE, agent_id: "a_trisha_live", node: null }, label: "trisha" }],
    );
    const neonSnap = admitted.recipients.find((r) => r.label === "neon")!;
    const trishaSnap = admitted.recipients.find((r) => r.label === "trisha")!;
    await recordCommentReceipt(neonSnap.snapshot_id, { state: "accepted_by_bus", provider_id: "lens.nexus", message_id: "m_neon_ok" });
    await recordCommentReceipt(trishaSnap.snapshot_id, { state: "failed", detail: "temporarily unreachable" });

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_trisha_retry_ok",
    }));
    const delivery: CommentDelivery = {
      targets: [NEON],
      rosterTargets: [TRISHA_DIRECT, NEL_DIRECT],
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

    // Click Retry on direct trisha — must replay complete frozen audience [neon, trisha] and send ONLY to trisha.
    fireEvent.click(await screen.findByRole("button", { name: /Send TH-1#1 to trisha again/i }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].direct?.agentId).toBe("a_trisha_live");
    expect(send.mock.calls[0]![1].key).toBe(`lens-comment:${trishaSnap.snapshot_id}`);
    await screen.findByText(/Sent to trisha/i);
    cleanup();

    // 2. Multiple-direct [trisha, nel]: both failed -> retrying trisha replays BOTH direct recipients.
    const entry2 = await appendComment(thread.id, { kind: "note", body: "@trisha @nel check this" });
    const admitted2 = await admitComment(
      entry2.id,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      [
        { endpoint: { provider_id: "lens.nexus", gateway_url: SOURCE, agent_id: "a_trisha_live", node: null }, label: "trisha" },
        { endpoint: { provider_id: "lens.nexus", gateway_url: SOURCE, agent_id: "a_nel_live", node: null }, label: "nel" },
      ],
    );
    const trishaSnap2 = admitted2.recipients.find((r) => r.label === "trisha")!;
    const nelSnap2 = admitted2.recipients.find((r) => r.label === "nel")!;
    await recordCommentReceipt(trishaSnap2.snapshot_id, { state: "failed", detail: "retry me" });
    await recordCommentReceipt(nelSnap2.snapshot_id, { state: "failed", detail: "also failed" });

    send.mockClear();
    render(
      <Bridge>
        <CommentThreads
          subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }}
          delivery={delivery}
          presentation="card"
        />
      </Bridge>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Send TH-1#2 to trisha again/i }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].direct?.agentId).toBe("a_trisha_live");
    expect(send.mock.calls[0]![1].key).toBe(`lens-comment:${trishaSnap2.snapshot_id}`);
    // Nel's failed delivery record & Retry button remain intact!
    expect(screen.getByRole("button", { name: /Send TH-1#2 to nel again/i })).toBeTruthy();
  });

  it("L4: auto-healing one failed linked recipient (A) preserves another failed recipient (B) and its Retry button", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const NEON_NEW = linkedTarget("neon", "a_neon_new", "link-neon-new");
    const BOB = linkedTarget("Bob", "a_bob", "link-bob");

    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    const neonRow = await addCommentRecipient(thread.id, identity(NEON_OLD));
    const bobRow = await addCommentRecipient(thread.id, identity(BOB));
    const entry = await appendComment(thread.id, { kind: "note", body: "Both A and B failed" });
    const admitted = await admitComment(entry.id, [
      { thread_recipient_id: neonRow.id, label: "neon" },
      { thread_recipient_id: bobRow.id, label: "Bob" },
    ]);
    const neonSnap = admitted.recipients.find((r) => r.label === "neon")!;
    const bobSnap = admitted.recipients.find((r) => r.label === "Bob")!;
    await recordCommentReceipt(neonSnap.snapshot_id, { state: "failed", detail: "Not on this Gateway" });
    await recordCommentReceipt(bobSnap.snapshot_id, { state: "failed", detail: "Bob offline" });

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_neon_retargeted",
    }));
    const delivery: CommentDelivery = {
      targets: [NEON_NEW, BOB],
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
    // Bob's failed delivery record and Retry button MUST still exist (not wiped by neon's heal!).
    expect(screen.getByRole("button", { name: /Send TH-1#1 to Bob again/i })).toBeTruthy();
  });

  it("L5: retargetDelivery retains click-time authority across an awaited reset and stops on membership change", async () => {
    const NEON_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const TRISHA = linkedTarget("trisha", "a_trisha", "link-trisha");
    const BOB = linkedTarget("Bob", "a_bob", "link-bob");

    let releaseReset: (() => void) | null = null;
    const resetHeld = new Promise<boolean>((resolve) => {
      releaseReset = () => resolve(true);
    });
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_should_not_send",
    }));
    const subscribers = new Set<(change: { threadId: string | null; subjectKind: string | null; subjectKey: string | null; change: string | null; recipientId?: string | null }) => void>();
    const port: CommentsPort = {
      subjectKey: () => "t-proj",
      listThreads: async () => ({
        threads: [{
          thread: {
            id: "th-1",
            alias: "TH-1",
            subjectAlias: "T-1",
            projectId: "p1",
            title: null,
            state: "open",
            entryCount: 1,
            createdAt: 1,
            closedAt: null,
          },
          entries: [{
            id: "e-1",
            alias: "TH-1#1",
            number: 1,
            threadId: "th-1",
            author: { kind: "user", label: "Earl" },
            provenance: "local",
            body: "held retarget",
            createdAt: 1,
            delivery: [{
              snapshotId: "snap-1",
              threadRecipientId: "tr-old",
              recipientLabel: "neon",
              targetId: "a_neon_old",
              recipient: NEON_OLD.recipient,
              state: "failed",
              detail: "Not on this Gateway",
              messageId: null,
            }],
          }],
          olderEntries: null,
        }],
        olderThreads: null,
      }),
      listEntries: async () => ({
        threadId: "th-1",
        entries: [{
          id: "e-1",
          alias: "TH-1#1",
          number: 1,
          threadId: "th-1",
          author: { kind: "user", label: "Earl" },
          provenance: "local",
          body: "held retarget",
          createdAt: 1,
          delivery: [{
            snapshotId: "snap-1",
            threadRecipientId: "tr-old",
            recipientLabel: "neon",
            targetId: "a_neon_old",
            recipient: NEON_OLD.recipient,
            state: "failed",
            detail: "Not on this Gateway",
            messageId: null,
          }],
        }],
        olderEntries: null,
      }),
      openThread: async () => { throw new Error("unused"); },
      appendComment: async () => { throw new Error("unused"); },
      closeThread: async () => { throw new Error("unused"); },
      reopenThread: async () => { throw new Error("unused"); },
      listRecipients: async () => [{ id: "tr-old", ...NEON_OLD.recipient, label: "neon", removed: false }],
      listRecipientContext: async () => ({
        recipients: [{ id: "tr-old", ...NEON_OLD.recipient, label: "neon", removed: false }],
        repliers: [],
      }),
      addRecipient: async (_t, r) => ({ id: "tr-trisha", ...r, label: "trisha", removed: false }),
      removeRecipient: async () => { throw new Error("unused"); },
      admitForDelivery: vi.fn(async () => { throw new Error("must not admit after membership change"); }),
      recordReceipt: async () => undefined,
      resetDelivery: () => resetHeld,
      subscribe: (listener) => {
        subscribers.add(listener);
        return () => { subscribers.delete(listener); };
      },
    };
    const delivery: CommentDelivery = {
      targets: [TRISHA, BOB],
      projectManagerLinkId: null,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    const { result } = renderHook(() =>
      useCommentThreads(port, { kind: "task", taskId: "t-proj", alias: "T-1", title: "Task" }),
    );
    await waitFor(() => expect(result.current.state.threads[0]?.membershipKnown).toBe(true));

    let retargetPromise!: Promise<{ ok: boolean; error?: { message: string } }>;
    act(() => {
      retargetPromise = result.current.retargetDelivery("th-1", "e-1", TRISHA, delivery);
    });

    // While resetDelivery is held, an external membership change occurs on th-1.
    act(() => {
      for (const listener of subscribers) {
        listener({ threadId: "th-1", subjectKind: "task", subjectKey: "t-proj", change: "recipient_added", recipientId: "tr-bob" });
      }
      releaseReset?.();
    });

    const outcome = await retargetPromise;
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.message).toMatch(/changed/i);
    expect(send).not.toHaveBeenCalled();
    expect(port.admitForDelivery).not.toHaveBeenCalled();
  });

  it("L8: direct recipient in multi-send preserves Receipt unavailable, messageId, and original key when recordReceipt fails", async () => {
    const NEON = linkedTarget("neon", "a_neon", "link-neon");
    const TRISHA_DIRECT = directTarget("trisha", "a_trisha_live");
    const send = vi.fn<CommentDelivery["send"]>(async (target) => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: target.direct ? "m_direct_accepted_lost_receipt" : "m_neon_ok",
    }));
    const delivery: CommentDelivery = {
      targets: [NEON],
      rosterTargets: [TRISHA_DIRECT],
      projectManagerLinkId: NEON.linkId,
      assigneeLinkId: null,
      unavailableReason: null,
      send,
    };

    // Fail comments.receipt_record ONCE for the direct trisha snapshot.
    const prevInvoke = window.lensElectron!.invoke;
    let trishaSnapId = "";
    let failDirectReceipt = true;
    window.lensElectron!.invoke = (async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
      if (command === "comments.entry_admit") {
        const res = await prevInvoke<{ recipients: Array<{ snapshot_id: string; label: string }> }>(command, args);
        trishaSnapId = res.recipients.find((r) => r.label === "trisha")?.snapshot_id ?? "";
        return res as unknown as T;
      }
      if (
        failDirectReceipt &&
        command === "comments.receipt_record" &&
        (args as { entry_recipient_id?: string } | undefined)?.entry_recipient_id === trishaSnapId
      ) {
        failDirectReceipt = false;
        throw new Error("sqlite busy writing receipt");
      }
      return prevInvoke<T>(command, args);
    }) as typeof prevInvoke;

    try {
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
      typeText(field, "check @tri");
      fireEvent.keyDown(field, { key: "Enter" });
      fireEvent.click(await screen.findByRole("button", { name: /Send to neon and trisha/i }));

      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      const firstDirectKey = send.mock.calls.find(([target]) => target.direct)?.[1].key;
      expect(firstDirectKey).toBeTruthy();

      // Direct recipient trisha MUST surface "Receipt unavailable" + its exact provider messageId (NOT dropped!).
      await screen.findByText(/Receipt unavailable/i);
      fireEvent.click(screen.getByRole("button", { name: /Details/i }));
      await screen.findByText(/m_direct_accepted_lost_receipt/i);

      // Retrying direct recipient trisha replays with the original idempotency key.
      fireEvent.click(screen.getByRole("button", { name: /Send .* to trisha again/i }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
      const retryDirectKey = send.mock.calls[2]?.[1].key;
      expect(retryDirectKey).toBe(firstDirectKey);
    } finally {
      window.lensElectron!.invoke = prevInvoke;
    }
  });

  it("L4 r3: linked singleton Retry in a mixed reordered audience [D, A2] selects A2 (never D) for both accepted and failed D", async () => {
    for (const directState of ["accepted_by_bus", "failed"] as const) {
      const A2 = linkedTarget("neon", "a_neon_new", "link-neon-new");
      const D_DIRECT = directTarget("trisha", "a_trisha_direct");
      const send = vi.fn<CommentDelivery["send"]>(async () => ({
        status: "accepted",
        providerId: "lens.nexus",
        messageId: `m_a2_ok_${directState}`,
      }));
      const recordReceipt = vi.fn<NonNullable<CommentsPort["recordReceipt"]>>(async () => undefined);
      const admitForDelivery = vi.fn<NonNullable<CommentsPort["admitForDelivery"]>>(async () => ({
        entryId: "e-1",
        entryAlias: "TH-1#1",
        replayed: true,
        // Exact backend _snapshots ORDER BY admitted_at, rowid order after partial retarget:
        // surviving direct sibling D precedes newly retargeted linked recipient A2!
        recipients: [
          {
            snapshotId: "snap-direct-D",
            recipient: D_DIRECT.recipient,
            label: "trisha",
            deliveryState: directState,
            message: "msg-D",
          },
          {
            snapshotId: "snap-linked-A2",
            recipient: A2.recipient,
            label: "neon",
            deliveryState: "failed",
            message: "msg-A2",
          },
        ],
      }));

      const port: CommentsPort = {
        subjectKey: () => "t-proj",
        listThreads: async () => ({
          threads: [{
            thread: {
              id: "th-1",
              alias: "TH-1",
              subjectAlias: "T-1",
              projectId: "p1",
              title: null,
              state: "open",
              entryCount: 1,
              createdAt: 1,
              closedAt: null,
            },
            entries: [{
              id: "e-1",
              alias: "TH-1#1",
              number: 1,
              threadId: "th-1",
              author: { kind: "user", label: "Earl" },
              provenance: "local",
              body: "mixed reordered audience",
              createdAt: 1,
              delivery: [
                {
                  snapshotId: "snap-direct-D",
                  threadRecipientId: null,
                  recipientLabel: "trisha",
                  targetId: D_DIRECT.recipient.targetId,
                  recipient: D_DIRECT.recipient,
                  state: directState,
                  detail: directState === "accepted_by_bus" ? "" : "direct offline",
                  messageId: directState === "accepted_by_bus" ? "m_d_accepted" : null,
                },
                {
                  snapshotId: "snap-linked-A2",
                  threadRecipientId: "tr-a2",
                  recipientLabel: "neon",
                  targetId: A2.recipient.targetId,
                  recipient: A2.recipient,
                  state: "failed",
                  detail: "temporary error",
                  messageId: null,
                },
              ],
            }],
            olderEntries: null,
          }],
          olderThreads: null,
        }),
        listEntries: async () => ({ threadId: "th-1", entries: [], olderEntries: null }),
        openThread: async () => { throw new Error("unused"); },
        appendComment: async () => { throw new Error("unused"); },
        closeThread: async () => { throw new Error("unused"); },
        reopenThread: async () => { throw new Error("unused"); },
        listRecipients: async () => [{ id: "tr-a2", ...A2.recipient, label: "neon", removed: false }],
        listRecipientContext: async () => ({
          recipients: [{ id: "tr-a2", ...A2.recipient, label: "neon", removed: false }],
          repliers: [],
        }),
        addRecipient: async () => { throw new Error("must not add"); },
        removeRecipient: async () => { throw new Error("must not remove"); },
        admitForDelivery,
        recordReceipt,
        subscribe: () => () => {},
      };
      const delivery: CommentDelivery = {
        targets: [A2],
        rosterTargets: [D_DIRECT],
        projectManagerLinkId: null,
        assigneeLinkId: null,
        unavailableReason: null,
        send,
      };

      const { result, unmount } = renderHook(() =>
        useCommentThreads(port, { kind: "task", taskId: "t-proj", alias: "T-1", title: "Task" }),
      );
      await waitFor(() => expect(result.current.state.threads[0]?.membershipKnown).toBe(true));

      const outcome = await result.current.deliver(
        "th-1",
        "e-1",
        {
          kind: "retry",
          threadRecipientId: "tr-a2",
          snapshotId: "snap-linked-A2",
          label: "neon",
          displayLabel: "neon",
        },
        delivery,
      );

      expect(outcome).toEqual({ ok: true, state: "accepted_by_bus" });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0].recipient).toEqual(A2.recipient);
      expect(send.mock.calls[0]![1]).toEqual({ text: "msg-A2", key: "lens-comment:snap-linked-A2" });
      expect(recordReceipt).toHaveBeenCalledTimes(1);
      expect(recordReceipt.mock.calls[0]![0]).toBe("snap-linked-A2");
      expect(recordReceipt.mock.calls[0]![1]).toMatchObject({
        state: "accepted_by_bus",
        messageId: `m_a2_ok_${directState}`,
      });
      unmount();
    }
  });

  it("L5 r3: admitted Retry auto-heal captures click-time membership witness before await, stops on change or A->B->A re-add, and passes expectedMembership when unchanged", async () => {
    const A_OLD = linkedTarget("neon", "a_neon_old", "link-neon-old");
    const A2 = linkedTarget("neon", "a_neon_new", "link-neon-new");
    const BOB = linkedTarget("Bob", "a_bob", "link-bob");

    for (const mode of ["changed", "remove-readd", "unchanged"] as const) {
      let releaseAdmit: (() => void) | null = null;
      const admitGate = new Promise<void>((resolve) => {
        releaseAdmit = resolve;
      });
      let currentRecipients = [{ id: "tr-a-old", ...A_OLD.recipient, label: "neon", removed: false }];
      const subscribers = new Set<(change: { threadId: string | null; subjectKind: string | null; subjectKey: string | null; change: string | null; recipientId?: string | null }) => void>();
      const addRecipient = vi.fn<CommentsPort["addRecipient"]>(async (_t, r) => ({
        id: "tr-a2",
        ...r,
        label: "neon",
        removed: false,
      }));
      const retargetRecipient = vi.fn<NonNullable<CommentsPort["retargetRecipient"]>>(async () => ({
        entryId: "e-1",
        entryAlias: "TH-1#1",
        replacedSnapshotId: "snap-a-old",
        recipient: {
          snapshotId: "snap-a2",
          recipient: A2.recipient,
          label: "neon",
          deliveryState: null,
          message: "msg-a2",
        },
      }));
      const send = vi.fn<CommentDelivery["send"]>(async () => ({
        status: "accepted",
        providerId: "lens.nexus",
        messageId: "m_a2_healed",
      }));

      const port: CommentsPort = {
        subjectKey: () => "t-proj",
        listThreads: async () => ({
          threads: [{
            thread: {
              id: "th-1",
              alias: "TH-1",
              subjectAlias: "T-1",
              projectId: "p1",
              title: null,
              state: "open",
              entryCount: 1,
              createdAt: 1,
              closedAt: null,
            },
            entries: [{
              id: "e-1",
              alias: "TH-1#1",
              number: 1,
              threadId: "th-1",
              author: { kind: "user", label: "Earl" },
              provenance: "local",
              body: "auto-heal membership witness",
              createdAt: 1,
              delivery: [{
                snapshotId: "snap-a-old",
                threadRecipientId: "tr-a-old",
                recipientLabel: "neon",
                targetId: A_OLD.recipient.targetId,
                recipient: A_OLD.recipient,
                state: "failed",
                detail: "Not on this Gateway",
                messageId: null,
              }],
            }],
            olderEntries: null,
          }],
          olderThreads: null,
        }),
        listEntries: async () => ({ threadId: "th-1", entries: [], olderEntries: null }),
        openThread: async () => { throw new Error("unused"); },
        appendComment: async () => { throw new Error("unused"); },
        closeThread: async () => { throw new Error("unused"); },
        reopenThread: async () => { throw new Error("unused"); },
        listRecipients: async () => currentRecipients,
        listRecipientContext: async () => ({ recipients: currentRecipients, repliers: [] }),
        addRecipient,
        removeRecipient: async () => { throw new Error("unused"); },
        admitForDelivery: async () => {
          await admitGate;
          return {
            entryId: "e-1",
            entryAlias: "TH-1#1",
            replayed: true,
            recipients: [{
              snapshotId: "snap-a-old",
              recipient: A_OLD.recipient,
              label: "neon",
              deliveryState: "failed",
              message: "msg-a-old",
            }],
          };
        },
        retargetRecipient,
        recordReceipt: async () => undefined,
        subscribe: (listener) => {
          subscribers.add(listener);
          return () => { subscribers.delete(listener); };
        },
      };
      const delivery: CommentDelivery = {
        targets: [A2, BOB],
        projectManagerLinkId: null,
        assigneeLinkId: null,
        unavailableReason: null,
        send,
      };

      const { result, unmount } = renderHook(() =>
        useCommentThreads(port, { kind: "task", taskId: "t-proj", alias: "T-1", title: "Task" }),
      );
      await waitFor(() => expect(result.current.state.threads[0]?.membershipKnown).toBe(true));

      let deliverPromise!: Promise<{ ok: boolean; state?: string; error?: { message: string } }>;
      act(() => {
        deliverPromise = result.current.deliver(
          "th-1",
          "e-1",
          {
            kind: "retry",
            threadRecipientId: "tr-a-old",
            snapshotId: "snap-a-old",
            label: "neon",
            displayLabel: "neon",
          },
          delivery,
        );
      });

      act(() => {
        if (mode === "changed") {
          currentRecipients = [{ id: "tr-bob", ...BOB.recipient, label: "Bob", removed: false }];
          for (const listener of subscribers) {
            listener({ threadId: "th-1", subjectKind: "task", subjectKey: "t-proj", change: "recipient_added", recipientId: "tr-bob" });
          }
        } else if (mode === "remove-readd") {
          // A -> B -> A while admission replay is held: removed row + re-added row.
          currentRecipients = [
            { id: "tr-a-old", ...A_OLD.recipient, label: "neon", removed: true },
            { id: "tr-bob", ...BOB.recipient, label: "Bob", removed: true },
            { id: "tr-a-readded", ...A_OLD.recipient, label: "neon", removed: false },
          ];
          for (const listener of subscribers) {
            listener({ threadId: "th-1", subjectKind: "task", subjectKey: "t-proj", change: "recipient_removed", recipientId: "tr-a-old" });
            listener({ threadId: "th-1", subjectKind: "task", subjectKey: "t-proj", change: "recipient_added", recipientId: "tr-bob" });
            listener({ threadId: "th-1", subjectKind: "task", subjectKey: "t-proj", change: "recipient_added", recipientId: "tr-a-readded" });
          }
        }
        releaseAdmit?.();
      });

      const outcome = await deliverPromise;
      if (mode === "unchanged") {
        expect(outcome).toEqual({ ok: true, state: "accepted_by_bus" });
        expect(addRecipient).toHaveBeenCalledTimes(1);
        expect(addRecipient.mock.calls[0]![2]).toMatchObject({
          expectedMembership: { active: ["tr-a-old"], removed: [] },
          expectedLinks: [{ linkId: A2.linkId, recipient: A2.recipient }],
        });
        expect(retargetRecipient).toHaveBeenCalledTimes(1);
        expect(retargetRecipient.mock.calls[0]![2]).toMatchObject({
          recipient: { threadRecipientId: "tr-a2", label: "neon" },
          expectedMembership: { active: ["tr-a-old", "tr-a2"], removed: [] },
          expectedLinks: [{ linkId: A2.linkId, recipient: A2.recipient }],
        });
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0]![0].recipient).toEqual(A2.recipient);
      } else {
        expect(outcome.ok).toBe(false);
        expect(outcome.error?.message).toMatch(/changed/i);
        expect(addRecipient).not.toHaveBeenCalled();
        expect(retargetRecipient).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
      unmount();
    }
  });
});
