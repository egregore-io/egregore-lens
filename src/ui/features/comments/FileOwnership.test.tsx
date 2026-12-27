// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useToasts } from "@/stores/toasts";
import { useMemo, useState } from "react";
import { mentionTargetsOf } from "./recipientDecision";
import { fileOwnerRecipient } from "@/ports/comments/CommentsPort";
import type {
  CommentDelivery,
  CommentDeliveryTarget,
} from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentAddressInput,
  CommentFileOwnershipView,
  CommentFileOwnerView,
  CommentFileUnsentItemView,
  DeliveringCommentsPort,
} from "@/ports/comments/CommentsPort";
import type { FileCommentMark } from "./useFileComments";
import { FileOwnerChip } from "./FileOwnerChip";
import { FileOwnershipBar } from "./FileOwnershipBar";
import { CommentDeliveryNote } from "./CommentThreadParts";
import {
  AUTO_PICK_OWNER_ENABLED,
  matchAutoPickCandidateStrict,
  resolveAutoPickTarget,
  resolveOwnerTarget,
  useFileOwnership,
  type FileOwnerAutoPickCandidate,
  type FileOwnershipController,
} from "./useFileOwnership";
import { canSend, resolveCommentRecipients } from "./sendComment";

/** Who a comment with `text` would go to through this delivery now (labels, owner first). */
const recipientsOf = (delivery: CommentDelivery | null, text = "") =>
  resolveCommentRecipients(delivery, text).recipients.map(({ target }) => target.linkId);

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
  linkId: "link-pilot",
  label: "pilot",
  recipient: {
    projectId: "proj-1",
    kind: "nexus_agent",
    source: "http://127.0.0.1:8788",
    targetId: "a_pilot",
  },
  state: "online",
};

it("an owner with an exact identity resolves to that identity only, never to a namesake (relinked, relaunched, other Gateway)", () => {
  const owner: CommentFileOwnerView = {
    kind: "agent",
    id: "nel",
    label: "nel",
    recipient: nelTarget.recipient,
  };
  expect(resolveOwnerTarget(owner, [nelTarget, designerTarget])).toBe(nelTarget);
  const relinkedSameScope: CommentDeliveryTarget = {
    ...nelTarget,
    linkId: "link-nel-relinked",
    recipient: { ...nelTarget.recipient, targetId: "a_nel_relaunched" },
  };
  expect(resolveOwnerTarget(owner, [relinkedSameScope, designerTarget])).toBeNull();
  const endpoint = { providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:4100", agentId: "a_observer", node: null };
  const directOwner: CommentFileOwnerView = { kind: "agent", id: "Observer", label: "Observer", direct: endpoint } as CommentFileOwnerView;
  const relaunched = { ...endpoint, agentId: "a_observer_2" };
  const namesake: CommentDeliveryTarget = {
    linkId: "direct-observer-2", label: "Observer", state: "online", direct: relaunched, recipient: fileOwnerRecipient(relaunched),
  };
  expect(resolveOwnerTarget(directOwner, [namesake])).toBeNull();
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
      author: { kind: "user", label: "Operator" },
      provenance: "local",
      body,
      createdAt,
      delivery: [],
    },
  };
}

const DEFAULT_TARGETS: readonly CommentDeliveryTarget[] = [nelTarget, designerTarget];

const envelopeText = (entryId: string, label: string) =>
  JSON.stringify({ type: "message-thread", payload: { entry: entryId, to: label, at: "/repo/plan.md, line 4" } });

function Harness({
  initialOwnership,
  marks,
  listedUnsent,
  targets = DEFAULT_TARGETS,
  allowHandleOnlyOwnerResolution = true,
  autoPickCandidates,
  send,
  onOwnerDelivery,
  onOwnership,
  readOwner,
  hideChip = false,
  onPort,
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
  onPort?: (port: DeliveringCommentsPort) => void;
}) {
  const [open, setOpen] = useState(false);
  const [liveMarks, setLiveMarks] = useState<FileCommentMark[]>(marks);
  const [port] = useState<DeliveringCommentsPort>(() => {
    let current = initialOwnership;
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
      addRecipient: vi.fn(),
      removeRecipient: vi.fn(),
      // Who each comment went to, and its message: the comment's envelope text.
      addressEntry: vi.fn(async (entryId: string, recipients: readonly CommentAddressInput[]) => {
        setLiveMarks((prev) => prev.map((m): FileCommentMark => m.latest?.id === entryId
          ? {
              ...m,
              latest: {
                ...m.latest,
                delivery: recipients.map((asked, index) => ({
                  snapshotId: `snap-${entryId}-${index}`,
                  threadRecipientId: null,
                  recipientLabel: asked.label,
                  targetId: asked.recipient.targetId,
                  recipient: asked.recipient,
                  state: null,
                  detail: "",
                  messageId: null,
                })),
              },
            }
          : m));
        return {
          entryId,
          entryAlias: `${entryId}#1`,
          recipients: recipients.map((asked, index) => ({
            snapshotId: `snap-${entryId}-${index}`,
            recipient: asked.recipient,
            label: asked.label,
            deliveryState: null,
            message: envelopeText(entryId, asked.label),
          })),
        };
      }),
      recordReceipt: vi.fn(async () => undefined),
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
    } as DeliveringCommentsPort;
  });
  onPort?.(port);

  // The project's delivery as the file reader builds it (`useProjectCommentDelivery({ projectId })`,
  // no assignee): its owner is the project manager, which the file's wrapper must never inherit.
  // Built from the CURRENT `targets` (a rerender is the host's live roster changing).
  const delivery = useMemo<CommentDelivery>(() => {
    const pm = targets.some((t) => t.linkId === designerTarget.linkId) ? designerTarget.linkId : null;
    return {
      targets,
      projectManagerLinkId: pm,
      ownerLinkId: pm,
      ownerId: pm ? designerTarget.recipient.targetId : null,
      unavailableReason: null,
      send,
    };
  }, [send, targets]);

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
        unsentTo={ownership.unsentTo}
        lastSend={ownership.lastSend}
        sending={ownership.sending}
        sendError={ownership.sendError}
        ownerError={ownership.error}
        canSend={canSend(port)}
        onSend={() => void ownership.sendWaiting()}
        onSaveLocalForHuman={ownership.saveLocalForHuman}
        onAssignPm={() => void ownership.assignPm()}
        onOpenOwnerPicker={() => setOpen(true)}
        onSelectOwner={(next) => void ownership.setOwner(next)}
      />
    </div>
  );
}

describe("FileOwnerChip + FileOwnershipBar + useFileOwnership", () => {
  it("a margin reply previews its parent even when the port only exposes the latest mark", async () => {
    const mark = makeDraftMark("t1", "TH-1", "@pilot hello", 10);
    mark.latest!.address = "TH-1:001:001";
    const parent = { ...mark.latest!, id: "parent", address: "TH-1:001", provenance: "relay",
      author: { kind: "agent", label: "nel", id: "a_nel" } };
    const port = { listEntries: async () => ({ threadId: "t1", entries: [parent], olderEntries: null }),
      subscribe: () => () => undefined } as unknown as DeliveringCommentsPort;
    const delivery: CommentDelivery = {
      targets: [nelTarget, designerTarget], ownerLinkId: null, projectManagerLinkId: null, unavailableReason: null, send: vi.fn(),
    };
    const hook = renderHook(() => useFileOwnership({ port, path: "/repo/plan.md", marks: [mark], delivery }));
    await waitFor(() => expect(hook.result.current.notSent.get("t1")?.to).toEqual(["nel", "pilot"]));
    expect(hook.result.current.unsentTo).toEqual(["nel", "pilot"]);
  });

  it("says that an owner was not changed also when another file is shown meanwhile", async () => {
    let refuse!: (error: Error) => void;
    const port = { getFileOwner: async (path: string) => ({ path, storageKind: "record", owner: null, source: "none", projectId: null }),
      setFileOwner: () => new Promise((_, reject) => { refuse = reject; }), subscribe: () => () => undefined } as unknown as DeliveringCommentsPort;
    const hook = renderHook(({ path }) => useFileOwnership({ port, path, marks: [], delivery: null }), { initialProps: { path: "/repo/plan.md" } });
    const toasts = renderHook(() => useToasts());
    let done!: Promise<boolean>;
    act(() => { done = hook.result.current.setOwner({ id: "bot", label: "bot", kind: "agent", recipient: null }); });
    hook.rerender({ path: "/repo/other.md" });
    await act(async () => { refuse(new Error("Nexus did not answer.")); expect(await done).toBe(false); });
    expect(toasts.result.current.at(-1)?.message).toBe("The owner of plan.md was not changed. Nexus did not answer.");
  });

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
    expect(captured.current?.ownerLinkId).toBeNull();
    expect(recipientsOf(captured.current)).toEqual([]);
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
    await waitFor(() => expect(captured.current?.ownerLinkId).toBe(nelTarget.linkId));
    expect(captured.current?.projectManagerLinkId).toBeNull();
    // Only the file's owner: never the project's manager (the project delivery's owner).
    expect(recipientsOf(captured.current)).toEqual([nelTarget.linkId]);
  });

  it("a comment that Nexus refused is still offered, with the ones that were never sent", async () => {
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
      threadRecipientId: null,
      recipientLabel: "nel",
      targetId: "a_nel",
      recipient: nelTarget.recipient,
      state: "failed",
      detail: "agent not found",
      messageId: null,
    }];
    const freshMark = makeDraftMark("t2", "TH-2", "Fresh draft", 20);
    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m-1" }));

    const { unmount } = render(<Harness initialOwnership={initial} marks={[refusedMark, freshMark]} send={send} />);
    expect(await screen.findByRole("button", { name: "Send 2 comments to @nel" })).toBeTruthy();
    expect(screen.getByText("2 drafts")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry|retarget|clear/i })).toBeNull();
    unmount();

    render(<Harness initialOwnership={initial} marks={[refusedMark]} send={send} />);
    expect(await screen.findByRole("button", { name: "Send 1 comment to @nel" })).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("shows Owner chip, changes owner with one click, and sends EACH waiting comment to the owner: one Nexus send per comment, its envelope text", async () => {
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

    // Change owner to @partner via one-click menu
    fireEvent.click(chip);
    const designerOption = await screen.findByRole("menuitemradio", { name: /@pilot/i });
    fireEvent.click(designerOption);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "File owner: @pilot" })).toBeTruthy(),
    );
    const sendBtn = screen.getByRole("button", { name: "Send 2 comments to @pilot" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([target, message]) => [target, message.text])).toEqual([
      [designerTarget, envelopeText("entry-t1", "pilot")],
      [designerTarget, envelopeText("entry-t2", "pilot")],
    ]);
    expect(await screen.findAllByText("Sent to @pilot")).toHaveLength(2);
  });

  it("no name matching: a stored owner id that is not live gets nothing and the bar says so, even when a live agent has the owner's old name; mentions are still sent", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async (target) => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: `m-${target.recipient.targetId}`,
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
    render(
      <Harness
        initialOwnership={initial}
        marks={[makeDraftMark("t1", "TH-1", "@nel tidy this @pilot", 10)]}
        targets={[relinkedNel, designerTarget]}
        send={send}
        onOwnerDelivery={(d) => {
          captured.current = d;
        }}
      />,
    );

    await screen.findByText(/The owner @nel isn't a live agent/i);
    expect(captured.current?.ownerLinkId).toBeNull();
    expect(captured.current?.ownerId).toBe("a_nel");
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(screen.getByRole("button", { name: "Pick owner to send 1 comment" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to @pilot" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // Only the mention; never the namesake "nel" (a_nel_new).
    expect(send.mock.calls.map(([target]) => target.recipient.targetId)).toEqual(["a_pilot"]);
    expect(await screen.findByText("Sent to @pilot")).toBeTruthy();
    expect(screen.getByText("The owner Unknown agent isn't a live agent, so it was not sent to them.")).toBeTruthy();
    // Never the raw id inline (coordinator 12-10).
    expect(document.body.textContent).not.toContain("a_nel");
  });

  it("a Nexus error is shown for that recipient with Nexus's text, the others are still sent, there is no Retry and nothing is sent again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const send = vi.fn<CommentDelivery["send"]>(async (target) =>
        target.label === "pilot"
          ? { status: "refused", reason: "agent not found" }
          : { status: "accepted", providerId: "lens.nexus", messageId: `m-${target.label}` });
      const initial: CommentFileOwnershipView = {
        path: "/repo/plan.md",
        storageKind: "record",
        owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
        source: "record",
        projectId: "proj-1",
      };
      const { rerender } = render(
        <Harness initialOwnership={initial} marks={[makeDraftMark("t1", "TH-1", "@nel ask @pilot and @ghost", 10)]} send={send} />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Send 1 comment to @nel and @pilot" }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls.map(([target]) => target.label)).toEqual(["nel", "pilot"]);
      expect(await screen.findByText("Sent to @nel")).toBeTruthy();
      expect(screen.getByText("Not sent to @pilot: agent not found")).toBeTruthy();
      expect(screen.getByText("@ghost isn't a live agent.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /retry|again|retarget|clear/i })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      rerender(
        <Harness initialOwnership={initial} marks={[makeDraftMark("t1", "TH-1", "@nel ask @pilot and @ghost", 10)]} send={send} />,
      );
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("send-time resolution: the roster changes between typing and Send (worker replaced by another agent named worker, then gone) and Send reaches the CURRENT worker, or nobody, said so", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async (target) => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: `m-${target.recipient.targetId}`,
    }));
    const worker: CommentDeliveryTarget = { ...designerTarget, linkId: "link-bot", label: "bot", recipient: { ...designerTarget.recipient, targetId: "a_bot" } };
    const newWorker: CommentDeliveryTarget = { ...worker, linkId: "link-bot-2", recipient: { ...worker.recipient, targetId: "a_bot_2" } };
    const initial: CommentFileOwnershipView = {
      path: "/repo/plan.md",
      storageKind: "record",
      owner: { kind: "agent", id: "nel", label: "nel", recipient: nelTarget.recipient },
      source: "record",
      projectId: "proj-1",
    };
    const marks = [makeDraftMark("t1", "TH-1", "@nel loop in @bot", 10)];
    const before = [nelTarget, worker];
    const after = [nelTarget, newWorker];
    const { rerender, unmount } = render(<Harness initialOwnership={initial} marks={marks} targets={before} send={send} />);
    await screen.findByRole("button", { name: "Send 1 comment to @nel and @bot" });
    rerender(<Harness initialOwnership={initial} marks={marks} targets={after} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to @nel and @bot" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([target]) => target.recipient.targetId)).toEqual(["a_nel", "a_bot_2"]);
    unmount();

    send.mockClear();
    const gone = [nelTarget];
    const second = render(<Harness initialOwnership={initial} marks={marks} targets={before} send={send} />);
    await screen.findByRole("button", { name: "Send 1 comment to @nel and @bot" });
    second.rerender(<Harness initialOwnership={initial} marks={marks} targets={gone} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Send 1 comment to @nel" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(nelTarget);
    expect(await screen.findByText("@bot isn't a live agent.")).toBeTruthy();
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
      owner: { kind: "human", id: "operator", label: "Operator", recipient: null },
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

    await screen.findByRole("button", { name: "File owner: Operator" });
    const saveLocalBtn = screen.getByRole("button", { name: "Save 1 note for Operator" });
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
    const assignPmBtn = screen.getByRole("button", { name: "Assign PM @pilot" });
    fireEvent.click(assignPmBtn);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "File owner: @pilot" })).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Send 1 comment to @pilot" })).toBeTruthy();
    expect(send).not.toHaveBeenCalled();
  });

  it("FileOwnershipBar Pick owner button opens an interactive picker directly on the bar even without header chip (narrow pane)", async () => {
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted" as const,
      providerId: "lens.nexus",
      messageId: "m-narrow-1",
    }));
    const initial: CommentFileOwnershipView = {
      path: "/home/user/Downloads/temp/python-refresher.py",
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
    expect(await screen.findByText("Sent to @nel")).toBeTruthy();
  });

  it("auto-pick is gated OFF and never selects an automatic owner or ambient PM/asker default", async () => {
    expect(AUTO_PICK_OWNER_ENABLED).toBe(false);
    const initial: CommentFileOwnershipView = {
      path: "/home/user/Downloads/temp/python-refresher.py",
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
        agentName: "pilot",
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
    expect(captured.current?.ownerLinkId).toBeNull();
    expect(captured.current?.projectManagerLinkId).toBeNull();
    expect(recipientsOf(captured.current)).toEqual([]);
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
          agentName: "nel@host-test",
          node: "host-test",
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
    expect(screen.getByText(/Sent to @?nel/)).toBeTruthy();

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
    // The recorded error detail is shown as data (no Retry control).
    expect(screen.getByText(/bus offline/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();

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
      linkId: "link-organizer-b",
      label: "organizer",
      recipient: {
        projectId: "proj-b",
        kind: "nexus_agent",
        source: "http://127.0.0.1:8788",
        targetId: "a_organizer",
      },
      state: "online",
    };
    const initial: CommentFileOwnershipView = {
      path: "/home/user/Downloads/temp/legacy-owned.py",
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

    await screen.findByText(/The owner @nel isn't a live agent/i);
    expect(screen.queryByRole("button", { name: "Send 1 comment to @nel" })).toBeNull();
    expect(capturedController.current?.ownerTarget).toBeNull();
    expect(capturedDelivery.current?.targets.map((t) => t.label)).toEqual(["nel", "organizer"]);
    expect(capturedDelivery.current?.ownerLinkId).toBeNull();
    expect(capturedDelivery.current?.projectManagerLinkId).toBeNull();
    expect(recipientsOf(capturedDelivery.current)).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    // Manual picker stays available and unchecked until explicit pick.
    const pickBtn = screen.getByRole("button", { name: "Pick owner to send 1 comment" });
    fireEvent.click(pickBtn);
    const nelOption = await screen.findByRole("menuitemradio", { name: /@nel/i });
    expect(nelOption.getAttribute("aria-checked")).toBe("false");
    expect(await screen.findByRole("menuitemradio", { name: /@organizer/i })).toBeTruthy();

    fireEvent.click(nelOption);

    await waitFor(() => {
      expect(capturedController.current?.ownerTarget).toBe(crossNelTarget);
      expect(capturedDelivery.current?.ownerLinkId).toBe(crossNelTarget.linkId);
    });
    expect(recipientsOf(capturedDelivery.current)).toEqual([crossNelTarget.linkId]);
    expect(capturedDelivery.current?.projectManagerLinkId).toBeNull();

    const sendBtn = await screen.findByRole("button", { name: "Send 1 comment to @nel" });
    fireEvent.click(sendBtn);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0]).toBe(crossNelTarget);
    expect(await screen.findByText("Sent to @nel")).toBeTruthy();
  });
});


// (real-app C): a projectless file thread offered only its owner to @mention, so
// "@reviewer" got no chip and no route. Its delivery offers the same mention targets as any other
// thread (the live roster), the owner first and leading.
describe("a projectless file thread mentions the live roster, not only its owner", () => {
  it("the owner delivery's mention targets include every live roster agent; @worker routes to the owner then worker", async () => {
    const endpoint = (agentId: string) => ({ providerId: "lens.nexus", gatewayUrl: "http://127.0.0.1:4100", agentId, node: null });
    const direct = (label: string, agentId: string): CommentDeliveryTarget => ({
      linkId: `direct-${agentId}`, label, state: "online", direct: endpoint(agentId), recipient: fileOwnerRecipient(endpoint(agentId)),
    });
    const integrator = direct("Observer", "a_observer");
    const worker = direct("bot", "a_bot");
    const captured: { current: CommentDelivery | null } = { current: null };
    render(
      <Harness
        initialOwnership={{
          path: "/tmp/standalone.md", storageKind: "record", source: "record",
          owner: { id: "Observer", label: "Observer", kind: "agent", direct: endpoint("a_observer") } as never,
          projectId: null,
        } as never}
        marks={[]}
        targets={[integrator, worker]}
        send={vi.fn()}
        onOwnerDelivery={(d) => { captured.current = d; }}
      />,
    );
    await waitFor(() => expect(captured.current?.ownerLinkId).toBe(integrator.linkId));
    const delivery = captured.current!;
    expect(mentionTargetsOf(delivery).map(({ target }) => target.label)).toEqual(expect.arrayContaining(["Observer", "bot"]));
    expect(resolveCommentRecipients(delivery, "make this a grid @bot").recipients.map(({ target }) => target.label))
      .toEqual(["Observer", "bot"]);
  });
});
