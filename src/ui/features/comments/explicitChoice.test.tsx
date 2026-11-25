// @vitest-environment jsdom
// Who a comment goes to: the explicit-choice cut (Bravo 2026-11-24). Through the
// REAL comments port and runtime bindings, with the fake backend behind
// `window.lensElectron`.
// - The automatic default is C40 as on b2dfeeb7: the thread's ONE eligible
//   recipient; with no registered recipient (membership known) the project
//   manager, then the assignee, else Save only; several registered: a choice
//   per comment. Unknown or failed membership is not "none".
// - Membership changes only by explicit, durable actions: "Add <name> to
//   thread" and "Remove <name> from thread". Neither sends. A reply never
//   subscribes its author. Choosing a subset for one comment changes nothing.
// - Suggestions (a replier, another thread here, the last agent sent to) are
//   Add chips bound to the exact linked identity: missing, ambiguous or
//   unlinked gives no chip action and no substitute.
// - An operation belongs to its owner and refusal epoch: a held admission or
//   provider answer never resumes after a refusal and recovery, or on another
//   port with the same ids; a fresh click there works.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addCommentRecipient,
  admitComment,
  appendComment,
  listCommentRecipients,
  openCommentThread,
  recordCommentReceipt,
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
const SEVERAL = "Several agents are on this thread. Choose who this comment goes to.";

function delivery(fields: Partial<CommentDelivery> = {}): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async (_target: CommentDeliveryTarget, _message: { text: string; key: string }) =>
    ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  return { targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: null, assigneeLinkId: null, unavailableReason: null, ...fields, send } as never;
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

/** The open composer's send button, by what it visibly says. */
async function sendButton(text: string) {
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

async function checklist() {
  fireEvent.click(await screen.findByRole("button", { name: /^Change recipient/ }));
  return screen.findByRole("group", { name: "Send to" });
}

function closePopover() {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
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

describe("Board's decisive sequence", () => {
  it("EA3: a stale pre-registration read may not durably add Ray",async()=>{
    const th=await savedThread(),host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    let arm=false,held=0,release!:()=>void;const gate=new Promise<void>(r=>release=r);
    const read=port.listRecipientContext!.bind(port);
    panel(host,{...port,listRecipientContext:async(...args)=>{const result=await read(...args);if(arm){held++;await gate}return result}});
    await reply("TH-1","PM only if thread remains empty");const b=await sendButton("Add ray to thread and send");
    arm=true;fireEvent.click(b);await waitFor(()=>expect(held).toBeGreaterThan(0));await flush();await flush();
    await act(async()=>{await addCommentRecipient(th.id,identity(WORKER))});await flush();
    arm=false;await act(async()=>release());await flush();await flush();
    expect({members:(await members(th.id)).sort(),admits:wire("comments.entry_admit").length,sends:host.send.mock.calls.length})
      .toEqual({members:["a_bravo"],admits:0,sends:0});
  });
  it("EA3: a roster unlink during a saved reply's append cannot register the unlinked target",async()=>{
    const th=await savedThread(),host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    let held=false,release!:()=>void;const gate=new Promise<void>(r=>release=r);
    const adapter={...port,appendComment:async(...args:Parameters<typeof port.appendComment>)=>{const saved=await port.appendComment(...args);held=true;await gate;return saved}};
    const {rerender}=panel(host,adapter);await reply("TH-1","Ask PM");fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(held).toBe(true));
    rerender(<Bridge><CommentThreads subject={subject} delivery={delivery({targets:[WORKER],projectManagerLinkId:WORKER.linkId})} port={adapter} presentation="discussion" marks /></Bridge>);
    await flush();release();await flush();await flush();
    expect({members:await members(th.id),adds:wire("comments.recipient_add").length,sends:host.send.mock.calls.length}).toEqual({members:[],adds:0,sends:0});
  });
  it("EA3: a superseded membership snapshot cannot authorize admission",async()=>{
    const th=await savedThread(),host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    let armed=false,held=0,release!:()=>void;
    const gate=new Promise<void>(r=>release=r);
    const boundAdd=port.addRecipient.bind(port),read=port.listRecipientContext!.bind(port);
    panel(host,{...port,
      addRecipient:async(...args)=>{const r=await boundAdd(...args);armed=true;return r},
      listRecipientContext:async(...args)=>{const snapshot=await read(...args);if(armed){held++;await gate}return snapshot;}
    });
    await reply("TH-1","Read the membership at admission");
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(held).toBeGreaterThan(0)); await flush();await flush();
    await act(async()=>{await addCommentRecipient(th.id,identity(WORKER))});
    await flush();await flush();
    await act(async()=>release());await flush();await flush();
    expect({members:(await members(th.id)).sort(),admits:wire("comments.entry_admit").length,sends:host.send.mock.calls.length})
      .toEqual({members:["a_bravo","a_ray"],admits:0,sends:0});
  });
  it("a reply never subscribes; Add and Remove change membership and never send; a subset changes nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    // 1. Bravo replies: nothing is sent and membership stays [triage].
    backend.comments.relayEntry(th.id, {
      body: "I can take it", author: { type: "agent", id: WORKER.recipient.targetId, label: "bravo" }, providerId: "lens.nexus",
    });
    const host = delivery();
    const first = panel(host);
    await reply("TH-1", "Who has this?");
    expect(await sendButton("Send to triage")).toBeTruthy();
    expect(host.send).not.toHaveBeenCalled();
    expect(await members(th.id)).toEqual(["a_triage"]);

    // 2. "Add bravo to thread" sends nothing; after reload both are registered
    //    and there is no automatic group send.
    fireEvent.click(await screen.findByRole("button", { name: "Add bravo to thread (suggested from reply id)" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_triage", "a_bravo"]));
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    first.unmount();
    const second = panel(host);
    await reply("TH-1", "Who has this?");
    expect(await screen.findByLabelText(SEVERAL)).toBeTruthy();
    expect((await sendButton("Send")).disabled).toBe(true);

    // 3. Choose only bravo: one send, to bravo only; both memberships unchanged.
    fireEvent.click(within(await checklist()).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Send to bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].label).toBe("bravo");
    await flush();
    expect(await members(th.id)).toEqual(["a_triage", "a_bravo"]);

    // 4. "Remove bravo from thread" sends nothing; after reload triage is again the sole default.
    fireEvent.click(within(await checklist()).getByRole("button", { name: "Remove bravo from thread" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_triage"]));
    await flush();
    expect(host.send).toHaveBeenCalledTimes(1);
    second.unmount();
    panel(host);
    await reply("TH-1", "Next");
    expect(await sendButton("Send to triage")).toBeTruthy();
    expect(host.send).toHaveBeenCalledTimes(1);
  });

  it("says Add and Remove are durable", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    panel(delivery());
    await reply("TH-1", "Hello");
    const list = await checklist();
    expect(within(list).getByRole("button", { name: "Remove triage from thread" }).getAttribute("title"))
      .toBe("triage will no longer receive later comments on this thread");
    expect(within(list).getByRole("button", { name: "Add bravo to thread" }).getAttribute("title"))
      .toBe("bravo will receive later comments on this thread");
  });
});

describe("suggestions bind to the exact linked identity", () => {
  it("scratch independent: a script namesake cannot inherit an offered chip across a relink", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    backend.comments.storeEntry(th.id, { kind: "reply", source: "local_script", body: "Seen", author: { type: "agent", label: "bravo", id: "bravo" } });
    const host = delivery();
    const view = panel(host);
    await reply("TH-1", "Draft");
    const name = "Add bravo to thread (suggested from reply name)";
    await screen.findByRole("button", { name });
    const replacement = agent("bravo", "a_bravo_2", "link-bravo-2", { source: "http://127.0.0.1:4200" });
    view.rerender(<Bridge><CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, replacement] }} presentation="discussion" marks /></Bridge>);
    const chip = screen.queryByRole("button", {name});
    if (chip) { fireEvent.click(chip); await flush(); }
    expect(await members(th.id)).toEqual(["a_triage"]);
  });
  it("scratch independent: a held host preflight cannot send to a choice unlinked while waiting", async () => {
    let release!: (v: null) => void;
    const waiting = new Promise<null>((r) => { release = r });
    const check = vi.fn(() => waiting);
    const host = delivery({projectManagerLinkId: WORKER.linkId});
    const show = (delivery: CommentDelivery) => <Bridge><CommentThreads subject={subject} delivery={delivery} presentation="discussion" marks checkBeforeNew={check} /></Bridge>;
    const view = render(show(host));
    fireEvent.change(await screen.findByRole("textbox", {name:"Start a comment thread"}), {target:{value:"draft"}});
    const list = await checklist();
    fireEvent.click(within(list).getByRole("checkbox",{name:"bravo"}));
    fireEvent.click(within(list).getByRole("checkbox",{name:"bravo"}));
    closePopover();
    fireEvent.click(await sendButton("Add bravo to thread and send"));
    await waitFor(() => expect(check).toHaveBeenCalled());
    view.rerender(show({...host, targets:[COORDINATOR]}));
    await act(async () => release(null));
    await flush(); await flush();
    expect([host.send.mock.calls.length,wire("comments.recipient_add").length]).toEqual([0,0]);
  });
  it("scratch: no newly rendered chip for a different source after relink", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    backend.comments.relayEntry(th.id, { body: "Seen", author: { type: "agent", id: WORKER.recipient.targetId, label: "bravo" }, providerId: "lens.nexus" });
    const host = delivery();
    const view = panel(host);
    await reply("TH-1", "Draft");
    await screen.findByRole("button", { name: "Add bravo to thread (suggested from reply id)" });
    const newSource = agent("other bravo", WORKER.recipient.targetId, "other-link", { source: "local-new-source" });
    view.rerender(<Bridge><CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, newSource] }} presentation="discussion" marks /></Bridge>);
    expect(screen.queryByRole("button", {name: "Add other bravo to thread (suggested from reply id)"})?.getAttribute("aria-label") ?? null).toBeNull();
  });
  it("scratch: multiple registered even if only one linked still requires a choice", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    panel(delivery({targets: [COORDINATOR]}));
    await reply("TH-1", "Draft");
    await flush();
    expect(screen.queryByRole("button", {name:"Send to triage"})?.getAttribute("aria-label") ?? null).toBeNull();
  });
  it("scratch: explicit choice made among members does not re-enroll a removed sole member", async () => {
    const th = await savedThread();
    const boardBb = await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    panel(host);
    await reply("TH-1", "Draft");
    await sendButton("Send to bravo");
    const list = await checklist();
    fireEvent.click(within(list).getByRole("button", { name: "Save only" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    await act(async () => { await removeCommentRecipient(th.id, boardBb.id); });
    await waitFor(async () => expect(await members(th.id)).toEqual([]));
    await flush();
    await flush();
    expect(screen.queryByRole("button", {name:"Send to bravo"})?.getAttribute("title") ?? null).toBeNull();
  });
  it("a missing, ambiguous or unlinked suggestion offers no action and sends or adds nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    // A script reply whose name no linked agent has: missing.
    backend.comments.storeEntry(th.id, { kind: "reply", source: "local_script", body: "Hm", author: { type: "agent", label: "zed", id: "zed" } });
    // A relay reply whose agent id two linked agents share (another source): ambiguous.
    backend.comments.relayEntry(th.id, { body: "Seen", author: { type: "agent", id: "a_twin", label: "twin" }, providerId: "lens.nexus" });
    // Another thread on this subject whose recipient is not linked here: unlinked.
    const other = await savedThread("Other");
    await addCommentRecipient(other.id, { ...identity(RAY), target_id: "a_gone" });
    const twinA = agent("twin", "a_twin", "link-twin-a");
    const twinB = agent("twin", "a_twin", "link-twin-b", { source: "http://127.0.0.1:4200" });
    const host = delivery({ targets: [COORDINATOR, WORKER, twinA, twinB] });
    const addsBefore = wire("comments.recipient_add").length;
    panel(host);
    fireEvent.click(await screen.findByRole("button", { name: "Reply to TH-1" }));
    await reply("TH-1", "Hello");
    await sendButton("Send to triage");
    expect(screen.queryByRole("button", { name: /^Add zed to thread/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Add twin to thread \(/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Add a_gone to thread/ })).toBeNull();
    expect(wire("comments.recipient_add")).toHaveLength(addsBefore);
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a suggestion whose agent is unlinked by the time it is pressed adds no one, never a namesake", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    backend.comments.relayEntry(th.id, { body: "Seen", author: { type: "agent", id: WORKER.recipient.targetId, label: "bravo" }, providerId: "lens.nexus" });
    const host = delivery();
    const addsBefore = wire("comments.recipient_add").length;
    const view = panel(host);
    await reply("TH-1", "Hello");
    const chip = await screen.findByRole("button", { name: "Add bravo to thread (suggested from reply id)" });
    // Bravo is unlinked; a namesake on another source is linked now.
    const namesake = agent("bravo", "a_bravo", "link-bravo-2", { source: "http://127.0.0.1:4200" });
    view.rerender(
      <Bridge>
        <CommentThreads subject={subject} delivery={{ ...host, targets: [COORDINATOR, namesake] }} presentation="discussion" marks />
      </Bridge>,
    );
    fireEvent.click(chip);
    await flush();
    expect(wire("comments.recipient_add")).toHaveLength(addsBefore);
    expect(await members(th.id)).toEqual(["a_triage"]);
  });
});

describe("unknown is never none", () => {
  it("review: an explicit one-comment choice cannot subscribe a removed agent", async () => {
    const th = await savedThread();
    const b = await addCommentRecipient(th.id, identity(WORKER));
    const t = await addCommentRecipient(th.id, identity(COORDINATOR));
    const host = delivery(); panel(host);
    await reply("TH-1", "bravo only, already on thread");
    fireEvent.click(within(await checklist()).getByRole("checkbox", {name:"bravo"})); closePopover();
    await sendButton("Send to bravo");
    await act(async () => { await removeCommentRecipient(th.id,b.id); await removeCommentRecipient(th.id,t.id); });
    await flush(); await flush();
    const old = screen.queryByRole("button",{name:"Send to bravo"}) as HTMLButtonElement | null;
    if (old && !old.disabled) fireEvent.click(old);
    await flush(); await flush();
    expect([await members(th.id), host.send.mock.calls.length]).toEqual([[],0]);
  });
  it("review: an active-only membership port cannot establish the PM was not removed", async () => {
    const th=await savedThread();
    const r = await addCommentRecipient(th.id,identity(RAY)); await removeCommentRecipient(th.id,r.id);
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    panel(delivery({projectManagerLinkId:RAY.linkId}), {...port,listRecipientContext:undefined});
    await reply("TH-1","private");
    await flush();
    expect(screen.queryByRole("button",{name:"Send to ray"})).toBeNull();
  });
  it("a removed project manager and a failed membership read: no automatic send and no saved-row shortcut", async () => {
    const th = await savedThread();
    const pm = await addCommentRecipient(th.id, identity(RAY));
    await removeCommentRecipient(th.id, pm.id);
    const invoke = window.lensElectron!.invoke;
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (command, args) => {
      if (command === "comments.recipients_list") throw new Error("transient read failure");
      return invoke(command, args);
    });
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Who?");
    const button = await sendButton("Send");
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("a removed project manager stays out of the default when membership is known", async () => {
    const th = await savedThread();
    const pm = await addCommentRecipient(th.id, identity(RAY));
    await removeCommentRecipient(th.id, pm.id);
    panel(delivery({ projectManagerLinkId: RAY.linkId }));
    await reply("TH-1", "Who?");
    expect(await sendButton("Save")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
  });

  it("several registered recipients require a choice: no group send, no substitute manager", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "For whom?");
    expect(await screen.findByLabelText(SEVERAL)).toBeTruthy();
    const button = await sendButton("Send");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
  });
});

describe("an operation never outlives its owner or refusal epoch", () => {
  it("review: removal on a newly opened thread before its open reply is not adopted as first-send authority", async () => {
    await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const open = port.openThread.bind(port);
    let release!: () => void, opened = "";
    const gate = new Promise<void>(r => { release = r; });
    panel(host, { ...port, openThread: async (...args) => {
      const v = await open(...args); opened = v.id; await gate; return v;
    } });
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"saved with no recipient"}});
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(() => expect(opened).not.toBe(""));
    await act(async () => {
      const r = await addCommentRecipient(opened, identity(RAY));
      await removeCommentRecipient(opened, r.id);
      backend.comments.notify(opened, "recipient_removed");
    });
    await flush();
    expect(await members(opened)).toEqual([]);
    await act(async () => release()); await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(await members(opened)).toEqual([]);
  });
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

  it("review: refusal and recovery while opening a thread do not resume its sender", async () => {
    const th = await savedThread();
    const host = delivery({projectManagerLinkId:RAY.linkId});
    const port = createRuntimeCommentsPort(domainCommentsRuntime());
    const open = port.openThread.bind(port);
    let release!:()=>void, reached = false;
    const gate = new Promise<void>(r=>release=r);
    panel(host,{...port,openThread:async (...args)=>{ const v=await open(...args); reached=true; await gate; return v; }});
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"not authorised after recovery"}});
    fireEvent.click(await sendButton("Add ray to thread and send")); // adapted locator only (ruling 1): a first send that adds ray says so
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
    const host = delivery({projectManagerLinkId:RAY.linkId});
    let release!: (v:null) => void;
    const gate = new Promise<null>(r => release = r);
    const check = vi.fn(() => gate);
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="discussion" marks checkBeforeNew={check} /></Bridge>);
    await screen.findByRole("textbox", {name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"not authorised after recovery"}});
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(check).toHaveBeenCalledOnce());
    backend.comments.refuse("fixture refusal"); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"First comment of a new comment thread"})).toBeNull());
    backend.comments.restore(); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"First comment of a new comment thread"});
    await act(async()=>release(null)); await flush(); await flush();
    expect(host.send.mock.calls).toHaveLength(0);
  });

  it.each([1, 2])("a held admission never resumes after a refusal and recovery (%i chosen)", async (n) => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    if (n === 2) await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    panel(host);
    await reply("TH-1", "Before refusal");
    if (n === 2) {
      const list = await checklist();
      fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
      fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
      closePopover();
    }
    const hold = holdAfter("comments.entry_admit");
    fireEvent.click(await sendButton(n === 1 ? "Send to triage" : "Send to triage and bravo"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    await refuseThenRecover(th.id);
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
  });

  it.each([1, 2])("a held provider answer writes no receipt and sends to no one else after a refusal and recovery (%i chosen)", async (n) => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    if (n === 2) await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.send.mockImplementation(async () => { await gate; return { status: "accepted", providerId: "lens.nexus", messageId: "m" }; });
    panel(host);
    await reply("TH-1", "Original send");
    if (n === 2) {
      const list = await checklist();
      fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
      fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
      closePopover();
    }
    fireEvent.click(await sendButton(n === 1 ? "Send to triage" : "Send to triage and bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    await refuseThenRecover(th.id);
    release();
    await flush(); await flush();
    expect({ sends: host.send.mock.calls.length, receipts: wire("comments.receipt_record").length }).toEqual({ sends: 1, receipts: 0 });
  });

  it("a held admission on port A never resumes on port B with the same ids; a fresh click on B works", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    const host = delivery();
    const portA = createRuntimeCommentsPort(domainCommentsRuntime());
    const view = panel(host, portA);
    await reply("TH-1", "On A");
    const hold = holdAfter("comments.entry_admit");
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
});

describe("the zero-membership default is said to be durable", () => {
  it("a thread with no recipient goes to the project manager, and the button says the manager stays on it", async () => {
    await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "First ask");
    // Adapted (ruling 1): the add is on the visible action, not only its hover text.
    const button = await sendButton("Add ray to thread and send");
    expect(button.getAttribute("title") ?? "").toContain("ray will receive later comments on this thread");
  });
});

// Kept for the receipt plumbing used above.
void admitComment;
void recordCommentReceipt;

// Lane controls for the explicit-choice successor (Bravo held 9371267e). Bravo's
// five "independent panel probes" (witnesses/explicit-choice-hold/panels)
// PASSED on the held pin: each one demonstrated a defect. They are inverted
// here to say what his rulings require; each is red on the held pin.
const UNKNOWN = "Lens could not read who this thread goes to. Save only, or try again.";
const CHOOSE_AGAIN = "An agent you chose is no longer linked to this project. Choose who it goes to again.";

function failRecipientReads() {
  const invoke = window.lensElectron!.invoke;
  vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (command, args) => {
    if (command === "comments.recipients_list") throw new Error("transient");
    return invoke(command, args);
  });
}

describe("Board's panel probes, inverted", () => {
  it("A: two registered and only board linked: no default send; an explicit choice of board sends to board only", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery({ targets: [WORKER, RAY], projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "Unchosen");
    expect(await screen.findByLabelText(SEVERAL)).toBeTruthy();
    expect((await sendButton("Send")).disabled).toBe(true);
    fireEvent.click(within(await checklist()).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Send to bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(host.send.mock.calls[0]![0].label).toBe("bravo");
    expect(await members(th.id)).toEqual(["a_triage", "a_bravo"]);
  });

  it("B: the full panel reaches the shared audience controls: a group choice, Add and Remove", async () => {
    const th = await savedThread();
    for (const who of [COORDINATOR, WORKER]) await addCommentRecipient(th.id, identity(who));
    const host = delivery({ targets: [COORDINATOR, WORKER, RAY] });
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="full" /></Bridge>);
    await reply("TH-1", "Pick");
    await screen.findByText(SEVERAL);
    expect((screen.getByRole("combobox", { name: "Send to" }) as HTMLSelectElement).multiple).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: /^Thread recipients/ }));
    const list = await screen.findByRole("group", { name: "Send to" });
    fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    fireEvent.click(within(list).getByRole("button", { name: "Add ray to thread" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_triage", "a_bravo", "a_ray"]));
    expect(host.send).not.toHaveBeenCalled();
    closePopover();
    fireEvent.click(await screen.findByRole("button", { name: "Send comment on TH-1 to triage and bravo" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(host.send.mock.calls.map(([target]) => target.label).sort()).toEqual(["bravo", "triage"]);
    fireEvent.click(await screen.findByRole("button", { name: /^Thread recipients/ }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Send to" })).getByRole("button", { name: "Remove ray from thread" }));
    await waitFor(async () => expect(await members(th.id)).toEqual(["a_triage", "a_bravo"]));
    expect(host.send).toHaveBeenCalledTimes(2);
  });

  it("C: a failed roster read with no linked agent still offers Save only, which saves and sends nothing", async () => {
    await savedThread();
    failRecipientReads();
    const host = delivery({ targets: [] });
    panel(host);
    await reply("TH-1", "Save this");
    await screen.findByLabelText(UNKNOWN);
    expect((await sendButton("Send")).disabled).toBe(true);
    const appends = wire("comments.entry_append").length;
    fireEvent.click(await sendButton("Save only"));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(appends + 1));
    expect(host.send).not.toHaveBeenCalled();
  });

  it("D: a failed roster read never reads as an empty thread inside the compact picker", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(WORKER));
    failRecipientReads();
    panel(delivery());
    await reply("TH-1", "Save this");
    await screen.findByLabelText(UNKNOWN);
    const list = await checklist();
    expect(within(list).queryByText("No one is on this thread yet.")).toBeNull();
    expect(within(list).getByText("Lens could not read who this thread goes to.")).toBeTruthy();
  });

  it("E: removing the explicitly chosen member never turns the choice into an add-and-send", async () => {
    const th = await savedThread();
    const member = await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    panel(host);
    await reply("TH-1", "For Bravo");
    await sendButton("Send to bravo");
    const group = await checklist();
    fireEvent.click(within(group).getByRole("checkbox", { name: "bravo" }));
    fireEvent.click(within(group).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    await act(async () => { await removeCommentRecipient(th.id, member.id); });
    await waitFor(async () => expect(await members(th.id)).toEqual([]));
    await flush(); await flush();
    expect(await screen.findByLabelText(CHOOSE_AGAIN)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add bravo to thread and send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send to bravo" })).toBeNull();
    const button = await sendButton("Send");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(await members(th.id)).toEqual([]);
  });
});

describe("ruling 1: a first send that adds someone says so on a visible action", () => {
  it("a known-empty thread offers the manager as \"Add ray to thread and send\"; it adds ray and sends once", async () => {
    const th = await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "First ask");
    expect(screen.queryByRole("button", { name: "Send to ray" })).toBeNull();
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(await members(th.id)).toEqual(["a_ray"]);
  });

  it("a new thread's first comment to the manager is \"Add ray to thread and send\"", async () => {
    await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    fireEvent.click(screen.getByRole("button", { name: "New comment thread" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "First comment of a new comment thread" }), { target: { value: "Fresh" } });
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
  });

  it("the saved-row action on a known-empty thread names the add and sends that comment, with no duplicate", async () => {
    const th = await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await screen.findByRole("textbox", { name: "Comment on TH-1" });
    expect(screen.queryByRole("button", { name: "Send TH-1#1 to ray" })).toBeNull();
    const appends = wire("comments.entry_append").length;
    fireEvent.click(await screen.findByRole("button", { name: "Add ray to thread and send TH-1#1" }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    expect(wire("comments.entry_append")).toHaveLength(appends);
    expect(await members(th.id)).toEqual(["a_ray"]);
  });

  it("with removals unknown (no context read), the manager is not offered; Save only stays", async () => {
    const th = await savedThread();
    const r = await addCommentRecipient(th.id, identity(RAY));
    await removeCommentRecipient(th.id, r.id);
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host, { ...port, listRecipientContext: undefined });
    await reply("TH-1", "private");
    await flush();
    expect(screen.queryByRole("button", { name: "Add ray to thread and send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add ray to thread and send TH-1#1" })).toBeNull();
    const appends = wire("comments.entry_append").length;
    fireEvent.click(await sendButton("Save only"));
    await waitFor(() => expect(wire("comments.entry_append")).toHaveLength(appends + 1));
    expect(host.send).not.toHaveBeenCalled();
  });
});

describe("ruling 2: Save only works in either view with no delivery host", () => {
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
});

describe("one authority from the original click", () => {
  it("review-only failed registration retry does not add stale choice to a nonempty thread",async()=>{
    const th=await savedThread();
    const host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    let failed=false;
    panel(host,{...port,addRecipient:async(...args)=>{if(!failed){failed=true;throw Error("registration failed")}return port.addRecipient(...args)}});
    await reply("TH-1","reply for ray");
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await screen.findByRole("button",{name:"Send TH-1#2 to ray again"});
    await act(async()=>{await addCommentRecipient(th.id,identity(WORKER))});
    await sendButton("Send to bravo");
    const stale=screen.queryByRole("button",{name:"Send TH-1#2 to ray again"});
    if(stale) {fireEvent.click(stale);await flush();await flush();}
    expect({members:await members(th.id),sends:host.send.mock.calls.length}).toEqual({members:["a_bravo"],sends:0});
  });
  it("review-only new thread changed before open answers does not register default",async()=>{
    await savedThread();
    const host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    let release!:()=>void,opened="";
    const gate=new Promise<void>(r=>release=r);
    panel(host,{...port,openThread:async(...args)=>{const result=await port.openThread(...args);opened=result.id;await gate;return result}});
    await screen.findByRole("textbox",{name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"before membership"}});
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(opened).not.toBe(""));
    await act(async()=>{await addCommentRecipient(opened,identity(WORKER))});
    await flush();
    await act(async()=>release());await flush();await flush();
    expect({members:await members(opened),sends:host.send.mock.calls.length}).toEqual({members:["a_bravo"],sends:0});
  });
  it("review-only expired accepted provider answer is a per-recipient issue",async()=>{
    const th=await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    const host=delivery();
    let release!:()=>void;
    const gate=new Promise<void>(r=>release=r);
    host.send.mockImplementation(async()=>{await gate;return {status:"accepted",providerId:"lens.nexus",messageId:"known"}});
    panel(host);
    await reply("TH-1","accepted without receipt");
    const list=await checklist();
    fireEvent.click(within(list).getByRole("checkbox",{name:"triage"}));
    fireEvent.click(within(list).getByRole("checkbox",{name:"bravo"}));
    closePopover();
    fireEvent.click(await sendButton("Send to triage and bravo"));
    await waitFor(()=>expect(host.send).toHaveBeenCalledTimes(1));
    backend.comments.refuse("fixture refusal");act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"Comment on TH-1"})).toBeNull());
    backend.comments.restore();act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"Comment on TH-1"});
    await act(async()=>release());await flush();await flush();
    const records=await screen.findByRole("list",{name:"Delivery records for TH-1#2"});
    const whole=screen.queryByRole("button",{name:"Send TH-1#2 to triage, bravo again"});
    if(whole) {fireEvent.click(whole);await flush();await flush();}
    expect({perRecipient:!!within(records).queryByText("Receipt unavailable"),wholeRetry:!!whole, sends:host.send.mock.calls.length}).toEqual({perRecipient:true,wholeRetry:false,sends:1});
  });
  it("review-only host preflight cannot restart a send after a refusal and recovery", async () => {
    const th = await savedThread();
    const host = delivery({projectManagerLinkId:RAY.linkId});
    let release!:()=>void;
    const gate=new Promise<void>(r=>release=r);
    const check=vi.fn(async()=>{await gate;return null});
    render(<Bridge><CommentThreads subject={subject} delivery={host} presentation="discussion" marks checkBeforeNew={check}/></Bridge>);
    await screen.findByRole("textbox",{name:"Comment on TH-1"});
    fireEvent.click(screen.getByRole("button",{name:"New comment thread"}));
    fireEvent.change(await screen.findByRole("textbox",{name:"First comment of a new comment thread"}),{target:{value:"old click"}});
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(check).toHaveBeenCalledTimes(1));
    backend.comments.refuse("fixture refusal"); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await waitFor(()=>expect(screen.queryByRole("textbox",{name:"First comment of a new comment thread"})).toBeNull());
    backend.comments.restore(); act(()=>backend.comments.notify(th.id,"recipient_removed"));
    await screen.findByRole("textbox",{name:"First comment of a new comment thread"});
    await act(async()=>release()); await flush(); await flush();
    expect({appends:wire("comments.entry_append").length,sends:host.send.mock.calls.length}).toEqual({appends:1,sends:0});
  });
  it("review-only external membership change while registering first target blocks admission", async()=>{
    const th=await savedThread();
    const host=delivery({projectManagerLinkId:RAY.linkId});
    const port=createRuntimeCommentsPort(domainCommentsRuntime())!;
    const add=port.addRecipient.bind(port);
    let release!:()=>void,reached=false;
    const gate=new Promise<void>(r=>release=r);
    panel(host,{...port,addRecipient:async(...args)=>{const result=await add(...args);reached=true;await gate;return result}});
    await reply("TH-1","Changed before admission");
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(()=>expect(reached).toBe(true));
    await act(async()=>{await addCommentRecipient(th.id,identity(WORKER))});
    await flush();
    await act(async()=>release()); await flush(); await flush();
    expect({admits:wire("comments.entry_admit").length,sends:host.send.mock.calls.length}).toEqual({admits:0,sends:0});
  });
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

  it("a membership change while the comment is being saved keeps the saved comment and adds or sends nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    panel(host);
    await reply("TH-1", "Held save");
    const hold = holdAfter("comments.entry_append");
    fireEvent.click(await sendButton("Send to bravo"));
    await waitFor(() => expect(hold.reached()).toBe(true));
    await act(async () => { await addCommentRecipient(th.id, identity(COORDINATOR)); });
    const adds = wire("comments.recipient_add").length;
    hold.release();
    await flush(); await flush();
    expect(host.send).not.toHaveBeenCalled();
    expect(wire("comments.entry_admit")).toHaveLength(0);
    expect(wire("comments.recipient_add")).toHaveLength(adds);
    expect(await members(th.id)).toEqual(["a_bravo", "a_triage"]);
  });

  it("a several-recipient Retry keeps the rows it registered: it never adds again", async () => {
    const th = await savedThread();
    const host = delivery();
    const invoke = window.lensElectron!.invoke;
    let admits = 0;
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd === "comments.entry_admit" && admits++ === 0) throw new Error("admission hiccup");
      return invoke(cmd, args);
    });
    panel(host);
    await reply("TH-1", "To both");
    const list = await checklist();
    fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Add triage and bravo to thread and send"));
    const retry = await screen.findByRole("button", { name: "Send TH-1#2 to triage, bravo again" });
    const adds = wire("comments.recipient_add").length;
    expect(adds).toBe(2);
    fireEvent.click(retry);
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    expect(wire("comments.recipient_add")).toHaveLength(adds);
    expect(await members(th.id)).toEqual(["a_triage", "a_bravo"]);
  });

  it("an accepted send whose receipt could not be written says Receipt unavailable for that recipient; Retry resends only it, same key", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(COORDINATOR));
    await addCommentRecipient(th.id, identity(WORKER));
    const host = delivery();
    const invoke = window.lensElectron!.invoke;
    let receipts = 0;
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd === "comments.receipt_record" && ++receipts === 2) throw new Error("disk busy");
      return invoke(cmd, args);
    });
    panel(host);
    await reply("TH-1", "To both");
    const list = await checklist();
    fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Send to triage and bravo"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(2));
    const records = await screen.findByRole("list", { name: "Delivery records for TH-1#2" });
    await waitFor(() => expect(within(records).getByText("Receipt unavailable")).toBeTruthy());
    expect(within(records).queryByText(/No receipt yet/)).toBeNull();
    const failed = host.send.mock.calls[1]!;
    const other = failed[0].label === "bravo" ? "triage" : "bravo";
    fireEvent.click(within(records).getByRole("button", { name: `Send TH-1#2 to ${failed[0].label} again` }));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(3));
    expect(host.send.mock.calls[2]![0].label).toBe(failed[0].label);
    expect(host.send.mock.calls[2]![1].key).toBe(failed[1].key);
    expect(host.send.mock.calls.filter(([target]) => target.label === other)).toHaveLength(1);
  });
});

// Explicit-choice successor 4 (Bravo's hold of 03d3eeec). In every negative
// case the saved comment stays, the row asks for a current choice (no
// Retry), nothing is sent and no receipt is written.
describe("successor 4: the click's exact link, the whole chosen set, the local generation", () => {
  const BOARD_L2 = agent("bravo", "a_bravo", "link-bravo-2");
  const RAY_L2 = agent("ray", "a_ray", "link-ray-2");
  const RESELECT = /Choose who it goes to again/;
  /** The rows' stop notices, as their marks say them (hover text). */
  const rowIssues = () =>
    [...document.querySelectorAll(".lens-comments-delivery-mark")].map((mark) => mark.getAttribute("title") ?? "");
  const saved = (threadId: string) => backend.comments.threads.get(threadId)!.entries.length;
  const stopped = async (threadId: string, ...hosts: Array<{ send: ReturnType<typeof vi.fn> }>) => {
    await waitFor(() => expect(rowIssues().some((text) => RESELECT.test(text))).toBe(true));
    expect(screen.queryByRole("button", { name: /^Send TH-1#2 to .* again$/ })).toBeNull();
    return {
      admits: wire("comments.entry_admit").length,
      sends: hosts.reduce((count, host) => count + host.send.mock.calls.length, 0),
      receipts: wire("comments.receipt_record").length,
      saved: saved(threadId),
    };
  };
  const NOTHING = { admits: 0, sends: 0, receipts: 0, saved: 2 };
  /** A port whose append is held until released (the comment is saved first). */
  function heldAppend() {
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    const hold = { held: false, release: () => {} };
    const gate = new Promise<void>((resolve) => (hold.release = resolve));
    const adapter: CommentsPort = {
      ...port,
      appendComment: async (...args: Parameters<typeof port.appendComment>) => {
        const result = await port.appendComment(...args);
        hold.held = true;
        await gate;
        return result;
      },
    };
    return { adapter, hold };
  }
  const rerendered = (host: CommentDelivery, port?: CommentsPort) => (
    <Bridge><CommentThreads subject={subject} delivery={host} presentation="discussion" marks {...(port ? { port } : {})} /></Bridge>
  );

  it("1: a registered member's first send whose link was replaced (same identity) admits nothing", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(WORKER));
    const { adapter, hold } = heldAppend();
    const host = delivery();
    const { rerender } = panel(host, adapter);
    await reply("TH-1", "For Bravo");
    fireEvent.click(await sendButton("Send to bravo"));
    await waitFor(() => expect(hold.held).toBe(true));
    const relinked = delivery({ targets: [COORDINATOR, BOARD_L2, RAY] });
    rerender(rerendered(relinked, adapter));
    await flush(); hold.release(); await flush(); await flush();
    expect(await stopped(th.id, host, relinked)).toEqual(NOTHING);
  });

  it("1: a Retry after the add succeeded and the admission failed keeps the click's link: replaced since, nothing is admitted", async () => {
    const th = await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    const invoke = window.lensElectron!.invoke;
    let admits = 0;
    vi.spyOn(window.lensElectron!, "invoke").mockImplementation(async (cmd, args) => {
      if (cmd === "comments.entry_admit" && admits++ === 0) throw new Error("admission hiccup");
      return invoke(cmd, args);
    });
    const { rerender } = panel(host);
    await reply("TH-1", "First ask");
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await screen.findByRole("button", { name: "Send TH-1#2 to ray again" });
    expect(await members(th.id)).toEqual(["a_ray"]);
    const relinked = delivery({ targets: [COORDINATOR, WORKER, RAY_L2], projectManagerLinkId: RAY_L2.linkId });
    rerender(rerendered(relinked));
    await flush();
    fireEvent.click(await screen.findByRole("button", { name: "Send TH-1#2 to ray again" }));
    await flush(); await flush();
    expect(await stopped(th.id, host, relinked)).toEqual(NOTHING);
  });

  it("1: each NEW store write carries the click's exact link (id and identity)", async () => {
    const th = await savedThread();
    const host = delivery({ projectManagerLinkId: RAY.linkId });
    panel(host);
    await reply("TH-1", "First ask");
    fireEvent.click(await sendButton("Add ray to thread and send"));
    await waitFor(() => expect(host.send).toHaveBeenCalledTimes(1));
    const proof = [{ link_id: RAY.linkId, recipient: identity(RAY) }];
    expect(wire("comments.recipient_add")[0]).toMatchObject({ thread_id: th.id, expected_links: proof });
    expect(wire("comments.entry_admit")[0]).toMatchObject({ expected_links: proof });
  });

  it("2: two unregistered picks, one unlinked during the append: nobody is added", async () => {
    const th = await savedThread();
    const { adapter, hold } = heldAppend();
    const host = delivery();
    const { rerender } = panel(host, adapter);
    await reply("TH-1", "To both");
    const list = await checklist();
    fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Add triage and bravo to thread and send"));
    await waitFor(() => expect(hold.held).toBe(true));
    const unlinked = delivery({ targets: [COORDINATOR, RAY] });
    rerender(rerendered(unlinked, adapter));
    await flush(); hold.release(); await flush(); await flush();
    expect(await stopped(th.id, host, unlinked)).toEqual(NOTHING);
    expect({ members: await members(th.id), adds: wire("comments.recipient_add").length }).toEqual({ members: [], adds: 0 });
  });

  /** Two unregistered picks whose FIRST registration is held until released. */
  async function heldFirstAdd() {
    const th = await savedThread();
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    const add = port.addRecipient.bind(port);
    const hold = { held: false, release: () => {} };
    const gate = new Promise<void>((resolve) => (hold.release = resolve));
    const adapter: CommentsPort = {
      ...port,
      addRecipient: async (...args: Parameters<typeof port.addRecipient>) => {
        const result = await add(...args);
        if (!hold.held) { hold.held = true; await gate; }
        return result;
      },
    };
    const host = delivery();
    const view = panel(host, adapter);
    await reply("TH-1", "To both");
    const list = await checklist();
    fireEvent.click(within(list).getByRole("checkbox", { name: "triage" }));
    fireEvent.click(within(list).getByRole("checkbox", { name: "bravo" }));
    closePopover();
    fireEvent.click(await sendButton("Add triage and bravo to thread and send"));
    await waitFor(() => expect(hold.held).toBe(true));
    return { th, adapter, hold, host, view };
  }

  it("2: the first pick unlinked between registrations: no further add and no admission (its own add stays)", async () => {
    const { th, adapter, hold, host, view } = await heldFirstAdd();
    const unlinked = delivery({ targets: [WORKER, RAY] });
    view.rerender(rerendered(unlinked, adapter));
    await flush(); hold.release(); await flush(); await flush();
    expect(await stopped(th.id, host, unlinked)).toEqual(NOTHING);
    expect({ members: await members(th.id), adds: wire("comments.recipient_add").map((args) => (args.recipient as { target_id: string }).target_id) })
      .toEqual({ members: ["a_triage"], adds: ["a_triage"] });
  });

  it("2: a membership change between registrations: no further add and no admission", async () => {
    const { th, hold, host } = await heldFirstAdd();
    await act(async () => { await addCommentRecipient(th.id, identity(RAY)); });
    await flush(); hold.release(); await flush(); await flush();
    await waitFor(() => expect(rowIssues().some((text) => RESELECT.test(text))).toBe(true));
    expect({
      members: (await members(th.id)).sort(),
      adds: wire("comments.recipient_add").map((args) => (args.recipient as { target_id: string }).target_id),
      admits: wire("comments.entry_admit").length,
      sends: host.send.mock.calls.length,
    }).toEqual({ members: ["a_ray", "a_triage"], adds: ["a_triage", "a_ray"], admits: 0, sends: 0 });
  });

  it("3: a proof read pending across a local Remove that failed without an event is renewed before admission", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(WORKER));
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    const read = port.listRecipientContext!.bind(port);
    let arm = false;
    let held = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const adapter: CommentsPort = {
      ...port,
      listRecipientContext: async (...args: Parameters<NonNullable<typeof port.listRecipientContext>>) => {
        const result = await read(...args);
        if (arm) { held += 1; await gate; }
        return result;
      },
      // The removal commits in the store, but this panel sees a failure and
      // no change event arrives (a transport lost after the commit).
      removeRecipient: async (threadId: string, recipientId: string) => {
        const row = backend.comments.threads.get(threadId)!.recipients.find((candidate) => candidate.id === recipientId)!;
        row.removed_at = Date.now();
        throw new Error("the answer was lost after the commit");
      },
    };
    const host = delivery();
    panel(host, adapter);
    await reply("TH-1", "For Bravo");
    const send = await sendButton("Send to bravo");
    arm = true;
    fireEvent.click(send);
    await waitFor(() => expect(held).toBeGreaterThan(0));
    await flush(); await flush();
    fireEvent.click(within(await checklist()).getByRole("button", { name: "Remove bravo from thread" }));
    await flush(); await flush();
    closePopover();
    arm = false;
    await act(async () => release());
    await flush(); await flush();
    expect(await stopped(th.id, host)).toEqual(NOTHING);
  });

  it("sweep: a saved row's Send to a registered member keeps the clicked link: replaced during its proof read, nothing is admitted", async () => {
    const th = await savedThread();
    await addCommentRecipient(th.id, identity(WORKER));
    const port = createRuntimeCommentsPort(domainCommentsRuntime())!;
    const read = port.listRecipientContext!.bind(port);
    let arm = false;
    let held = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const adapter: CommentsPort = {
      ...port,
      listRecipientContext: async (...args: Parameters<NonNullable<typeof port.listRecipientContext>>) => {
        const result = await read(...args);
        if (arm) { held += 1; await gate; }
        return result;
      },
    };
    const host = delivery();
    const { rerender } = panel(host, adapter);
    const action = await screen.findByRole("button", { name: "Send TH-1#1 to bravo" });
    arm = true;
    fireEvent.click(action);
    await waitFor(() => expect(held).toBeGreaterThan(0));
    const relinked = delivery({ targets: [COORDINATOR, BOARD_L2, RAY] });
    rerender(rerendered(relinked, adapter));
    await flush();
    arm = false;
    await act(async () => release());
    await flush(); await flush();
    await waitFor(() => expect(rowIssues().some((text) => RESELECT.test(text))).toBe(true));
    expect({ admits: wire("comments.entry_admit").length, sends: host.send.mock.calls.length + relinked.send.mock.calls.length })
      .toEqual({ admits: 0, sends: 0 });
  });
});
