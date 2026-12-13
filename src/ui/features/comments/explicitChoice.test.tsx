// @vitest-environment jsdom
// Who a comment goes to, through the REAL comments port and runtime bindings,
// with the fake backend behind `window.lensElectron`.
// - Owner's rule (2026-12-10, T-981): "this is just supposed to be a parser:
//   check how many are mentioned, send them all in nexus". A comment goes ONLY
//   to its owner (an exact id: a task's assignee) plus the agents its own text
//   @mentions, resolved from live data AT SEND. A thread's recipient rows never
//   decide (no sticky membership, no admission, no membership proof); a send
//   adds no one to the thread. A name that is not exactly one live agent at
//   Send is not sent and says so; never a namesake by binding.
// - An operation belongs to its owner and refusal epoch: after a refusal and
//   recovery, or on another port, a held save or send hands nothing more to
//   Nexus; a fresh click there works.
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
  removeCommentRecipient,
  type PersistedActionItem,
} from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import type { CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { createRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { CommentThreads } from "./CommentThreads";

const backend = createFakeActionItemsBackend();
const subject: CommentSubjectInput = { kind: "task", taskId: "a1", alias: "T-1", title: "Plan release" };
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string, targetId = `a_${name}`, linkId = `link-${name}`, extra: { source?: string } = {}): CommentDeliveryTarget {
  return {
    linkId, label: name, state: "online",
    recipient: { projectId: "p1", kind: "nexus-agent", source: extra.source ?? SOURCE, targetId },
  };
}
const COORDINATOR = agent("triage");
const WORKER = agent("bravo");
const RAY = agent("ray");
/** The retired join hover (slice 4): no send says anyone joins the thread (Owner 12-10). */
const JOINS = /will receive later comments on this thread/;

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: null, ownerLinkId: null, unavailableReason: null, ...fields, send } as never;
}

function identity(target: CommentDeliveryTarget) {
  const { projectId, kind, source, targetId } = target.recipient;
  return { project_id: projectId, kind, source, target_id: targetId };
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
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

function panel(host: CommentDelivery, port?: CommentsPort) {
  return render(
    <Bridge>
      <CommentThreads subject={subject} delivery={host} presentation="discussion" marks {...(port ? { port } : {})} />
    </Bridge>,
  );
}

/**
 * The open composer's send button, by what it visibly says. Owner 12-10: no sticky
 * membership, so no send's hover ever says that someone joins the thread (the retired
 * slice-4 join hover); that is checked on every button found here.
 */
async function sendButton(text: string) {
  const button = await findSendButton(text);
  expect(button.getAttribute("title") ?? "").not.toMatch(JOINS);
  return button;
}

async function findSendButton(text: string) {
  return waitFor(() => {
    const composers = [...document.querySelectorAll<HTMLElement>(".lens-comments-composer")];
    if (composers.length !== 1) throw new Error(`${composers.length} composers are open`);
    const buttons = within(composers[0]!).getAllByRole("button");
    const button = buttons.find((candidate) => candidate.textContent?.trim() === text);
    if (!button) {
      const read = buttons.map((candidate) => candidate.textContent?.trim()).filter(Boolean).join(" | ");
      throw new Error(`the composer has no button reading "${text}" (it reads: ${read})`);
    }
    return button as HTMLButtonElement;
  });
}

async function savedThread(body = "Is this gate right?") {
  const thread = await openCommentThread({ kind: "task", v: 1, taskId: "a1" });
  await appendComment(thread.id, { kind: "note", body });
  return thread;
}

async function reply(threadAlias: string, body: string) {
  fireEvent.change(await screen.findByRole("textbox", { name: `Comment on ${threadAlias}` }), { target: { value: body } });
}

/** The retired picker and its controls are absent from every composer. */
function noPicker() {
  expect(screen.queryByRole("button", { name: /^(Change recipient|Thread recipients)/ })).toBeNull();
  expect(screen.queryByRole("group", { name: "Send to" })).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
}

async function members(threadId: string): Promise<string[]> {
  const { recipients } = await listCommentRecipients(threadId);
  return recipients.filter((row) => !row.removed_at).map((row) => row.recipient.target_id);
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

describe("a thread's rows never decide who a comment goes to", () => {
  it("a reply goes to the owner plus its own mentions; registered and removed rows are no default; nothing joins the thread", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    const removed = await addCommentRecipient(th.id, identity(WORKER));
    await removeCommentRecipient(th.id, removed.id);
    const host = delivery({ ownerLinkId: RAY.linkId, ownerId: "a_ray" });
    panel(host);
    noPicker();
    await reply("TH-1", "Please look @bravo");
    fireEvent.click(await sendButton("Send to ray and bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["ray", "bravo"]);
    // The send added nobody and admitted nothing: one address write, the thread's rows unchanged.
    expect(wire("comments.recipient_add")).toHaveLength(2);
    expect(wire("comments.entry_admit")).toEqual([]);
    expect(wire("comments.entry_address")).toHaveLength(1);
    expect(await members(th.id)).toEqual(["a_triage"]);

    // The next comment, with no mention, goes to the owner alone: no mention is sticky.
    await reply("TH-1", "And this");
    fireEvent.click(await sendButton("Send to ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(3));
    expect(host.send.mock.calls[2]![0].label).toBe("ray");
  });

  it("no owner and no mention: the comment is only saved, even with rows on the thread", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    panel(host);
    await reply("TH-1", "Just a note");
    fireEvent.click(await sendButton("Save"));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(2));
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_address")).toEqual([]);
  });

  it("a failed read of the thread's rows does not hold the send: it goes to the owner", async () => {
    await savedThread();
    failRecipientReads();
    const host = delivery({ ownerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Still goes");
    fireEvent.click(await sendButton("Send to ray"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0]).toEqual(RAY);
  });
});

describe("a mention is resolved at Send to the one live agent with that name", () => {
  it("a mention whose agent is unlinked by the time Send is pressed gets nothing and says so; the owner still gets it", async () => {
    await savedThread();
    const host = delivery({ ownerLinkId: RAY.linkId });
    const view = panel(host);
    await reply("TH-1", "Over to @bravo");
    await sendButton("Send to ray and bravo");
    // Bravo is unlinked between typing and Send.
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, RAY] }} presentation="discussion" marks />
      </Bridge>,
    );
    fireEvent.click(await sendButton("Send to ray"));
    await screen.findByText("Not sent to @bravo: @bravo isn't a live agent.");
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["ray"]);
  });

  it("after a relink, @worker goes to the agent that is worker at Send, never the one it was typed against", async () => {
    await savedThread();
    const host = delivery();
    const view = panel(host);
    await reply("TH-1", "Over to @bravo");
    await sendButton("Send to bravo");
    const relinked = agent("bravo", "a_bravo_2", "link-bravo-2");
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, relinked, RAY] }} presentation="discussion" marks />
      </Bridge>,
    );
    fireEvent.click(await sendButton("Send to bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0]).toEqual(relinked);
  });

  it("a name two live agents share goes to neither, and says so", async () => {
    await savedThread();
    const twin = agent("bravo", "a_bravo_twin", "link-bravo-twin", { source: "http://other:4100" });
    const host = delivery({ targets: [COORDINATOR, WORKER, twin, RAY], ownerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Over to @bravo");
    fireEvent.click(await sendButton("Send to ray"));
    await screen.findByText("Not sent to @bravo: @bravo matches more than one live agent; it was not sent to them.");
    expect(host.send.mock.calls.map(([target]) => target.label)).toEqual(["ray"]);
  });
});

describe("an operation never outlives its owner or refusal epoch", () => {
  function holdAfter(command: string) {
    const invoke = window.lensElectron!.invoke;
    let reached = false, release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (cmd, args) => {
      const result = await invoke(cmd, args);
      if (cmd === command) { reached = true; await gate; }
      return result;
    });
    return { reached: () => reached, release };
  }

  async function refuseThenRecover(threadId: string) {
    backend.comments.refuse("unknown comment schema");
    act(() => backend.comments.notify(threadId, "recipient_removed"));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Comment on TH-1" })).toBeNull());
    backend.comments.restore();
    act(() => backend.comments.notify(threadId, "recipient_removed"));
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
  }

  it("a membership change on a newly opened thread does not matter: its first comment goes to the owner and adds no one", async () => {
    await savedThread();
    const host = delivery({ ownerLinkId: RAY.linkId });
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const open = port.openThread.bind(port);
    let release!: () => void, opened = "";
    const gate = new Promise<void>(r => { release = r; });
    panel(host, { ...port, openThread: async (...args) => {
      const v = await open(...args); opened = v.id; await gate; return v;
    } });
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"first"}});
    fireEvent.click(await sendButton("Send to ray"));
    await waitFor(() => expect(opened).not.toBe(""));
    await act(async () => {
      const r = await addCommentRecipient(opened, identity(WORKER));
      await removeCommentRecipient(opened, r.id);
      backend.comments.notify(opened, "recipient_removed");
    });
    await act(async () => release());
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0]).toEqual(RAY);
    expect(await members(opened)).toEqual([]);
  });

  it("review: refusal and recovery while opening a thread do not resume its sender", async () => {
    const th = await savedThread();
    const host = delivery({ownerLinkId:RAY.linkId});
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const open = port.openThread.bind(port);
    let release!:()=>void, reached = false;
    const gate = new Promise<void>(r=>release=r);
    panel(host,{...port,openThread:async (...args)=>{ const v=await open(...args); reached=true; await gate; return v; }});
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"not authorised after recovery"}});
    fireEvent.click(await sendButton("Send to ray")); // Owner 12-10: ray is the owner (the task's assignee)
    await waitFor(()=>expect(reached).toBe(true));
    backend.comments.refuse("fixture refusal"); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"First comment of a new comment thread"})).toBeNull());
    backend.comments.restore(); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"First comment of a new comment thread"});
    await act(async()=>release()); await flush(); await flush();
    expect(host.send.mock.calls).toHaveLength(0);
  });

  it("scratch independent: refusal and recovery while checking a new thread do not resume its sender", async () => {
    const th = await savedThread();
    const host = delivery({ownerLinkId:RAY.linkId});
    let release!: (v:null) => void;
    const gate = new Promise<null>(r => release = r);
    const check = vi.fn(() => gate);
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="discussion" marks checkBeforeNew={check} /></Bridge>);
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"not authorised after recovery"}});
    fireEvent.click(await sendButton("Send to ray"));
    await waitFor(()=>expect(check).toHaveBeenCalledOnce());
    backend.comments.refuse("fixture refusal"); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"First comment of a new comment thread"})).toBeNull());
    backend.comments.restore(); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"First comment of a new comment thread"});
    await act(async()=>release(null)); await flush(); await flush();
    expect({ appends: wire("comments.entry_append").length, sends: host.send.mock.calls.length }).toEqual({ appends: 1, sends: 0 });
  });

  it.each([1, 2])("a send held after its address write hands nothing to Nexus after a refusal and recovery (%i mentioned)", async (n) => {
    const th = await savedThread();
    const host = delivery();
    panel(host);
    await reply("TH-1", n === 1 ? "Before refusal @triage" : "Before refusal @triage @bravo");
    const hold = holdAfter("comments.entry_address");
    fireEvent.click(await sendButton(n === 1 ? "Send to triage" : "Send to triage and bravo"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    await refuseThenRecover(th.id);
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each([1, 2])("a held Nexus answer sends to no one else after a refusal and recovery (%i mentioned)", async (n) => {
    const th = await savedThread();
    const host = delivery();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.send.mockImplementation(async () => { await gate; return { status: "accepted", providerId: "lens.nexus", messageId: "m" }; });
    panel(host);
    await reply("TH-1", n === 1 ? "Original send @triage" : "Original send @triage @bravo");
    fireEvent.click(await sendButton(n === 1 ? "Send to triage" : "Send to triage and bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await refuseThenRecover(th.id);
    release();
    await flush(); await flush();
    expect(host.send.mock.calls.length).toBe(1);
  });

  it("a send held on port A never continues on port B with the same ids; a fresh click on B works", async () => {
    await savedThread();
    const host = delivery({ ownerLinkId: COORDINATOR.linkId });
    const portA = createRuntimeCommentsPort(domainCommentsRuntime());
    const view = panel(host, portA);
    await reply("TH-1", "On A");
    const hold = holdAfter("comments.entry_address");
    fireEvent.click(await sendButton("Send to triage"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    const portB = createRuntimeCommentsPort(domainCommentsRuntime());
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={host} presentation="discussion" marks port={portB} />
      </Bridge>,
    );
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    await reply("TH-1", "On B");
    fireEvent.click(await sendButton("Send to triage"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
  });

  it("review-only host preflight cannot restart a send after a refusal and recovery", async () => {
    const th = await savedThread();
    const host = delivery({ownerLinkId:RAY.linkId});
    let release!:()=>void;
    const gate=new Promise<void>(r=>release=r);
    const check=vi.fn(async()=>{await gate;return null});
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="discussion" marks checkBeforeNew={check}/></Bridge>);
    await screen.findByRole("textbox",{name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"old click"}});
    fireEvent.click(await sendButton("Send to ray"));
    await waitFor(()=>expect(check).toHaveBeenCalledTimes(1));
    backend.comments.refuse("fixture refusal"); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"First comment of a new comment thread"})).toBeNull());
    backend.comments.restore(); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"First comment of a new comment thread"});
    await act(async()=>release()); await flush(); await flush();
    expect({appends:wire("comments.entry_append").length,sends:host.send.mock.calls.length}).toEqual({appends:1,sends:0});
  });
});

function failRecipientReads() {
  const invoke = window.lensElectron!.invoke;
  vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (command, args) => {
    if (command === "comments.recipients_list") throw new Error("transient");
    return invoke(command, args);
  });
}

describe("Save only works with no delivery host, and while the delivery loads", () => {
  it.each(["full", "discussion"] as const)("%s: a failed roster read and no host still save", async (presentation) => {
    await savedThread();
    failRecipientReads();
    render(<Bridge><CommentThreads subject={subject} delivery={null} presentation={presentation} /></Bridge>);
    await reply("TH-1", "Kept here");
    const appends = wire("comments.entry_append").length;
    const save = await waitFor(() => {
      const button = screen.getByRole("button", { name: presentation === "full" ? "Send comment on TH-1" : "Save comment" }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      return button;
    });
    fireEvent.click(save);
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(appends + 1));
  });

  it("while the delivery loads, Send waits and Save only saves and sends nothing", async () => {
    await savedThread();
    const host = delivery({ loading: true, ownerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Save this");
    expect((await sendButton("Send")).disabled).toBe(true);
    const appends = wire("comments.entry_append").length;
    fireEvent.click(await sendButton("Save only"));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(appends + 1));
    expect(host.send).not.toHaveBeenCalled();
  });
});
