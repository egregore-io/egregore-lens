// @vitest-environment jsdom
// (absorbs): comment addressing and routing integration tests, under
// (no Retry, Clear, Retarget or auto-heal in Lens; Nexus owns delivery).
// Covers:
// - A failed send shows Nexus's own error per recipient, with no Clear, Retarget or Retry
// - A relinked agent (new agentId, same name) is reached by the NEXT Send, resolved live
// - @mentions routing without a project link (both on projectless tasks and
//   alongside linked project recipients)
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  openCommentThread,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { directAgentRecipient } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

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

describe("a failed send shows Nexus's error; Lens offers no Clear, Retarget or Retry", () => {
  it("a refused send says Not sent to @x with Nexus's words, and the row has no Clear, Retarget or Retry", async () => {
    const BUILDER = linkedTarget("navigator", "a_navigator_old", "link-navigator");
    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "refused", reason: "agent a_navigator_old not found" }));
    const delivery: CommentDelivery = {
      targets: [BUILDER], projectManagerLinkId: null, ownerLinkId: BUILDER.linkId, ownerId: "a_navigator_old", unavailableReason: null, send,
    };
    render(
      <Bridge>
        <CommentThreads subject={{ kind: "task", taskId: "t-proj", alias: "T-1", title: "Project task" }} delivery={delivery} />
      </Bridge>,
    );
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    typeText(field, "please look");
    fireEvent.click(await screen.findByRole("button", { name: "Send first comment of a new comment thread to navigator" }));
    const row = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(row).findByText("Not sent to @navigator: agent a_navigator_old not found");
    expect(within(row).queryByRole("button", { name: /clear|retarget|retry|again/i })).toBeNull();
    expect(row.textContent).not.toMatch(/stuck|ready to retarget/i);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a relinked agent (same name, new agentId) is reached by the next Send; the failed entry is left as it was", async () => {
    const OLD = directTarget("navigator", "a_navigator_old");
    const NEW = directTarget("navigator", "a_navigator_new");
    const send = vi.fn<CommentDelivery["send"]>(async (target) =>
      target.direct?.agentId === "a_navigator_old"
        ? { status: "refused", reason: "agent not found" }
        : { status: "accepted", providerId: "lens.nexus", messageId: "m_new" });
    const delivery = (targets: CommentDeliveryTarget[]): CommentDelivery => ({
      targets: [], rosterTargets: targets, projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, send,
    });
    const subject = { kind: "task", taskId: "t-noproj", alias: "T-1054", title: "Projectless task" } as const;
    const view = render(<Bridge><CommentThreads subject={subject} delivery={delivery([OLD])} /></Bridge>);
    typeText(await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" }), "@navigator first");
    fireEvent.click(await screen.findByRole("button", { name: "Send first comment of a new comment thread to navigator" }));
    const first = await screen.findByRole("listitem", { name: "Comment TH-1#1" });
    await within(first).findByText("Not sent to @navigator: agent not found");

    view.rerender(<Bridge><CommentThreads subject={subject} delivery={delivery([NEW])} /></Bridge>);
    typeText(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" }), "@navigator second");
    fireEvent.click(await screen.findByRole("button", { name: "Send comment on TH-1 to navigator" }));
    const second = await screen.findByRole("listitem", { name: "Comment TH-1#2" });
    await within(second).findByText(/Sent to @navigator/);
    expect(send.mock.calls.map(([target]) => target.direct?.agentId)).toEqual(["a_navigator_old", "a_navigator_new"]);
    // Nothing re-sent the first comment.
    expect(within(first).getByText("Not sent to @navigator: agent not found")).toBeTruthy();
  });
});

describe("@mentions route without a project link", () => {
  it("routes an @mention on a projectless task directly to that live agent", async () => {
    const COORDINATOR_DIRECT = directTarget("triage", "a_triage_live");
    const send = vi.fn<CommentDelivery["send"]>(async () => ({ status: "accepted", providerId: "lens.nexus", messageId: "m_direct_1" }));
    const delivery: CommentDelivery = {
      targets: [],
      rosterTargets: [COORDINATOR_DIRECT],
      projectManagerLinkId: null,
      ownerLinkId: null,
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
    typeText(field, "@triage why does this need me?");
    const sendBtn = await screen.findByRole("button", { name: "Send to triage" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].direct?.agentId).toBe("a_triage_live");
    await screen.findByText(/Sent to @triage/i);
  });

  it("routes an @mention of an unlinked agent alongside a linked project recipient (the owner) in one send", async () => {
    const WORKER_LINKED = linkedTarget("bot", "a_bot", "link-bot");
    const COORDINATOR_DIRECT = directTarget("triage", "a_triage_unlinked");
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Opening note" });
    await addCommentRecipient(thread.id, identity(WORKER_LINKED));

    let sendSeq = 0;
    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: `m_${++sendSeq}`,
    }));
    const delivery: CommentDelivery = {
      targets: [WORKER_LINKED],
      rosterTargets: [COORDINATOR_DIRECT],
      projectManagerLinkId: null,
      //: reviewer's thread row is no default; as the task's owner every comment goes to him.
      ownerLinkId: WORKER_LINKED.linkId,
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
    await screen.findByRole("button", { name: "Send to bot" });
    typeText(field, "looping in @tri");
    fireEvent.keyDown(field, { key: "Enter" });
    const sendBtn = await screen.findByRole("button", { name: "Send to bot and triage" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const sentAgentIds = send.mock.calls.map((call) => call[0].direct?.agentId ?? call[0].recipient.targetId);
    expect(sentAgentIds).toContain("a_bot");
    expect(sentAgentIds).toContain("a_triage_unlinked");
  });

  it("dedupes a stale unavailable identity alongside a live identity of the same name into one @builder chip", async () => {
    const BUILDER_STALE: CommentDeliveryTarget = {
      ...linkedTarget("navigator", "a_navigator_old", "link-navigator-old"),
      state: "unavailable",
    };
    const BUILDER_LIVE: CommentDeliveryTarget = {
      ...linkedTarget("navigator", "a_navigator_live", "link-navigator-live"),
      state: "online",
    };
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "t-proj" });
    await appendComment(thread.id, { kind: "note", body: "Opening note" });
    await addCommentRecipient(thread.id, identity(BUILDER_LIVE));

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_navigator_1",
    }));
    const delivery: CommentDelivery = {
      targets: [BUILDER_STALE, BUILDER_LIVE],
      projectManagerLinkId: null,
      ownerLinkId: null,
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
    //: peer's thread row is no default (no owner here): only the @mention routes.
    await screen.findByText("Opening note");
    expect(screen.queryByRole("button", { name: "Send to navigator" })).toBeNull();
    typeText(field, "this is just a test @na");
    const listbox = await screen.findByRole("listbox", { name: "Mention an agent" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(field, { key: "Enter" });

    // one chip for @peer, INSIDE the field (no chip row above it); it notifies, so no
    // "not notified" line is said under the field.
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    const chips = field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip");
    expect([...chips].map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["navigator", null]]);
    expect(document.querySelector(".lens-comments-mention-hint")).toBeNull();
    expect(screen.queryByText(/not notified/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Send to navigator" }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].recipient.targetId).toBe("a_navigator_live");
  });

  it("suppresses shadowed roster copies and duplicate cross-project links for @builder", async () => {
    const BUILDER_DIRECT = directTarget("navigator", "a_navigator_live");
    const BUILDER_SHADOWED: CommentDeliveryTarget = {
      ...linkedTarget("navigator", "a_navigator_live", "link-navigator-p1"),
      shadowedByRoster: true,
      state: "online",
    };
    const BUILDER_OTHER_PROJECT: CommentDeliveryTarget = {
      linkId: "link-navigator-p2",
      label: "navigator",
      state: "online",
      recipient: { projectId: "p2", kind: "nexus-agent", source: SOURCE, targetId: "a_navigator_live" },
    };

    const send = vi.fn<CommentDelivery["send"]>(async () => ({
      status: "accepted",
      providerId: "lens.nexus",
      messageId: "m_navigator_direct",
    }));
    const delivery: CommentDelivery = {
      targets: [BUILDER_DIRECT, BUILDER_SHADOWED, BUILDER_OTHER_PROJECT],
      projectManagerLinkId: null,
      ownerLinkId: null,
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
    typeText(field, "this is just a test @na");
    const listbox = await screen.findByRole("listbox", { name: "Mention an agent" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(field, { key: "Enter" });

    // one chip for @peer, INSIDE the field (no chip row above it); it notifies, so no
    // "not notified" line is said under the field.
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    const chips = field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip");
    expect([...chips].map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["navigator", null]]);
    expect(document.querySelector(".lens-comments-mention-hint")).toBeNull();
    expect(screen.queryByText(/not notified/i)).toBeNull();
  });
});
