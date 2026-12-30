// @vitest-environment jsdom
// (Operator, TH-364; Reviewer's hold on bce2946f): an @mention in a comment
// thread is the same reference chip as in chat. A thread with no project
// resolves only the panel's linked agents: an unlinked agent, a channel and a
// message id stay text and nothing is read for them. A mention of a linked
// agent (picked or typed) sends THAT comment to them plus the owner (the rule
// in the earlier design): a later comment reaches them only when it mentions them again;
// an @name that is not a linked agent adds nobody. Through the REAL comments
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
import { registerCommentVoice } from "./commentVoice";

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
const COORDINATOR = agent("triage");
const RAY = agent("ray");

function delivery(ownerLinkId: string | null = null): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.agents", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, RAY], projectManagerLinkId: null, ownerLinkId, unavailableReason: null, send } as never;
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

/**
 * The agent, channel and message kinds as the Nexus owner resolves them: a
 * Gateway scope admits every agent, channel and message (and reads messages);
 * a project scope admits only its links of each kind.
 */
let scopes: ReferenceScope[] = [];
/** Workspace reads: [path, bytes, automatic project] per call. */
let reads: Array<[string, number, string | undefined]> = [];
const readFile = vi.fn(async (path: string, _line: unknown, bytes: number, _end: unknown, _target: unknown, automaticProject?: string) => {
  reads.push([path, bytes, automaticProject]);
  return { path, automatic_preview: automaticProject === "p1", contents: bytes > 0 ? "# Secret plan\nline two" : "", lines: 2, tokens: 0, size_bytes: 22, binary: false };
});
let messageReads = 0;
let unregister = () => {};
const AGENT_LINK = "nexus-agent";
const ALL_AGENTS = ["triage", "ray", "zed"];
const openMention = vi.fn(() => true);
const PEER_ENTRY = { id: "other-computer/a_box", label: "box@other-computer" };
function registerKinds() {
  const offs = [
    registerScopedReferenceKind({
      id: "test.agents/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) => {
          scopes.push(scope);
          // As the Nexus owner: a project's links, or a projectless surface's lookup-only agent links.
          const links = scope.projectId ? scope.links : scope.agentLinks?.links;
          const names = scope.gateway === SOURCE ? ALL_AGENTS
            : links ? links.filter((link) => link.kind === AGENT_LINK && link.source === SOURCE)
              .map((link) => link.targetId.replace(/^a_/, "")) : null;
          if (!names) return null;
          const targets = new Map(names.map((name) => [name, { id: `a_${name}`, label: name }]));
          if (scope.allowPeerAgentLookup && scope.projectId === "p1" && links?.some((link) => link.source === SOURCE)) {
            if (!targets.has("box")) targets.set("box", PEER_ENTRY);
            targets.set("box@other-computer", PEER_ENTRY);
          }
          return targets;
        },
        confirm: (_token, entry) => entry.id === PEER_ENTRY.id
          ? { target: "box@other-computer", agentId: "a_box", node: "other-computer" }
          : { target: entry.label },
      },
      open: openMention,
    }),
    registerScopedReferenceKind({
      id: "test.agents/channel",
      grammar: { type: "sigil-name", sigil: "#" },
      provider: {
        index: (scope) => {
          scopes.push(scope);
          const names = scope.gateway === SOURCE ? ["ops"]
            : scope.projectId && scope.links ? scope.links.filter((link) => link.kind === "nexus-thread").map((link) => link.targetId) : null;
          return names ? new Map(names.map((name) => [name, { id: name, label: name }])) : null;
        },
        confirm: () => ({ target: "ops" }),
      },
      open: () => true,
    }),
    registerScopedReferenceKind({
      id: "test.agents/message",
      grammar: { type: "prefixed-hex", prefix: "m_" },
      provider: {
        index: (scope) => {
          scopes.push(scope);
          if (scope.gateway !== SOURCE) return null;
          messageReads += 1;
          return new Map([["m_0123456789abcdef", { id: "m_0123456789abcdef", label: "a message" }]]);
        },
        confirm: () => ({ target: "m" }),
      },
      open: () => true,
    }),
  ];
  unregister = () => offs.forEach((off) => off());
}

/** Project p1's stored runtime links: manager and ray (agents), zed (agent, not a delivery target), #ops (a channel). */
const P1_LINKS = [
  ...["triage", "ray", "zed"].map((name) => ({
    id: `link-${name}`, project_id: "p1", kind: AGENT_LINK, source: SOURCE, target_id: `a_${name}`,
    role: "", created_at: 1, updated_at: 1, metadata: {}, provider_id: "lens.agents", integration_id: null,
  })),
  { id: "link-ops", project_id: "p1", kind: "nexus-thread", source: SOURCE, target_id: "ops",
    role: "", created_at: 1, updated_at: 1, metadata: {}, provider_id: "lens.agents", integration_id: null },
];

/** the agent chips drawn INSIDE the field (its mirror layer), in order: [name, default?]. */
function inField(field: HTMLElement): Array<[string | null, string | null]> {
  const holder = field.closest(".lens-comments-mention-field");
  expect(holder, "the field sits in the mention field holder").not.toBeNull();
  return [...holder!.querySelectorAll(".lens-comments-mention-ink .lens-comments-mention-chip")]
    .map((chip) => [chip.getAttribute("data-mention"), chip.getAttribute("data-owner")]);
}

async function recipientTargets(threadId: string): Promise<string[]> {
  const listed = await listCommentRecipients(threadId);
  return listed.recipients.filter((row) => row.removed_at === null).map((row) => row.recipient.target_id).sort();
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({
    actionItems: domainActionItemsRuntime(),
    comments: domainCommentsRuntime(),
    projects: { get: async (id: string) => ({ project: { id, name: "Project one" }, runtime_links: id === "p1" ? P1_LINKS : [] }) },
    workspace: { readFile },
  } as never));
  reads = [];
  readFile.mockClear();
  backend.table.set("a1", {
    id: "a1", ref: "T-1", title: "Plan release", egregoreProjectId: "p1", createdAt: 1, updatedAt: 1, metadata: {},
  } as unknown as PersistedActionItem);
  scopes = [];
  messageReads = 0;
  openMention.mockClear();
  registerKinds();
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
  it("forwards dictation to the owner and mention only on an unedited voice send", async () => {
    const voiceContext = { before: "", selection: "", after: "", cue: "sorry" } as const;
    const dispose = registerCommentVoice(({ capture }) => (
      <button onClick={() => capture()?.replace("check @ray", voiceContext)}>Dictate</button>
    ));
    try {
      const host = delivery(COORDINATOR.linkId);
      render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
      fireEvent.click(await screen.findByText("Dictate"));
      expect(host.send).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ }));
      await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
      for (const [, message] of host.send.mock.calls) expect(message).toMatchObject({ voiceContext });
      host.send.mockClear();
      fireEvent.click(await screen.findByText("Dictate"));
      fireEvent.change(screen.getByDisplayValue("check @ray"), { target: { value: "typed" } });
      fireEvent.click(await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ }));
      await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
      for (const [, message] of host.send.mock.calls) expect(message).not.toHaveProperty("voiceContext");
    } finally { dispose(); }
  });

  it("dictates into the ticket draft only; typing restores Send and rejects late audio", async () => {
    let insert: ((text: string) => boolean) | undefined;
    const dispose = registerCommentVoice(({capture}) => (
      <button onClick={() => { insert = capture()?.replace; }}>Record</button>
    ));
    try {
      const host = delivery(COORDINATOR.linkId);
      render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
      fireEvent.click(await screen.findByText("Record"));
      act(() => { expect(insert?.("Draft only")).toBe(true); });
      const field = screen.getByDisplayValue("Draft only");
      expect(screen.queryByText("Record")).toBeNull();
      fireEvent.change(field, { target: { value: "" } });
      fireEvent.click(screen.getByText("Record"));
      fireEvent.change(field, { target: { value: "Typed" } });
      expect(insert?.("Too late")).toBe(false);
      expect(host.send).not.toHaveBeenCalled();
    } finally {
      act(() => dispose());
    }
  });

  it("uses the shared document chip in a saved ticket comment", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Check [the plan](/home/u/plans/abc.md)" });
    render(<Bridge><CommentThreads subject={task} delivery={null} presentation="card" /></Bridge>);
    await waitFor(() => expect(document.querySelector('.lens-comments-markdown [data-document-kind="plan"]')?.textContent).toBe("the plan"));
  });

  it("in a project's thread", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "please look @triage now" });
    render(<Bridge><CommentThreads subject={task} delivery={null} presentation="card" /></Bridge>);
    const chip = await agentChip("triage");
    expect(chip.getAttribute("data-chip")).toBe("agent");
    expect(chip.closest(".lens-comments-markdown")).not.toBeNull();
  });

  it("shows the node and opens the exact peer chat from either form, without changing the audience", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "@box and @box@other-computer can see this reference." });
    const host = delivery();
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const chips = await screen.findAllByRole("button", { name: "@box@other-computer" });
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(chip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
      expect(chip.getAttribute("data-peer-agent")).toBe("true");
      expect(chip.querySelector(".lens-refchip-peer")).not.toBeNull();
      expect(chip.getAttribute("title")).toContain("other-computer");
      fireEvent.click(chip);
    }
    expect(openMention.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      { target: "box@other-computer", agentId: "a_box", node: "other-computer" }, PEER_ENTRY,
    ]));
    expect(await recipientTargets(thread.id)).toEqual([]);
    expect(host.send).not.toHaveBeenCalled();
    const optIn = scopes.filter((scope) => scope.allowPeerAgentLookup);
    expect(optIn.length).toBeGreaterThan(0);
    expect(optIn.every((scope) => scope.projectId === "p1" && scope.gateway === undefined)).toBe(true);
    expect(messageReads).toBe(0);
  });

  it("renders a local namesake without peer distinction alongside a qualified peer mention", async () => {
    installLensRuntime(createTestRuntime({
      actionItems: domainActionItemsRuntime(),
      comments: domainCommentsRuntime(),
      projects: {
        get: async (id: string) => ({
          project: { id, name: "Project one" },
          runtime_links: id === "p1"
            ? [
                ...P1_LINKS,
                {
                  id: "link-box",
                  project_id: "p1",
                  kind: AGENT_LINK,
                  source: SOURCE,
                  target_id: "a_box",
                  role: "",
                  created_at: 1,
                  updated_at: 1,
                  metadata: {},
                  provider_id: "lens.agents",
                  integration_id: null,
                },
              ]
            : [],
        }),
      },
      workspace: { readFile },
    } as never));
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "local @box vs peer @box@other-computer." });
    render(<Bridge><CommentThreads subject={task} delivery={delivery()} presentation="card" /></Bridge>);

    const peerChip = await screen.findByRole("button", { name: "@box@other-computer" });
    const localChip = await screen.findByRole("button", { name: "@box" });
    expect(localChip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
    expect(localChip.getAttribute("data-peer-agent")).toBeNull();
    expect(localChip.querySelector(".lens-refchip-peer")).toBeNull();
    expect(localChip.getAttribute("title")).toBeNull();

    expect(peerChip.querySelector(".lens-refchip-label")?.getAttribute("data-label")).toBe("box");
    expect(peerChip.getAttribute("data-peer-agent")).toBe("true");
    expect(peerChip.querySelector(".lens-refchip-peer")).not.toBeNull();
    expect(peerChip.getAttribute("title")).toContain("other-computer");

    fireEvent.click(localChip);
    fireEvent.click(peerChip);
    expect(openMention.mock.calls).toEqual([
      [{ target: "box" }, { id: "a_box", label: "box" }],
      [{ target: "box@other-computer", agentId: "a_box", node: "other-computer" }, PEER_ENTRY],
    ]);
  });

  it("in a file thread outside every project: a linked agent resolves; an unlinked agent, a channel and a message id stay text, with no reads", async () => {
    const thread = await openCommentThread({ kind: "file", v: 1, path: PATH, ...PLACE });
    await appendComment(thread.id, { kind: "note", body: "@ray can you fix this, with @zed in #ops about m_0123456789abcdef and @box@other-computer" });
    render(<Bridge><CommentThreads subject={{ kind: "file", path: PATH, placement: PLACE }} delivery={delivery()} presentation="card" /></Bridge>);
    const chip = await agentChip("ray");
    expect(chip.getAttribute("data-chip")).toBe("agent");
    const body = chip.closest(".lens-comments-markdown")!;
    expect(body.textContent).toContain("with @zed in #ops about m_0123456789abcdef");
    expect(body.textContent).toContain("@box@other-computer");
    expect(body.querySelectorAll(".lens-refchip")).toHaveLength(1);
    // Never a Gateway scope: only the delivery targets' exact agent links.
    const expectedLinks = ["a_ray", "a_triage"];
    let readProjectLinks = false;
    for (const scope of scopes) {
      expect(scope.gateway).toBeUndefined();
      expect(scope.allowPeerAgentLookup).toBeUndefined();
      // Lookup only: no project authority on the scope itself. Before the
      // project read settles it is safe to see an empty exact-link allowlist.
      expect(scope.projectId).toBeUndefined();
      expect(scope.links).toBeUndefined();
      expect(scope.agentLinks?.projectId).toBe("p1");
      const ids = (scope.agentLinks?.links ?? []).map((link) => link.targetId).sort();
      if (ids.length > 0) {
        expect(ids).toEqual(expectedLinks);
        readProjectLinks = true;
      }
    }
    expect(readProjectLinks).toBe(true);
    expect(messageReads).toBe(0);
  });
});

describe("a projectless thread's agent lookup is never file-preview authority (Worker's hold on 13f1aa61)", () => {
  const NOTES = "/home/user/Projects/app/notes.md";
  const PLAN = "/home/user/Projects/app/plan.md";

  async function hoverFileChip(path: string) {
    const chip = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>(".lens-refchip--file")].find((element) => element.textContent === path);
      expect(found).toBeTruthy();
      return found!;
    }, { timeout: 5000 });
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });
    return screen.findByRole("tooltip", {}, { timeout: 3000 });
  }

  it.each([["a plain path", NOTES], ["a bold path", PLAN]])(
    "%s next to a linked agent's mention: the agent is a chip, the file peek reads metadata only",
    async (_label, path) => {
      const thread = await openCommentThread({ kind: "file", v: 1, path: PATH, ...PLACE });
      await appendComment(thread.id, { kind: "note", body: `@ray see ${NOTES} and **${PLAN}** please` });
      render(<Bridge><CommentThreads subject={{ kind: "file", path: PATH, placement: PLACE }} delivery={delivery()} presentation="card" /></Bridge>);
      await agentChip("ray");
      const peek = await hoverFileChip(path);
      await waitFor(() => expect(reads.some(([read]) => read === path)).toBe(true));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const forPath = reads.filter(([read]) => read === path);
      // Metadata only: a size read with no automatic project, never contents or a thumbnail.
      expect(forPath.every(([, bytes, project]) => bytes === 0 && project === undefined)).toBe(true);
      expect(peek.textContent).not.toContain("Secret plan");
    },
  );

  it("a genuinely project-scoped comment keeps its authorized automatic preview", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: `see ${NOTES} please` });
    render(<Bridge><CommentThreads subject={task} delivery={null} presentation="card" /></Bridge>);
    const peek = await hoverFileChip(NOTES);
    await waitFor(() => expect(reads.some(([read, bytes, project]) => read === NOTES && bytes > 0 && project === "p1")).toBe(true));
    await waitFor(() => expect(peek.textContent).toContain("Secret plan"));
  });
});

describe("an @mention sends that comment to the linked agent, plus the owner (Operator 12-10)", () => {
  it("posting a comment with @agent sends it to that agent and the owner; a later comment reaches him only when it mentions him", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    const host = delivery(COORDINATOR.linkId);
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "fyi @ra");
    const option = within(screen.getByRole("listbox", { name: "Mention an agent" })).getByRole("option").textContent ?? "";
    expect(option).toContain("ray");
    expect(option).not.toContain("joins this thread");
    fireEvent.keyDown(field, { key: "Enter" });
    // ray's chip is inside the field, after the owner's leading chip; it notifies, so no
    // "not notified" line under it.
    expect(inField(field)).toEqual([["triage", "true"], ["ray", null]]);
    expect(document.querySelector(".lens-comments-mention-hint")).toBeNull();
    // Slice 4: the thread's ordinary Send, with no join hover (nobody joins).
    const send = await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ });
    expect(send.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    await waitFor(async () => expect(await recipientTargets(thread.id)).toEqual(["a_triage"]));

    // Rule 3 (human-only thread): a follow-up without a mention continues addressing triage and ray.
    host.send.mockClear();
    type(field, "next step");
    fireEvent.click(await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    // One that mentions him again still reaches both once each.
    host.send.mockClear();
    type(field, "next step @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    // A send adds nobody to the thread.
    expect(await recipientTargets(thread.id)).toEqual(["a_triage"]);
  });

  // Slice 4 (Operator 12-09: every @mention is the chip and the route): a typed linked agent's
  // name routes exactly like a picked one; deleting it drops it again.
  it("typing a linked agent's name without picking it routes them like a pick; deleting it drops them", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    const host = delivery(COORDINATOR.linkId);
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "fyi @ray please look");
    expect(await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ })).toBeTruthy();
    // Deleting the typed name drops ray again: only the owner gets it.
    type(field, "fyi please look");
    fireEvent.click(await screen.findByRole("button", { name: "Send to triage" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(COORDINATOR.linkId);
    expect(await recipientTargets(thread.id)).toEqual(["a_triage"]);
    // Typed again and sent: ray gets this comment (nobody joins the thread).
    host.send.mockClear();
    type(field, "fyi @ray take it");
    const send = await screen.findByRole("button", { name: /^Send to (triage and ray|ray and triage)$/ });
    expect(send.getAttribute("title") ?? "").not.toMatch(/later comments|joins/i);
    fireEvent.click(send);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.linkId).sort()).toEqual([RAY.linkId, COORDINATOR.linkId]);
    await waitFor(async () => expect(await recipientTargets(thread.id)).toEqual(["a_triage"]));
  });

  it("picking a linked agent adds nobody and sends nothing until Send (the picker's Save only is retired)", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    const host = delivery();
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "noting @ra");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("noting @ray ");
    expect(inField(field)).toEqual([["ray", null]]);
    // No picker, so no Save only to choose for a comment whose recipients are decided.
    expect(screen.queryByRole("button", { name: /^(Change recipient|Thread recipients)/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save only" })).toBeNull();
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(await recipientTargets(thread.id)).toEqual(["a_triage"]);
  });

  it("an unresolved @name adds nobody", async () => {
    const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
    await appendComment(thread.id, { kind: "note", body: "Is this gate right?" });
    await addCommentRecipient(thread.id, identity(COORDINATOR));
    const host = delivery(COORDINATOR.linkId);
    render(<Bridge><CommentThreads subject={task} delivery={host} presentation="card" /></Bridge>);
    const field = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Comment on TH-1" });
    type(field, "ask @nobody and @raymond about it");
    // no chip for an unresolved name; only the owner's (manager) chip, leading the field.
    expect(inField(field)).toEqual([["triage", "true"]]);
    fireEvent.click(await screen.findByRole("button", { name: "Send to triage" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].linkId).toBe(COORDINATOR.linkId);
    expect(await recipientTargets(thread.id)).toEqual(["a_triage"]);
  });
});
