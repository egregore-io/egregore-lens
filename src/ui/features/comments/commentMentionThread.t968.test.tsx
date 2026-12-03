// @vitest-environment jsdom
// T-968 (Earl, TH-364): an @mention in a comment thread is the same reference
// chip as in chat, and an @mention of a linked agent not on the thread adds
// them to it, so the thread's later comments reach them. An @name that is
// not one of the panel's linked agents adds nobody. Through the REAL comments
// port and runtime bindings, with the fake backend behind `window.lensElectron`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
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
import { registerScopedReferenceKind, type ReferenceScope } from "@/ui/features/references/references";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
const task: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";
const PATH = "/home/user/Downloads/temp/mock.html";
const PLACE = { startLine: 1, endLine: 1, block: "paragraph" as const, anchor: "line 1" };

function agent(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
  };
}
const TRISHA = agent("trisha");
const RAY = agent("ray");

function delivery(): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.agents", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [TRISHA, RAY], projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null, send } as never;
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

function Bridge({ children }: { children?: ReactNode }) {
  useGlobalAguiBridge();
  return <>{children}</>;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function type(field: HTMLTextAreaElement, value: string) {
  fireEvent.change(field, { target: { value } });
  field.setSelectionRange(value.length, value.length);
}

/** The agents' own reference kind, as a plugin registers it: @name resolves per scope. */
let scopes: ReferenceScope[] = [];
let unregister = () => {};
function registerAgents() {
  unregister = registerScopedReferenceKind({
    id: "test.agents/agent",
    grammar: { type: "sigil-name", sigil: "@" },
    provider: {
      index: (scope) => {
        scopes.push(scope);
        return scope.projectId === "p1" || scope.gateway === SOURCE
          ? new Map([["trisha", { id: "a_trisha", label: "trisha" }], ["ray", { id: "a_ray", label: "ray" }]])
          : null;
      },
      confirm: () => ({ target: "ray" }),
    },
    open: () => true,
  });
}

async function recipientTargets(threadId: string): Promise<string[]> {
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
  scopes = [];
  registerAgents();
});

afterEach(async () => {
  unregister();
  backend.comments.reset();
  cleanup();
  await flush();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

const agentChip = async (name: string) =>
  waitFor(() => {
    const chip = [...document.querySelectorAll<HTMLElement>(".lens-refchip--agent")]
      .find((element) => element.textContent?.includes(`@${name}`));
    expect(chip).toBeTruthy();
    return chip!;
  }, { timeout: 5000 });

describe("a mention in a comment renders the chat's agent chip", () => {
  it("in a project's thread", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "please look @trisha now" });
    render(<Bridge><CommentThreads subject={task} delivery={null} presentation="card" /></Bridge>);
    const chip = await agentChip("trisha");
    expect(chip.getAttribute("data-chip")).toBe("agent");
    expect(chip.closest(".lens-comments-markdown")).not.toBeNull();
  });

  it("in a file thread outside every project, on the Gateway its linked agents are on", async () => {
    const thread = await openCommentThread({ kind: "file", v: 1, path: PATH, ...PLACE });
    await appendComment(thread.id, { kind: "note", body: "@ray can you fix this block" });
    render(<Bridge><CommentThreads subject={{ kind: "file", path: PATH, placement: PLACE }} delivery={delivery()} presentation="card" /></Bridge>);
    const chip = await agentChip("ray");
    expect(chip.getAttribute("data-chip")).toBe("agent");
    expect(scopes.some((scope) => scope.gateway === SOURCE && scope.projectId === undefined)).toBe(true);
  });
});

describe("an @mention adds that linked agent to the thread", () => {
  it("posting a comment with @agent adds that agent as a recipient, and a later comment is delivered to it", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(TRISHA));
    const host = delivery();
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "fyi @ra");
    expect(within(screen.getByRole("listbox", { name: "Mention an agent" })).getByRole("option").textContent)
      .toContain("joins this thread");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(within(screen.getByRole("group", { name: "Mentions" })).getByText("will be notified")).toBeTruthy();
    const send = await screen.findByRole("button", { name: /^Add ray to thread and send to (trisha and ray|ray and trisha)/ });
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, TRISHA.linkId]);
    await waitFor(async () => expect(await recipientTargets(thread.id)).toEqual(["a_ray", "a_trisha"]));

    // A later comment: ray is on the thread now, so it can be sent to him.
    host.send.mockClear();
    type(field, "next step @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Send to ray" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(RAY.linkId);
    expect(await recipientTargets(thread.id)).toEqual(["a_ray", "a_trisha"]);
  });

  it("an unresolved @name adds nobody", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(TRISHA));
    const host = delivery();
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ask @nobody and @raymond about it");
    expect(screen.queryByRole("group", { name: "Mentions" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Send to trisha" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(TRISHA.linkId);
    expect(await recipientTargets(thread.id)).toEqual(["a_trisha"]);
  });
});
