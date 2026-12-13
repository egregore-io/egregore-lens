// @vitest-environment jsdom
// T-981 slice 3 (Owner, TH-544 12-09: "the mention should also be a chip where ever it is"):
// - every @mention of a known agent is the agent chip INSIDE the field while typing, in the
//   comment composers and the review box (a mirror layer over the field; the field stays
//   the textarea or input);
// - the owner's chip LEADS the field while writing (Owner 12-10), then the typed mentions;
// - the comment composer's recipient picker is gone: @mentions replace it;
// - @mentions in the user's own chat bubble are agent chips, resolved like agent text.
// Through the REAL comments port and runtime bindings, with the fake backend behind
// `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  appendComment,
  listCommentRecipients,
  listCommentThreads,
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
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { ReferenceScope } from "@/ui/features/references/ReferenceScope";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { CommentThreads } from "./CommentThreads";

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
const WORKER = agent("bravo");
const RAY = agent("ray");

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery {
  const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: "m_1" }));
  return { targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: "link-triage", ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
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

/** The chips drawn inside the field that holds `field` (its mirror layer), in order. */
function inkChips(field: HTMLElement): HTMLElement[] {
  const holder = field.closest(".lens-comments-mention-field");
  expect(holder, "the field sits in the mention field holder").not.toBeNull();
  return [...holder!.querySelectorAll<HTMLElement>(".lens-comments-mention-ink .lens-comments-mention-chip")];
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

describe("chips inside the comment composer", () => {
  it("an @mention is the agent chip inside the field, never a chip row above it", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    render(<Bridge><CommentThreads subject={subject} delivery={delivery()} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: /Comment on/ });
    type(field, "ask @ray about it");
    await flush();
    expect(inkChips(field).map((chip) => chip.getAttribute("data-mention"))).toEqual(["ray"]);
    expect(inkChips(field)[0]!.textContent).toBe("@ray");
    // The field itself still holds the plain text (what is saved and sent).
    expect(field.value).toBe("ask @ray about it");
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
  });

  it("with no mention typed, the owner's chip leads the field; a typed mention is added after it (Operator 12-10)", async () => {
    render(<Bridge><CommentThreads subject={subject} delivery={delivery({ ownerLinkId: COORDINATOR.linkId })} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    type(field, "tighten this");
    await flush();
    const leading = inkChips(field);
    expect(leading.map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["triage", "true"]]);
    expect(leading.some((chip) => chip.hasAttribute("data-default"))).toBe(false);
    type(field, "tighten this, ask @bravo");
    await flush();
    expect(inkChips(field).map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["triage", "true"], ["bravo", null]]);
  });

  it("an empty field shows its placeholder, not a trailing chip", async () => {
    render(<Bridge><CommentThreads subject={subject} delivery={delivery()} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    expect(inkChips(field)).toEqual([]);
  });
});

describe("a mention replaces a default who is not on the thread (third stage bug)", () => {
  async function members(threadId: string): Promise<string[]> {
    const listed = await listCommentRecipients(threadId);
    return listed.recipients.filter((row) => row.removed_at === null).map((row) => row.recipient.target_id).sort();
  }

  it("a mention replaces a default who is not on the thread: a new thread goes only to the mentioned agent, and nobody joins it", async () => {
    const host = delivery({ projectManagerLinkId: COORDINATOR.linkId });
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="card" /></Bridge>);
    await flush();
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Start a comment thread" });
    type(field, "fyi @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    await flush();
    expect(inkChips(field).map((chip) => chip.getAttribute("data-mention"))).toEqual(["ray"]);
    fireEvent.click(screen.getByRole("button", { name: /^Send to ray$/ }));
    const send = (host as unknown as { send: ReturnType<typeof vi.fn> }).send;
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![0].linkId).toBe(RAY.linkId);
    // The one thread this send opened: a send adds nobody to it (Owner 12-10).
    await waitFor(async () => {
      const { threads } = await listCommentThreads({ subject: { kind: "task", taskId: "a1" } });
      expect(threads).toHaveLength(1);
      expect(await members(threads[0]!.thread.id)).toEqual([]);
    });
  });
});

describe("the comment composer has no recipient picker", () => {
  it.each(["card", "discussion", "full"] as const)("%s: no recipient dropdown, select or checklist; the @ button stays", async (presentation) => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    const { container } = render(<Bridge><CommentThreads subject={subject} delivery={delivery()} presentation={presentation} /></Bridge>);
    await flush();
    expect(screen.getAllByRole("button", { name: "Mention an agent" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Change recipient|Thread recipients/ })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(container.querySelector(".lens-comments-recipient-control, .lens-comments-target-select")).toBeNull();
  });
});

describe("the review box", () => {
  it("draws the owner's chip leading while writing, and a typed mention as the chip in place after it", async () => {
    const { ReviewNoteCard } = await import("@/ui/features/explorer/review/ReviewNoteCard");
    const { withMentionOwner } = await import("./CommentMentions");
    const candidates = [
      { key: "link-triage", label: "triage", seed: "a_triage", pm: false, projectId: null },
      { key: "link-bravo", label: "bravo", seed: "a_bravo", pm: false, projectId: null },
    ];
    const control = withMentionOwner(
      { candidates, reachOf: () => ({ notified: true, reason: null }) },
      "triage",
    );
    function Card() {
      const [value, setValue] = useState("");
      return (
        <ReviewNoteCard note={null} number={1} ready={false} showPage={false} busy={false} value={value} onValueChange={setValue}
          mentions={control} onClose={vi.fn()} onReplyDraft={vi.fn()} onDelete={vi.fn()} onResolve={vi.fn()} onKeep={vi.fn()}
          onSubmit={vi.fn(async () => true)} />
      );
    }
    render(<Card />);
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: /What should change/ });
    type(field, "tighten this row");
    expect(inkChips(field).map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["triage", "true"]]);
    type(field, "tighten this row, ask @bravo");
    expect(inkChips(field).map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")])).toEqual([["triage", "true"], ["bravo", null]]);
  });
});

describe("chat transcript", () => {
  let off = () => {};
  afterEach(() => {
    off();
    resetReferenceDataForTests();
  });

  it("an @mention in the user's own bubble is the agent chip, resolved like agent text", () => {
    off = registerScopedReferenceKind({
      id: "test.t981/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) => (scope.gateway === SOURCE ? new Map([["triage", { id: "a_triage", label: "triage" }]]) : null),
        confirm: (token) => ({ target: token }),
      },
      open: () => true,
    });
    const { container } = render(
      <ReferenceScope value={{ gateway: SOURCE }}>
        <ChatTurn role="user" content="@triage please check @nobody" />
      </ReferenceScope>,
    );
    const text = container.querySelector(".lens-chat-user-text")!;
    const chips = [...text.querySelectorAll('[data-kind="test.t981/agent"]')];
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toContain("triage");
    // An unknown name stays as written.
    expect(text.textContent).toContain("@nobody");
  });
});
