// @vitest-environment jsdom
// Slice 4 of the review-comment redesign, as the rule in the earlier design
// reworked it: in a THREAD, an @mention sends THAT comment to the agent (plus the owner),
// and never makes them a standing participant: the next comment goes to whom it mentions
// plus the owner. The labelled "Add <name> to thread and send" (TH-364) stays
// retired: the action is the thread's ordinary Send. A typed @name of a linked agent counts
// the same as one picked from the list (the chip in the field is the route). Threads keep
// sending at once (no save-then-send; that is only for review notes). Through the REAL
// comments port and runtime bindings, with the fake backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  listCommentRecipients,
  openCommentThread,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";
import { CommentComposer } from "./CommentThreadParts";
import type { CommentMentionControl } from "./CommentMentions";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
  };
}
const COORDINATOR = agent("triage");
const RAY = agent("ray");

function delivery(): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, RAY], projectManagerLinkId: null, ownerLinkId: COORDINATOR.linkId, unavailableReason: null, send } as never;
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

function type(field: HTMLTextAreaElement, value: string) {
  fireEvent.change(field, { target: { value } });
  field.setSelectionRange(value.length, value.length);
}

async function threadWith(...members: CommentDeliveryTarget[]) {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
  for (const member of members) await addCommentRecipient(thread.id, identity(member));
  return thread;
}

async function members(threadId: string): Promise<string[]> {
  const listed = await listCommentRecipients(threadId);
  return listed.recipients.filter((row) => row.removed_at === null).map((row) => row.recipient.target_id).sort();
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  backend.table.set("a1", {
    id: "a1", ref: "T-1", title: "Plan release", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("an @mention in a thread sends that comment to the agent, plus the owner (fourth stage; Operator 12-10)", () => {
  it.each(["card", "full"] as const)("%s: a picked mention of someone not on the thread is the ordinary Send, and they do not stick", async (presentation) => {
    const thread = await threadWith(COORDINATOR);
    const host = delivery();
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation={presentation} /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
    type(field, "fyi @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    await flush();
    // No labelled add-and-send: the thread's own Send, naming who it goes to.
    expect(screen.queryByRole("button", { name: /Add .* to thread and send/ })).toBeNull();
    expect(screen.queryByText("Add & send")).toBeNull();
    const send = screen.getByRole("button", { name: /Send.*(triage and ray|ray and triage)/ });
    // No join hover: a mention changes who THIS comment goes to, nothing later.
    expect(send.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    await flush();
    // Rule 3 (human-only thread): the next comment without a mention continues addressing triage and ray.
    host.send.mockClear();
    const next = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
    type(next, "and one more thing");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /Send.*(triage and ray|ray and triage)/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    // A send adds nobody to the thread: only manager's own row is there.
    expect(await members(thread.id)).toEqual(["a_triage"]);
  });

  it("a typed @name of a linked agent (not picked from the list) routes the same way as a pick", async () => {
    const thread = await threadWith(COORDINATOR);
    const host = delivery();
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
    type(field, "fyi @ray take a look");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /Send.*(triage and ray|ray and triage)/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    // The owner went through her existing row on the thread.
    expect(await members(thread.id)).toContain("a_triage");
  });

  it("deleting the typed @name drops them again: only the owner gets it, nobody joins", async () => {
    const thread = await threadWith(COORDINATOR);
    const host = delivery();
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
    type(field, "fyi @ray take a look");
    await flush();
    type(field, "fyi take a look");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /Send to triage/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(COORDINATOR.linkId);
    expect(await members(thread.id)).toEqual(["a_triage"]);
  });

  it("threads keep sending at once with Ctrl+Enter (no save-then-send)", async () => {
    await threadWith(COORDINATOR);
    const host = delivery();
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /^Comment on/ });
    type(field, "fyi @ray take a look");
    await flush();
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
  });
});

describe("a typed mention is one chip per mention across re-renders (fourth stage, Architect; no picks since Operator 12-10)", () => {
  function Composer({ control }: { control: CommentMentionControl }) {
    const [value, setValue] = useState("");
    return (
      <CommentComposer label="Comment" sendLabel="Send" value={value} busy={false} acknowledgement={null}
        onChange={setValue} onSend={vi.fn()} mentions={control} />
    );
  }

  it("typing \"@coordinator hello world\" shows coordinator's chip exactly once across every re-render; deleting and retyping shows it again", async () => {
    const control: CommentMentionControl = {
      candidates: [
        { key: "link-triage", label: "triage", seed: "a_triage", pm: false, projectId: null },
        { key: "link-ray", label: "ray", seed: "a_ray", pm: false, projectId: null },
      ],
      reachOf: () => ({ notified: true, reason: null }),
    };
    const view = render(<Composer control={control} />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment" });
    const chips = () => [...field.closest(".lens-comments-mention-field")!
      .querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")].map((chip) => chip.getAttribute("data-mention"));
    for (const step of ["@triage", "@triage ", "@triage hello", "@triage hello world"]) {
      type(field, step);
      await flush();
    }
    // A re-render with a new control object (as the panel makes on every render) is no new mention.
    view.rerender(<Composer control={{ ...control }} />);
    await flush();
    expect(chips()).toEqual(["triage"]);
    type(field, "@triage hello world, @ray");
    await flush();
    expect(chips()).toEqual(["triage", "ray"]);
    type(field, "hello world, @ray");
    await flush();
    expect(chips()).toEqual(["ray"]);
    type(field, "@triage hello world, @ray");
    await flush();
    expect(chips()).toEqual(["triage", "ray"]);
  });
});
