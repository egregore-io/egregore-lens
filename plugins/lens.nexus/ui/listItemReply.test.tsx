// @vitest-environment jsdom
// Answering an agent's list item by item, through the whole real stack: the
// activated plugin, its Conversation surface, ChatPanel, the virtualized
// transcript, ChannelMessageTurn with the real Markdown renderer, the quote
// tray and the real composer. Only the backend is fake; every assertion on
// what was sent reads the bytes the plugin handed to backend.invoke.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { PluginContext, SurfaceRender } from "./plugin-api";
import plugin from "./index";
import { NexusStore } from "./store";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const AT = Date.UTC(2026, 10, 24, 8, 21, 40);
const HEADER = "> Quoting listAuthor in #Nexus, 2026-11-24 08:21 UTC, message m_7c41d2e9:";
const OLD_HEADER = "> Quoting listAuthor in #Nexus, 2026-11-24 07:05 UTC, message m_old:";
const LIST = [
  "Three options for the build:",
  "",
  "1. Ship the fix now",
  "2. Hold for Implementer",
  "3. Revert the references merge",
].join("\n");
const OLD_LIST = ["Earlier options:", "", "1. Ship the fix now", "2. Something else"].join("\n");
// The roster as the live Gateway serves it (GET /api/v1/members, read from
// Operator's Gateway in the earlier design): a member's kind is namespaced, "local.agent"
// or "local.human", never the bare word.
const GATEWAY_ROSTER = {
  members: [
    { name: "listAuthor", agentId: "a_coordinator", sessionId: "s_coordinator", agent: "claude", kind: "local.agent", tier: "agent", presence: "online" },
    { name: "pat", sessionId: "s_pat", kind: "local.human", tier: "human", presence: "online" },
  ],
};

type Entry = { messageId: string; from: string; when: number; summary: null; body: string };
const entry = (messageId: string, from: string, when: number, body: string): Entry => ({
  messageId,
  from,
  when,
  summary: null,
  body,
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

type Conversation = ComponentType<{ params: Record<string, unknown>; active: boolean; updateParams(): void }>;

async function harness(options: {
  threads?: Record<string, Entry[]>;
  dms?: Record<string, Entry[]>;
  post?: (args: Record<string, unknown>) => Promise<unknown>;
  gateway?: () => string;
  project?: () => string;
  membersRefused?: () => boolean;
  holdThreads?: () => void | Promise<void>;
  readMembers?: (args?: Record<string,unknown>) => Promise<unknown>;
  /** Runs before a channel's history is answered (to hold or refuse a read). */
  historyGate?: (name: string, gateway: string, expected: string | undefined) => Promise<void> | void;
} = {}) {
  const threads = options.threads ?? { Nexus: [entry("m_7c41d2e9", "listAuthor", AT, LIST)] };
  // History is answered once the roster is: an author is proved an agent only
  // by the roster, as in the app, where the rail has loaded it first.
  let rosterServed!: () => void;
  const roster = new Promise<void>((resolve) => {
    rosterServed = resolve;
  });
  const afterRoster = async () => {
    await roster;
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    switch (verb) {
      case "status":
        return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: options.gateway?.() ?? "http://gateway",
          localOperatorName: "Principal One", localOperatorProject: options.project?.() ?? "first" };
      case "members":
        if (options.membersRefused?.()) throw Error("roster unavailable");
        setTimeout(rosterServed, 0);
        if(options.readMembers) return options.readMembers(args);
        return {
          members: [
            { name: "listAuthor", agentId: "a_coordinator", sessionId: "s_coordinator", agent: "claude", kind: "agent", presence: "online" },
            { name: "forecaster", agentId: "a_forecaster", sessionId: "s_forecaster", agent: "codex", kind: "agent", presence: "online" },
          ],
        };
      case "channel_roster": {
        // The bound roster door reads the same members endpoint, only from
        // the expected Gateway (the backend's captured client refuses any other).
        if (options.membersRefused?.()) throw Error("roster unavailable");
        if (options.readMembers) return options.readMembers(args);
        if (args?.expectedGatewayUrl !== (options.gateway?.() ?? "http://gateway")) {
          throw new Error("roster gateway no longer matches the captured gateway");
        }
        return {
          members: [
            { name: "listAuthor", agentId: "a_coordinator", sessionId: "s_coordinator", agent: "claude", kind: "agent", presence: "online" },
            { name: "forecaster", agentId: "a_forecaster", sessionId: "s_forecaster", agent: "codex", kind: "agent", presence: "online" },
          ],
        };
      }
      case "model_registry": return { models: [] };
      case "threads":
        await options.holdThreads?.();
        return {
          threads: Object.keys(threads).map((name) => ({ name, members: ["Principal One", "listAuthor", "forecaster"], lastAt: AT })),
        };
      case "thread_history": {
        await afterRoster();
        // The backend reads a channel bound to a Gateway only from that
        // Gateway (its source client refuses another one).
        const servedBy = options.gateway?.() ?? "http://gateway";
        await options.historyGate?.(String(args?.name), servedBy, args?.expectedGatewayUrl as string | undefined);
        if (args?.expectedGatewayUrl !== undefined && args.expectedGatewayUrl !== (options.gateway?.() ?? "http://gateway")) {
          throw new Error("This thread is linked on another Gateway; nothing was read.");
        }
        return { entries: threads[String(args?.name)] ?? [] };
      }
      case "thread_metadata":
        return { metadata: {} };
      case "dm_history": {
        await afterRoster();
        const servedBy = options.gateway?.() ?? "http://gateway";
        await options.historyGate?.(String(args?.name), servedBy, args?.expectedGatewayUrl as string | undefined);
        // A DM read bound to a Gateway is served only by that Gateway.
        if (args?.expectedGatewayUrl !== undefined && args.expectedGatewayUrl !== (options.gateway?.() ?? "http://gateway")) {
          throw new Error("dm gateway no longer matches the captured gateway");
        }
        return { entries: options.dms?.[String(args?.name)] ?? [] };
      }
      case "post":
      case "dm":
        return options.post ? options.post(args ?? {}) : { ok: true };
      default:
        return {};
    }
  });
  const surfaces = new Map<string, SurfaceRender>();
  const ctx = {
    manifest: { id: "lens.nexus", version: "0.0.1" },
    backend: { invoke },
    surfaces: { bind: (key: string, surface: SurfaceRender) => surfaces.set(key, surface) },
    commands: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    projectIntegrations: { bind: vi.fn() },
    plugins: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: {
      get: (key: string, fallback: unknown) => (key === "identity" ? { name: "Principal One" } : fallback),
      set: vi.fn(),
    },
    chatPlane: createChatPlaneContract(),
    fail: vi.fn(),
  } as unknown as PluginContext;
  await plugin.activate(ctx);
  const Surface = surfaces.get("nexus-conversation") as unknown as Conversation;
  return { Surface, invoke };
}

function sent(invoke: ReturnType<typeof vi.fn>, verb: "post" | "dm") {
  return invoke.mock.calls.filter(([name]) => name === verb).map(([, args]) => args as Record<string, unknown>);
}

async function rowWith(text: string, scope: ReturnType<typeof within> | typeof screen = screen): Promise<HTMLElement> {
  const words: HTMLElement = await scope.findByText(text);
  const row = words.closest("[data-chat-row-id]") as HTMLElement | null;
  if (!row) throw new Error(`no transcript row holds ${text}`);
  return row;
}

async function itemButtons(row: HTMLElement): Promise<HTMLButtonElement[]> {
  return (await within(row).findAllByRole("button", { name: /^Reply to item / })) as HTMLButtonElement[];
}

function answers(scope: ReturnType<typeof within> | typeof screen = screen): HTMLTextAreaElement[] {
  return scope.queryAllByRole("textbox", { name: /^Your reply to / }) as HTMLTextAreaElement[];
}

function answerFor(label: string, scope: ReturnType<typeof within> | typeof screen = screen): HTMLTextAreaElement {
  return scope.getByRole("textbox", { name: `Your reply to ${label}` }) as HTMLTextAreaElement;
}

function sendButton(scope: ReturnType<typeof within> | typeof screen = screen): HTMLButtonElement {
  return scope.getByRole("button", { name: "Send" }) as HTMLButtonElement;
}

const browserTimeouts = new Set<number>();

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const browser: Window = window;
  const setTimeout = browser.setTimeout.bind(browser);
  vi.spyOn(browser, "setTimeout").mockImplementation((...args) => {
    const id = setTimeout(...args);
    browserTimeouts.add(id);
    return id;
  });
});

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
  // TanStack removes its scroll listener on unmount but leaves the trailing
  // scroll-idle timeout queued. Keep real timers while mounted, then cancel
  // this fixture's timers before the jsdom window goes away.
  for (const id of browserTimeouts) window.clearTimeout(id);
  browserTimeouts.clear();
  vi.unstubAllGlobals();
  // Each test's spy on the store starts empty: a spy left from an earlier
  // test would hand its store to a later test's `refresh.mock.contexts[0]`.
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("answering an agent's list item by item", () => {
  it("phone floats at the block, numbers only answers and posts them in address order with the composer", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const { Surface, invoke } = await harness();
      render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
      const [first, second, third] = await itemButtons(await rowWith("Three options for the build:"));
      fireEvent.click(screen.getByText("Three options for the build:"));
      expect(answerFor("Three options for the build:")).toBe(document.activeElement);
      fireEvent.keyDown(answers()[0]!, { key: "Escape" });
      expect(answers()).toHaveLength(0);
      for (const [button, value] of [[first!, " "], [third!, "hold"], [second!, "@forecaster yes"], [third!, "hold it"]] as const) {
        fireEvent.click(button);
        expect(document.querySelector(".lens-chat-item-reply-tray")).toBeNull();
        fireEvent.change(answers()[0]!, { target: { value } });
        if (value.includes("@")) expect(answers()[0]!.getAttribute("data-mention-ink")).toBe("true");
        fireEvent.click(screen.getByRole("button", { name: "Done editing reply" }));
      }
      expect(first!.textContent).toBe("");
      expect(third!.textContent).toBe("1");
      expect(second!.textContent).toBe("2");
      expect(sent(invoke, "post")).toHaveLength(0);
      fireEvent.change(screen.getByPlaceholderText(/^Message/), { target: { value: "overall" } });
      fireEvent.click(sendButton());
      await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
      expect(sent(invoke, "post")[0]?.message).toMatch(/Revert.*\n\nhold it[\s\S]+yes\n\noverall$/);
      await waitFor(() => expect(third!.textContent).toBe(""));
    } finally {
      document.documentElement.removeAttribute("data-lens-mobile");
    }
  });
  it("ace review: arrival of B status with delayed fleet still starts the first bound B read after publication",async()=>{
    let gateway="http://A", hold=false;
    const threads={Nexus:[entry("a","listAuthor",AT,LIST)]};
    const refresh=vi.spyOn(NexusStore.prototype,"refresh");refresh.mockClear();
    const started=deferred(), release=deferred();
    const {Surface,invoke}=await harness({gateway:()=>gateway,threads,holdThreads:()=>{if(hold){started.resolve();return release.promise;}}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const row=await rowWith("Three options for the build:");
    const [first]=await itemButtons(row); fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"),{target:{value:"old only"}});
    const store=refresh.mock.contexts[0] as NexusStore;
    gateway="http://B";hold=true;threads.Nexus=[entry("b","listAuthor",AT,"Fresh B choices:\n\n- continue B")];
    let pending!:Promise<void>;
    await act(async()=>{pending=store.refresh();await started.promise;});
    await waitFor(()=>expect(answers()).toEqual([]));
    // Permit effects/reads started on source announcement to settle before fleet finishes.
    await act(async()=>{await new Promise(r=>setTimeout(r,30));});
    await act(async()=>{release.resolve();await pending;});
    expect(store.getSnapshot().status?.gatewayUrl).toBe("http://B");
    await waitFor(()=>expect(invoke.mock.calls.filter(([verb,args])=>verb==="thread_history"&&args?.expectedGatewayUrl==="http://B")).not.toHaveLength(0));
    const fresh=await rowWith("Fresh B choices:");
    const [button]=await itemButtons(fresh); fireEvent.click(button!);
    fireEvent.change(answerFor("continue B"),{target:{value:"new only"}});
    fireEvent.click(sendButton());
    expect(sent(invoke,"post")[0]).toMatchObject({thread:"Nexus",expectedGatewayUrl:"http://B"});
  });
  it("review: two published source changes before React paints still retire A1", async () => {
    let gateway = "http://A";
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    refresh.mockClear();
    const { Surface, invoke } = await harness({gateway: () => gateway});
    render(<Surface params={{mode: "thread", target:"Nexus"}} active updateParams={() => {}} />);
    const [first] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), {target: {value:"A1 only"}});
    const store = refresh.mock.contexts[0] as NexusStore;
    await act(async () => {
      gateway = "http://B";
      await store.refresh();
      expect(store.getSnapshot().status?.gatewayUrl).toBe("http://B");
      gateway = "http://A";
      await store.refresh();
      expect(store.getSnapshot().status?.gatewayUrl).toBe("http://A");
    });
    fireEvent.click(sendButton());
    expect(sent(invoke, "post")).toEqual([]);
    expect(answers()).toEqual([]);
  });
  it("successor: a held old refresh must not stamp the previous authority's members into a new epoch", async () => {
    const refresh = vi.spyOn(NexusStore.prototype,"refresh");
    refresh.mockClear();
    const gate=deferred(), started=deferred();
    let hold=false;
    const {Surface,invoke}=await harness({holdThreads:()=>{if(hold) {started.resolve();return gate.promise;}}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    await itemButtons(await rowWith("Three options for the build:"));
    const store=refresh.mock.contexts[0] as NexusStore;
    hold=true;
    const before=store.getSnapshot().sourceEpoch;
    const pending=store.refresh(); await started.promise;
    const priorMemberCalls=invoke.mock.calls.filter(([verb])=>verb==="members").length;
    await act(async()=>{store.noteAuthorityChange();});
    expect(store.getSnapshot().sourceEpoch).toBe(before!+1);
    expect(store.getSnapshot().rosterEpoch).toBe(null);
    await act(async()=>{gate.resolve();await pending;});
    await waitFor(()=>expect(store.getSnapshot().loading).toBe(false));
    expect(invoke.mock.calls.filter(([verb])=>verb==="members")).toHaveLength(priorMemberCalls);
    const proof = store.getSnapshot().rosterEpoch;
    if(proof!==null) { const row=await rowWith("Three options for the build:"); await itemButtons(row); }
    expect(proof).toBe(null);
  });
  it("successor: same URL but new operator project already returned by status cannot send A1 while threads/members pending", async () => {
    const refresh=vi.spyOn(NexusStore.prototype,"refresh");refresh.mockClear();
    const gate=deferred(), started=deferred();
    let project="first", hold=false;
    const posts:{project:string;message:unknown}[]=[];
    const {Surface}=await harness({project:()=>project, holdThreads:()=>{if(hold){started.resolve();return gate.promise;}},
        post:async args=>{posts.push({project,message:args.message});return {ok:true}}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const [first]=await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);fireEvent.change(answerFor("1. Ship the fix now"),{target:{value:"first only"}});
    const store=refresh.mock.contexts[0] as NexusStore;
    hold=true;project="second";
    const pending=store.refresh();await started.promise;
    // Starting the threads read means status already returned "second".
    fireEvent.click(sendButton());
    await act(async()=>{gate.resolve();await pending;});
    expect(posts).toHaveLength(0);
  });
  it("scratch: raw HTML in a GFM table belonging to an item invalidates that item's source", async () => {
    const {Surface} = await harness({threads:{Nexus:[entry("a","listAuthor",AT,
      "Table case:\n\n- with table:\n\n  | one |\n  | --- |\n  | <q>quoted</q> |"), entry("b","listAuthor",AT+10,LIST)] }});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const row = await rowWith("Table case:");
    await within(row).findByText("quoted");
    // The ordinary list proves these rows belong to a stamped read.
    await itemButtons(await rowWith("Three options for the build:"));
    const button = within(row).queryByRole("button",{name:/Reply to item/});
    if (button) fireEvent.click(button);
    expect(answers()).toHaveLength(0);
  });
  it("scratch: an observed B status between A renders invalidates A1", async () => {
    let gateway = "http://A";
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    const { Surface, invoke } = await harness({gateway: () => gateway});
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [button] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(button!);
    fireEvent.change(answerFor("1. Ship the fix now"), {target:{value:"A1 only"}});
    const store = refresh.mock.contexts[0] as NexusStore;
    await act(async () => {
      gateway = "http://B";
      await store.refresh();
      expect(store.getSnapshot().status?.gatewayUrl).toBe("http://B");
      gateway = "http://A";
      await store.refresh();
      expect(store.getSnapshot().status?.gatewayUrl).toBe("http://A");
    });
    fireEvent.click(sendButton());
    expect(sent(invoke,"post")).toHaveLength(0);
    expect(answers().map(x=>x.value)).toEqual([]);
  });
  it("scratch: B history without B's roster is not proved to come from an agent", async () => {
    let gateway = "http://A";
    const threads = { Nexus: [entry("a", "listAuthor", AT, LIST)] };
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    refresh.mockClear();
    const { Surface } = await harness({gateway:()=>gateway,threads,membersRefused:()=>gateway==="http://B"});
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await itemButtons(await rowWith("Three options for the build:"));
    const store = refresh.mock.contexts[0] as NexusStore;
    gateway = "http://B";
    threads.Nexus = [entry("b", "listAuthor", AT, "Other person's message:\n\n- B only")];
    await act(async () => {await store.refresh();});
    const row = await rowWith("Other person's message:");
    expect(within(row).queryAllByRole("button", {name:/^Reply to item/})).toHaveLength(0);
  });
  it("scratch: switching operator project cannot post the previous project's answer", async () => {
    let project = "first";
    const refresh = vi.spyOn(NexusStore.prototype,"refresh");
    refresh.mockClear();
    const {Surface,invoke} = await harness({project:()=>project});
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [button] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(button!);
    fireEvent.change(answerFor("1. Ship the fix now"), {target:{value:"first only"}});
    project="second";
    const store=refresh.mock.contexts[0] as NexusStore;
    await act(async()=> {await store.refresh()});
    expect(store.getSnapshot().status?.localOperatorProject).toBe("second");
    fireEvent.click(sendButton());
    expect(sent(invoke,"post")).toHaveLength(0);
  });
  it("probe Gateway same-name", async () => {
    let gateway = "http://A";
    const accepted: unknown[] = [];
    const threads = { Nexus: [entry("m_A", "listAuthor", AT, LIST)] };
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    const { Surface } = await harness({ gateway: () => gateway, threads, post: async (args) => { accepted.push({ gateway, ...args }); return { ok: true } } });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [first] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "private A answer" } });
    const store = refresh.mock.contexts[0] as NexusStore;
    gateway = "http://B";
    threads.Nexus = [entry("m_B", "listAuthor", AT, "Gateway B post:\n\n- replacement")];
    await act(async () => { await store.refresh(); store.applyBusEvent({kind: "message", thread:"Nexus"}) });
    await rowWith("Gateway B post:");
    fireEvent.click(sendButton());
    console.log("CROSS-SOURCE", accepted);
    expect(accepted).toEqual([]);
  });
  it("review: a known agent's history row with no bus id is readable but offers no source-addressed replies",async()=>{
    const {messageId:_,...missing}=entry("", "listAuthor", AT, LIST);
    const {Surface}=await harness({threads:{Nexus:[missing as Entry]}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const row=await rowWith("Three options for the build:");
    expect(within(row).queryAllByRole("button",{name:/^Reply to item /})).toHaveLength(0);
  });
  it("review: selecting a valid slightly-more-indented nested sibling opens its answer",async()=>{
    const {Surface}=await harness({threads:{Nexus:[entry("m_nested","listAuthor",AT,"Nested:\n\n- parent\n  - first\n   - second")]}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const row=await rowWith("Nested:");
    fireEvent.click(await within(row).findByRole("button",{name:"Reply to item - second"}));
    expect(answers()).toHaveLength(1);
  });
  it("review: CRLF lists offer the same replies as LF lists",async()=>{
    const {Surface}=await harness({threads:{Nexus:[entry("m_crlf","listAuthor",AT,LIST.replaceAll("\n","\r\n"))]}});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const row=await rowWith("Three options for the build:");
    expect(within(row).queryAllByRole("button",{name:/^Reply to item /})).toHaveLength(3);
  });
  it("review: accepting an old post cannot clear an answer removed and re-added during the post", async () => {
    const gate=deferred();
    const { Surface,invoke }=await harness({post:()=>gate.promise.then(()=>({ok:true}))});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const [first]=await itemButtons(await rowWith("Three options for the build:"));
    const name="1. Ship the fix now";
    fireEvent.click(first!);
    fireEvent.change(answerFor(name),{target:{value:"before"}});
    fireEvent.click(sendButton());
    await waitFor(()=>expect(sent(invoke,"post")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button",{name:"Remove reply to "+name}));
    fireEvent.click(first!);
    fireEvent.change(answerFor(name),{target:{value:"different answer"}});
    await act(async()=>gate.resolve());
    expect(answers().map(a=>a.value)).toEqual(["different answer"]);
  });
  it.each([{isComposing:true},{keyCode:229}])("review: an IME commit in the empty main composer must not post waiting answers %o",async (event)=>{
    const { Surface,invoke }=await harness();
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    const [first]=await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"),{target:{value:"still drafting"}});
    const box=await screen.findByPlaceholderText("Message # Nexus…");
    box.focus();
    fireEvent.keyDown(box,{key:"Enter",...event});
    expect(sent(invoke,"post")).toHaveLength(0);
  });
  it("posts one message with each answer under its item, in source order, through the ordinary Send", async () => {
    const { Surface, invoke } = await harness();
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [first, , third] = await itemButtons(await rowWith("Three options for the build:"));
    third!.focus();
    expect(document.activeElement).toBe(third);
    fireEvent.click(third!);
    await waitFor(() => expect(document.activeElement).toBe(answerFor("3. Revert the references merge")));
    fireEvent.click(first!);
    await waitFor(() => expect(document.activeElement).toBe(answerFor("1. Ship the fix now")));
    expect(answers().map((box) => box.getAttribute("aria-label"))).toEqual([
      "Your reply to 1. Ship the fix now",
      "Your reply to 3. Revert the references merge",
    ]);
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "yes, today" } });
    expect(sendButton().disabled).toBe(false);
    fireEvent.change(answerFor("3. Revert the references merge"), { target: { value: "no, keep it held" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]).toEqual({
      thread: "Nexus",
      clientMessageId: expect.any(String),
      // Answers are posted only to the Gateway their transcript was read from.
      expectedGatewayUrl: "http://gateway",
      message: [HEADER, "> 1. Ship the fix now", "", "yes, today", "", HEADER, "> 3. Revert the references merge", "", "no, keep it held"].join("\n"),
    });
    await waitFor(() => expect(answers()).toEqual([]));
    expect(sendButton().disabled).toBe(true);
  });

  it("keeps Send off for a Reply target or blank rows alone; Enter moves on, Shift+Enter and IME keep typing", async () => {
    const { Surface, invoke } = await harness({
      threads: {
        Nexus: [entry("m_note", "forecaster", AT - 60_000, "Plain note from forecaster"), entry("m_7c41d2e9", "listAuthor", AT, LIST)],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const composer = (await screen.findByPlaceholderText("Message # Nexus…")) as HTMLTextAreaElement;
    const note = await rowWith("Plain note from forecaster");
    fireEvent.contextMenu(within(note).getByText("Plain note from forecaster"), { button: 2, clientX: 20, clientY: 20 });
    await screen.findByRole("menuitem", { name: "Copy message" });
    expect(screen.queryByRole("menuitem", { name: "Quote message" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(within(note).queryByRole("button", { name: "Quote message" })).toBeNull();
    fireEvent.click(within(note).getByRole("button", { name: "Reply to message" }));
    await screen.findByTestId("chat-reply-chip");
    expect(sendButton().disabled).toBe(true);
    const [, second, third] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(second!);
    fireEvent.click(third!);
    const box = answerFor("2. Hold for Implementer");
    await waitFor(() => expect(document.activeElement).toBe(answerFor("3. Revert the references merge")));
    expect(sendButton().disabled).toBe(true);
    box.focus();
    expect(fireEvent.keyDown(box, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: "Enter", keyCode: 229 })).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(answerFor("3. Revert the references merge")));
    fireEvent.keyDown(answerFor("3. Revert the references merge"), { key: "Enter" });
    await waitFor(() => expect(document.activeElement).toBe(composer));
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(sent(invoke, "post")).toEqual([]);
    fireEvent.change(box, { target: { value: "line one\nline two" } });
    expect(sendButton().disabled).toBe(false);
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(sent(invoke, "post")).toEqual([]);
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]!.message).toBe(
      [
        "> Replying to forecaster, message m_note:",
        "> Plain note from forecaster",
        "",
        HEADER,
        "> 2. Hold for Implementer",
        "",
        "line one\nline two",
      ].join("\n"),
    );
    // The unanswered row stays, unsent; the chip and the answered row went.
    await waitFor(() => expect(answers().map((item) => item.getAttribute("aria-label"))).toEqual([
      "Your reply to 3. Revert the references merge",
    ]));
    expect(screen.queryByTestId("chat-reply-chip")).toBeNull();
  });

  it("keeps every answer after a refusal, retries the same bytes once however often Send is pressed, and never clips", async () => {
    let attempt = 0;
    const gate = deferred();
    const { Surface, invoke } = await harness({
      post: async () => {
        attempt += 1;
        if (attempt === 1) return { status: "refused", reason: "Channel temporarily unavailable" };
        await gate.promise;
        return { ok: true };
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const composer = (await screen.findByPlaceholderText("Message # Nexus…")) as HTMLTextAreaElement;
    const [first] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    const long = `${"a long answer ".repeat(6_000)}and the end`;
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: long } });
    fireEvent.change(composer, { target: { value: "and one more thing" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(attempt).toBe(1));
    // A refused post is owned by its outgoing bubble, not a second sendable draft.
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(composer.value).toBe("");
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(retry);
    fireEvent.click(sendButton());
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(attempt).toBe(2));
    expect(sent(invoke, "post")).toHaveLength(2);
    await act(async () => gate.resolve());
    await waitFor(() => expect(answers()).toEqual([]));
    const [refused, accepted] = sent(invoke, "post");
    expect(accepted!.clientMessageId).toBe(refused!.clientMessageId);
    expect(accepted!.message).toBe(refused!.message);
    expect(accepted!.message).toBe(`${HEADER}\n> 1. Ship the fix now\n\n${long}\n\nand one more thing`);
    expect(sent(invoke, "post")).toHaveLength(2);
  });

  it("clears only the row versions it sent: an answer edited in flight and unanswered rows stay", async () => {
    const gate = deferred();
    const { Surface, invoke } = await harness({ post: async () => gate.promise.then(() => ({ ok: true })) });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    for (const button of await itemButtons(await rowWith("Three options for the build:"))) fireEvent.click(button);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "first answer" } });
    fireEvent.change(answerFor("3. Revert the references merge"), { target: { value: "third answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "first answer, revised" } });
    await act(async () => gate.resolve());
    await waitFor(() => expect(answers().map((box) => box.getAttribute("aria-label"))).toEqual([
      "Your reply to 1. Ship the fix now",
      "Your reply to 2. Hold for Implementer",
    ]));
    expect(answerFor("1. Ship the fix now").value).toBe("first answer, revised");
    expect(sent(invoke, "post")[0]!.message).toBe(
      [HEADER, "> 1. Ship the fix now", "", "first answer", "", HEADER, "> 3. Revert the references merge", "", "third answer"].join("\n"),
    );
  });

  it("tells identical item text apart by message and source, ordered by transcript then source", async () => {
    const { Surface, invoke } = await harness({
      threads: {
        Nexus: [entry("m_old", "listAuthor", Date.UTC(2026, 10, 24, 7, 5), OLD_LIST), entry("m_7c41d2e9", "listAuthor", AT, LIST)],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [newer] = await itemButtons(await rowWith("Three options for the build:"));
    const [older] = await itemButtons(await rowWith("Earlier options:"));
    fireEvent.click(newer!);
    fireEvent.click(older!);
    fireEvent.click(older!);
    const boxes = answers();
    expect(boxes).toHaveLength(2);
    await waitFor(() => expect(document.activeElement).toBe(boxes[0]));
    fireEvent.change(boxes[0]!, { target: { value: "older one" } });
    fireEvent.change(boxes[1]!, { target: { value: "newer one" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]!.message).toBe(
      [OLD_HEADER, "> 1. Ship the fix now", "", "older one", "", HEADER, "> 1. Ship the fix now", "", "newer one"].join("\n"),
    );
  });

  it("offers nothing on his own posts, unknown authors, an ask-user card, blockquoted lists, or a pane with no chat bar", async () => {
    const ask = JSON.stringify({
      type: "ask-user",
      source: "listAuthor",
      payload: { id: "ask_lists", questions: [{ id: "q", header: "Pick", question: "Which one?", options: [{ label: "1. first" }, { label: "- second" }] }] },
    });
    const { Surface } = await harness({
      threads: {
        Nexus: [
          entry("m_mine", "Principal One", AT - 4_000, "My own list:\n\n1. mine\n2. also mine"),
          entry("m_ghost", "ghost", AT - 3_000, "Unknown list:\n\n- one\n- two"),
          entry("m_ask", "listAuthor", AT - 2_000, ask),
          entry("m_quoted", "listAuthor", AT - 1_000, "Quoting a list:\n\n> - inside a quote\n> - also inside"),
          entry("m_7c41d2e9", "listAuthor", AT, LIST),
        ],
      },
      dms: { listAuthor: [entry("m_dm", "listAuthor", AT, LIST)] },
    });
    const view = render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    expect(await itemButtons(await rowWith("Three options for the build:"))).toHaveLength(3);
    for (const text of ["My own list:", "Unknown list:", "Quoting a list:"]) {
      expect(within(await rowWith(text)).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
    }
    await screen.findByRole("region", { name: "Pinned interactive elements" });
    expect(screen.getAllByRole("button", { name: /^Reply to item / })).toHaveLength(3);
    view.unmount();
    // An agent-viewpoint DM (`me`) has no chat bar.
    render(<Surface params={{ mode: "dm", target: "listAuthor", me: "integrator" }} active updateParams={() => {}} />);
    await screen.findByText("Three options for the build:");
    await waitFor(() => expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0));
    expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
  });

  it("a #Nexus sender the Gateway lists as kind local.agent is proved an agent, and its list offers a reply per item", async () => {
    const { Surface, invoke } = await harness({
      readMembers: async () => GATEWAY_ROSTER,
      threads: {
        Nexus: [entry("m_pat", "pat", AT - 1_000, "Pat's list:\n\n- one\n- two"), entry("m_7c41d2e9", "listAuthor", AT, LIST)],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [first, , third] = await itemButtons(await rowWith("Three options for the build:"));
    expect(third).toBeTruthy();
    // A person on the same roster ("local.human") is never proved an agent.
    const pat = await rowWith("Pat's list:");
    await waitFor(() => expect(pat.querySelectorAll("li").length).toBe(2));
    expect(within(pat).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "yes, today" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]).toEqual({
      thread: "Nexus",
      clientMessageId: expect.any(String),
      expectedGatewayUrl: "http://gateway",
      message: `${HEADER}\n> 1. Ship the fix now\n\nyes, today`,
    });
  });

  it("a DM pane opened cold, before anything primed the store, offers its replies once the roster arrives", async () => {
    const { Surface, invoke } = await harness({
      readMembers: async () => GATEWAY_ROSTER,
      dms: { listAuthor: [entry("m_dm", "listAuthor", AT, LIST)] },
    });
    // No channel pane or rail ran first: the DM pane itself must load the store.
    render(<Surface params={{ mode: "dm", target: "listAuthor" }} active updateParams={() => {}} />);
    expect(await itemButtons(await rowWith("Three options for the build:"))).toHaveLength(3);
    expect(invoke.mock.calls.some(([verb]) => verb === "status")).toBe(true);
  });

  it("proves a sender by the bound roster alone: a failed ambient roster read does not turn a valid reply away", async () => {
    const { Surface } = await harness({
      // The ambient members read fails; the roster bound to the channel's Gateway is served.
      readMembers: async (args) => {
        if (args?.expectedGatewayUrl === undefined) throw new Error("ambient roster unavailable");
        return GATEWAY_ROSTER;
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    // The row first paints unproved, then redraws once its sender is proved:
    // wait for the buttons themselves, then check whose row holds them.
    const buttons = await screen.findAllByRole("button", { name: /^Reply to item / });
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.closest("[data-chat-row-id]")?.textContent).toContain("Three options for the build:");
    }
  });

  it("offers a reply per item in a direct chat with an agent: the DM is read, and its answers sent, only on the Gateway it came from; ordinary DM chat is unchanged", async () => {
    const { Surface, invoke } = await harness({
      readMembers: async () => GATEWAY_ROSTER,
      dms: { listAuthor: [entry("m_dm", "listAuthor", AT, LIST)] },
    });
    // A thread pane loads the roster, as the rail does in the app.
    const rail = render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await itemButtons(await rowWith("Three options for the build:"));
    rail.unmount();
    render(<Surface params={{ mode: "dm", target: "listAuthor" }} active updateParams={() => {}} />);
    const row = await rowWith("Three options for the build:");
    const [first] = await itemButtons(row);
    expect(within(row).getAllByRole("button", { name: /^Reply to item / })).toHaveLength(3);
    const reads = invoke.mock.calls.filter(([verb]) => verb === "dm_history").map(([, args]) => args as Record<string, unknown>);
    expect(reads.some((args) => args.expectedGatewayUrl === "http://gateway")).toBe(true);
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "yes, today" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "dm")).toHaveLength(1));
    expect(sent(invoke, "dm")[0]).toEqual({
      name: "listAuthor",
      expectedGatewayUrl: "http://gateway",
      message: [
        "> Quoting listAuthor in DM with listAuthor, 2026-11-24 08:21 UTC, message m_dm:",
        "> 1. Ship the fix now",
        "",
        "yes, today",
      ].join("\n"),
    });
    await waitFor(() => expect(answers()).toEqual([]));
    // Ordinary quoting and an ordinary DM still go as before.
    fireEvent.contextMenu(within(row).getByText("Three options for the build:"), { button: 2, clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote message" }));
    const composer = (await screen.findByPlaceholderText("DM listAuthor…")) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "noted" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "dm")).toHaveLength(2));
    expect(sent(invoke, "dm")[1]).toEqual({
      name: "listAuthor",
      expectedGatewayUrl: "http://gateway",
      message: [
        "> Quoting listAuthor in DM with listAuthor, 2026-11-24 08:21 UTC, message m_dm:",
        "> Three options for the build:",
        ">",
        "> 1. Ship the fix now",
        "> 2. Hold for Implementer",
        "> 3. Revert the references merge",
        "",
        "noted",
      ].join("\n"),
    });
  });

  it("keeps panes apart: another pane's Send stays off, and a send finishing after a switch touches nothing there", async () => {
    const gate = deferred();
    const { Surface, invoke } = await harness({
      threads: {
        Nexus: [entry("m_7c41d2e9", "listAuthor", AT, LIST)],
        Other: [entry("m_other", "forecaster", AT, "Other options:\n\n- keep\n- drop")],
      },
      post: async () => gate.promise.then(() => ({ ok: true })),
    });
    const view = render(
      <>
        <section aria-label="pane one"><Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} /></section>
        <section aria-label="pane two"><Surface params={{ mode: "thread", target: "Other" }} active={false} updateParams={() => {}} /></section>
      </>,
    );
    const one = within(screen.getByRole("region", { name: "pane one" }));
    const two = within(screen.getByRole("region", { name: "pane two" }));
    const [first] = await itemButtons(await rowWith("Three options for the build:", one));
    await rowWith("Other options:", two);
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now", one), { target: { value: "go" } });
    expect(sendButton(one).disabled).toBe(false);
    expect(sendButton(two).disabled).toBe(true);
    expect(answers(two)).toEqual([]);
    fireEvent.click(sendButton(one));
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    // The first pane switches channel while its post is still in flight.
    view.rerender(
      <>
        <section aria-label="pane one"><Surface params={{ mode: "thread", target: "Other" }} active updateParams={() => {}} /></section>
        <section aria-label="pane two"><Surface params={{ mode: "thread", target: "Other" }} active={false} updateParams={() => {}} /></section>
      </>,
    );
    const [keep] = await itemButtons(await rowWith("Other options:", one));
    fireEvent.click(keep!);
    fireEvent.change(answerFor("keep", one), { target: { value: "keep it" } });
    await act(async () => gate.resolve());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]!.thread).toBe("Nexus");
    expect(answerFor("keep", one).value).toBe("keep it");
    expect(sendButton(one).disabled).toBe(false);
    expect(answers(two)).toEqual([]);
    expect(sendButton(two).disabled).toBe(true);
  });

  it("pins Gateway replacement A → B → A: no answer crosses a source visit and no late acceptance clears another", async () => {
    let gateway = "http://A";
    const gate = deferred();
    const accepted: Record<string, unknown>[] = [];
    const threads = { Nexus: [entry("m_A", "listAuthor", AT, LIST)] };
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    // An earlier test's spy on the same method may still hold its calls.
    refresh.mockClear();
    const { Surface } = await harness({
      gateway: () => gateway,
      threads,
      post: async (args) => {
        accepted.push({ gateway, ...args });
        await gate.promise;
        return { ok: true };
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [first, second] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "sent on A" } });
    fireEvent.click(second!);
    fireEvent.click(sendButton());
    await waitFor(() => expect(accepted).toHaveLength(1));
    const store = refresh.mock.contexts[0] as NexusStore;
    // A → B: the same channel name on another Gateway.
    gateway = "http://B";
    threads.Nexus = [entry("m_B", "listAuthor", AT, "Gateway B post:\n\n- replacement")];
    await act(async () => {
      await store.refresh();
      store.applyBusEvent({ kind: "message", thread: "Nexus" });
    });
    await rowWith("Gateway B post:");
    expect(answers()).toEqual([]);
    expect(sendButton().disabled).toBe(true);
    fireEvent.keyDown(screen.getByPlaceholderText("Message # Nexus…"), { key: "Enter" });
    // B → A: the first visit's waiting row does not come back.
    gateway = "http://A";
    threads.Nexus = [entry("m_A", "listAuthor", AT, LIST)];
    await act(async () => {
      await store.refresh();
      store.applyBusEvent({ kind: "message", thread: "Nexus" });
    });
    const [again] = await itemButtons(await rowWith("Three options for the build:"));
    expect(answers()).toEqual([]);
    fireEvent.click(again!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "third visit" } });
    // The first visit's post is accepted now: it clears nothing here.
    await act(async () => gate.resolve());
    expect(answers().map((box) => box.value)).toEqual(["third visit"]);
    expect(accepted).toEqual([
      {
        gateway: "http://A",
        clientMessageId: expect.any(String),
        thread: "Nexus",
        expectedGatewayUrl: "http://A",
        message: `${HEADER.replace("m_7c41d2e9", "m_A")}\n> 1. Ship the fix now\n\nsent on A`,
      },
    ]);
    fireEvent.click(sendButton());
    await waitFor(() => expect(accepted).toHaveLength(2));
    expect(accepted[1]).toMatchObject({ gateway: "http://A", expectedGatewayUrl: "http://A" });
    expect(String(accepted[1]!.message)).toContain("third visit");
  });

  it("answers by the parsed item: an unevenly indented nested sibling, a tab-indented child, a parent's own closing words", async () => {
    const { Surface, invoke } = await harness({
      threads: {
        Nexus: [
          entry("m_nested", "listAuthor", AT - 2_000, "Nested:\n\n- parent\n  - first\n   - second"),
          entry("m_tab", "listAuthor", AT - 1_000, "Tabbed:\n\n- outer\n\t- inner"),
          entry("m_close", "listAuthor", AT, "Closing:\n\n- step\n  - detail\n\n  Then report back"),
        ],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    fireEvent.click(await within(await rowWith("Nested:")).findByRole("button", { name: "Reply to item - second" }));
    fireEvent.change(answerFor("second"), { target: { value: "second answer" } });
    fireEvent.click(await within(await rowWith("Tabbed:")).findByRole("button", { name: "Reply to item - inner" }));
    fireEvent.change(answerFor("inner"), { target: { value: "inner answer" } });
    fireEvent.click(await within(await rowWith("Closing:")).findByRole("button", { name: "Reply to item - step" }));
    fireEvent.change(answerFor("step"), { target: { value: "step answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    const at = (id: string, when: number) =>
      `> Quoting listAuthor in #Nexus, ${new Date(when).toISOString().slice(0, 10)} ${new Date(when).toISOString().slice(11, 16)} UTC, message ${id}:`;
    expect(sent(invoke, "post")[0]!.message).toBe(
      [
        at("m_nested", AT - 2_000),
        "> - parent",
        ">    - second",
        "",
        "second answer",
        "",
        at("m_tab", AT - 1_000),
        "> - outer",
        "> \t- inner",
        "",
        "inner answer",
        "",
        at("m_close", AT),
        "> - step",
        ">",
        ">   Then report back",
        "",
        "step answer",
      ].join("\n"),
    );
  });

  it("offers nothing inside an HTML blockquote, and answers a CRLF post exactly as its LF twin", async () => {
    const { Surface, invoke } = await harness({
      threads: {
        Nexus: [
          entry("m_html", "listAuthor", AT - 1_000, "Quoted for you:\n\n<blockquote>\n\n- quoted excerpt\n\n</blockquote>\n\nMine:\n\n- my own point"),
          entry("m_crlf", "listAuthor", AT, LIST.replaceAll("\n", "\r\n")),
        ],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const html = await rowWith("Quoted for you:");
    await within(html).findByRole("button", { name: "Reply to item - my own point" });
    expect(within(html).getAllByRole("button", { name: /^Reply to item / })).toHaveLength(1);
    expect(html.querySelector("blockquote li button")).toBeNull();
    const [, second] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(second!);
    fireEvent.change(answerFor("2. Hold for Implementer"), { target: { value: "hold" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]!.message).toBe(
      `${HEADER.replace("m_7c41d2e9", "m_crlf")}\n> 2. Hold for Implementer\n\nhold`,
    );
  });

  it("acts only on rows read bound to the channel's Gateway: a refused bound read shows the ordinary rows with no buttons", async () => {
    const { Surface, invoke } = await harness({
      historyGate: (_name, _servedBy, expected) => {
        if (expected !== undefined) throw new Error("bound read refused");
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const row = await rowWith("Three options for the build:");
    await waitFor(() => expect(row.querySelectorAll("li").length).toBe(3));
    expect(within(row).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
    const reads = invoke.mock.calls.filter(([verb]) => verb === "thread_history").map(([, args]) => args as Record<string, unknown>);
    expect(reads.some((args) => args.expectedGatewayUrl === "http://gateway")).toBe(true);
    expect(reads.some((args) => args.expectedGatewayUrl === undefined)).toBe(true);
  });

  it.each(["held", "refused"])(
    "advances the visit on the Gateway change itself: A → B (%s) → A revives no A1 answer, and A1's late acceptance clears nothing",
    async (bRead) => {
      let gateway = "http://A";
      const postGate = deferred();
      const bGate = deferred();
      const attempts: Record<string, unknown>[] = [];
      const threads = { Nexus: [entry("m_A", "listAuthor", AT, LIST)] };
      const refresh = vi.spyOn(NexusStore.prototype, "refresh");
      refresh.mockClear();
      const { Surface } = await harness({
        gateway: () => gateway,
        threads,
        historyGate: async (_name, servedBy) => {
          if (servedBy !== "http://B") return;
          if (bRead === "refused") throw new Error("Gateway B refused the read");
          await bGate.promise;
        },
        post: async (args) => {
          attempts.push({ gateway, ...args });
          await postGate.promise;
          return { ok: true };
        },
      });
      render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
      const [first, second] = await itemButtons(await rowWith("Three options for the build:"));
      fireEvent.click(first!);
      fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "A1 sent" } });
      fireEvent.click(sendButton());
      await waitFor(() => expect(attempts).toHaveLength(1));
      // An A1 answer written while the first send is in flight, never sent.
      fireEvent.click(second!);
      fireEvent.change(answerFor("2. Hold for Implementer"), { target: { value: "A1 waiting" } });
      const store = refresh.mock.contexts[0] as NexusStore;
      gateway = "http://B";
      threads.Nexus = [entry("m_B", "listAuthor", AT, "Gateway B post:\n\n- replacement")];
      await act(async () => {
        await store.refresh();
        store.applyBusEvent({ kind: "message", thread: "Nexus" });
      });
      // B's rows never arrive; A's stale rows offer nothing meanwhile.
      await waitFor(() => expect(screen.queryAllByRole("button", { name: /^Reply to item / })).toEqual([]));
      expect(answers()).toEqual([]);
      gateway = "http://A";
      threads.Nexus = [entry("m_A", "listAuthor", AT, LIST)];
      await act(async () => {
        await store.refresh();
        store.applyBusEvent({ kind: "message", thread: "Nexus" });
      });
      const [again] = await itemButtons(await rowWith("Three options for the build:"));
      expect(answers()).toEqual([]);
      fireEvent.click(again!);
      fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "A3 answer" } });
      await act(async () => postGate.resolve());
      await act(async () => bGate.resolve());
      expect(answers().map((box) => box.value)).toEqual(["A3 answer"]);
      expect(await itemButtons(await rowWith("Three options for the build:"))).toHaveLength(3);
      expect(attempts).toEqual([
        {
          gateway: "http://A",
          clientMessageId: expect.any(String),
          thread: "Nexus",
          expectedGatewayUrl: "http://A",
          message: `${HEADER.replace("m_7c41d2e9", "m_A")}\n> 1. Ship the fix now\n\nA1 sent`,
        },
      ]);
    },
  );

  it("offers nothing for list items inside raw HTML, beside inline HTML, or with compact nesting", async () => {
    const { Surface } = await harness({
      threads: {
        Nexus: [
          entry("m_q", "listAuthor", AT - 4_000, "Quoted:\n\n<q>\n\n- quoted line\n\n</q>"),
          entry("m_code", "listAuthor", AT - 3_000, "Code:\n\n<code>\n\n- code line\n\n</code>"),
          entry("m_inline", "listAuthor", AT - 2_000, "Inline:\n\n- see <q>this</q> here"),
          entry("m_compact", "listAuthor", AT - 1_000, "Compact:\n\n- - first\n  - second"),
          entry("m_7c41d2e9", "listAuthor", AT, LIST),
        ],
      },
    });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    expect(await itemButtons(await rowWith("Three options for the build:"))).toHaveLength(3);
    for (const text of ["Quoted:", "Code:", "Inline:", "Compact:"]) {
      const row = await rowWith(text);
      await waitFor(() => expect(row.querySelectorAll("li").length).toBeGreaterThan(0));
      expect(within(row).queryAllByRole("button", { name: /^Reply to item / })).toEqual([]);
    }
    expect(screen.getAllByRole("button", { name: /^Reply to item / })).toHaveLength(3);
  });

  it("after two unpainted source changes, ordinary chat still posts and a fresh answer in the new epoch posts once", async () => {
    let gateway = "http://A";
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    const { Surface, invoke } = await harness({ gateway: () => gateway });
    render(<Surface params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const [first] = await itemButtons(await rowWith("Three options for the build:"));
    fireEvent.click(first!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "A1 only" } });
    const store = refresh.mock.contexts[0] as NexusStore;
    await act(async () => {
      gateway = "http://B";
      await store.refresh();
      gateway = "http://A";
      await store.refresh();
    });
    // Ordinary words go as ever, with no Gateway fence of their own.
    const composer = screen.getByPlaceholderText("Message # Nexus…") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "plain words" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(1));
    expect(sent(invoke, "post")[0]).toEqual({ thread: "Nexus", message: "plain words",
      clientMessageId: expect.any(String), expectedGatewayUrl: "http://A" });
    // The new epoch's rows are read bound again; a fresh answer posts once.
    const [again] = await itemButtons(await rowWith("Three options for the build:"));
    expect(answers()).toEqual([]);
    fireEvent.click(again!);
    fireEvent.change(answerFor("1. Ship the fix now"), { target: { value: "fresh answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "post")).toHaveLength(2));
    expect(sent(invoke, "post")[1]).toEqual({
      thread: "Nexus",
      clientMessageId: expect.any(String),
      expectedGatewayUrl: "http://A",
      message: `${HEADER}\n> 1. Ship the fix now\n\nfresh answer`,
    });
  });

  it("successor: a successful ambient B roster cannot qualify A's human history",async()=>{
    let gateway="http://A";
    const readStarted=deferred(), allowResolve=deferred(), captured=deferred(), deliver=deferred();
    const {Surface,invoke}=await harness({gateway:()=>gateway,readMembers:async args=>{
      readStarted.resolve();await allowResolve.promise;
      const rosterSource=gateway;captured.resolve();await deliver.promise;
      if(args?.expectedGatewayUrl && args.expectedGatewayUrl!==rosterSource) throw Error("wrong roster source");
      return {members:[{name:"listAuthor",agentId:"a_coordinator",sessionId:"s_coordinator",agent:rosterSource==="http://A"?"human":"claude",kind:rosterSource==="http://A"?"human":"agent",presence:"online"}]};
    }});
    render(<Surface params={{mode:"thread",target:"Nexus"}} active updateParams={()=>{}}/>);
    await readStarted.promise;
    gateway="http://B";allowResolve.resolve();await captured.promise;
    gateway="http://A";await act(async()=>{deliver.resolve();});
    const row=await rowWith("Three options for the build:");
    await waitFor(()=>expect(invoke.mock.calls.some(([verb,args])=>verb==="thread_history"&&args?.expectedGatewayUrl==="http://A")).toBe(true));
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,20));});
    expect(within(row).queryAllByRole("button",{name:/^Reply to item/})).toHaveLength(0);
  });

  it("ambient Nexus DM drops A's quote and fences a fresh B quote to B after a Gateway switch", async () => {
    let gateway = "http://A";
    const dmsByGateway: Record<string, Entry[]> = {
      "http://A": [entry("m_a1", "listAuthor", AT, "Secret from gateway A")],
      "http://B": [entry("m_b1", "listAuthor", AT + 60_000, "Fresh message on gateway B")],
    };
    const holdGatewayB = deferred();
    const refresh = vi.spyOn(NexusStore.prototype, "refresh");
    const { Surface, invoke } = await harness({
      gateway: () => gateway,
      dms: {
        get listAuthor() {
          return dmsByGateway[gateway] ?? [];
        },
      },
      historyGate: async (_name, servedBy) => {
        if (servedBy === "http://B") {
          await holdGatewayB.promise;
        }
      },
    });
    render(<Surface params={{ mode: "dm", target: "listAuthor" }} active updateParams={() => {}} />);

    // Gateway A proved: Quote opens on Gateway A's row.
    const rowA = await rowWith("Secret from gateway A");
    const quoteBtnA = await waitFor(() =>
      within(rowA).getByRole("button", { name: "Quote message" }),
    );
    expect(within(rowA).queryByRole("button", { name: "Reply to message" })).toBeNull();
    fireEvent.click(quoteBtnA);
    expect(screen.getByRole("list", { name: "Quotes" }).textContent).toContain("Secret from gateway A");

    // Switch to Gateway B while its DM history is still held. This projection
    // hides A's rows on the source change; its pending Quote must retire too.
    const store = refresh.mock.contexts[0] as NexusStore;
    await act(async () => {
      gateway = "http://B";
      await store.refresh();
    });
    await waitFor(() => expect(screen.queryByRole("list", { name: "Quotes" })).toBeNull());
    expect(screen.queryByText("Secret from gateway A")).toBeNull();

    // Sending plain text while unproved must not carry any quote from Gateway A.
    const composer = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "plain on B" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "dm")).toHaveLength(1));
    expect(sent(invoke, "dm")[0]).toEqual({ name: "listAuthor", message: "plain on B" });

    // Once Gateway B's DM history resolves, Quote works on its proved row.
    await act(async () => {
      holdGatewayB.resolve();
    });
    const rowB = await rowWith("Fresh message on gateway B");
    fireEvent.click(within(rowB).getByRole("button", { name: "Quote message" }));
    expect(screen.getByRole("list", { name: "Quotes" }).textContent).toContain("Fresh message on gateway B");
    fireEvent.change(composer, { target: { value: "send on B" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(sent(invoke, "dm")).toHaveLength(2));
    expect(sent(invoke, "dm")[1]).toEqual({
      name: "listAuthor",
      expectedGatewayUrl: "http://B",
      message: "> Quoting listAuthor in DM with listAuthor, 2026-11-24 08:22 UTC, message m_b1:\n> Fresh message on gateway B\n\nsend on B",
    });
  });
});
