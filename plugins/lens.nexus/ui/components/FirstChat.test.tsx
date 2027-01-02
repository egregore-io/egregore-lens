// @vitest-environment jsdom
import { beginFirstChatBoot } from "@/ui/workbench/surfaces/firstChatIntro";
import { LEGACY_RAIL_SHELL_STORAGE_KEY, TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addRoleSkill, resetProjectRolesStoreForTest } from "@/stores/roles";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { WorkspaceLanding } from "@/ui/workbench/surfaces/WorkspaceLanding";
import { registerFirstChat } from "@/ui/workbench/surfaces/firstChat";
import type { NexusUi } from "../runtime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { composerDraftRegistry } from "@/ui/features/chat/composer/ComposerDraft";
import { installEvent } from "../programInstall";
import { FirstChat } from "./FirstChat";
import { FREE_LIMIT_START } from "../refusal.fixtures";
import * as gatewaySettings from "./GatewaySettings";
import { PendingWork } from "./PendingWork";

const runtime = vi.hoisted(() => ({ projects: { list: vi.fn(), create: vi.fn() }, providers: { list: vi.fn(async () => ({ groups: [] })), getSubscriptionUsage: vi.fn() } }));
vi.mock("@/runtime", async load => ({ ...await load<typeof import("@/runtime")>(), useLensRuntime: () => runtime, useLensRuntimeOptional: () => runtime }));
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetProjectRolesStoreForTest();
  runtime.projects.list.mockReset();
  runtime.projects.create.mockReset();
});
const status = { connected: true, gatewayUrl: "http://localhost:19999", sourceGeneration: "first" };
const row = (kind: string, signedInState = "unknown", installed = true) =>
  ({ kind, installed, launchable: { headed: installed, headless: installed && kind === "opencode" }, signedInState });
const defaults = { harnesses: [row("claude"), row("agy","signed_in"), row("codex","unknown",false)] };

function fixture(result: unknown = defaults) {
  runtime.projects.list.mockResolvedValue({ projects: [] });
  const snapshot = { status: { ...status }, members: [] as {name:string}[], runtimes: [], errors: {}, threads: [] };
  const invoke = vi.fn().mockResolvedValueOnce(result);
  const refresh = vi.fn().mockResolvedValue(undefined);
  const openAgentSession = vi.fn();
  const ui = {
    ctx: { backend: { invoke }, fail: vi.fn() },
    store: { refreshSequence: () => 1, provedStatusSince: () => status, subscribe: () => () => {}, getSnapshot: () => snapshot, refresh },
    archivedThreadNames: () => new Set(), openAgentSession,
  } as unknown as NexusUi;
  return { ui, invoke, refresh, snapshot, openAgentSession };
}
async function draft(result:unknown = defaults) {
  const f = fixture(result);
  render(<FirstChat ui={f.ui} />);
  const box = await screen.findByLabelText("Message");
  fireEvent.change(box, {target:{value:"Hello!"}});
  return { ...f, box };
}
/** With the chat plane there, Send turns the page into the chat at once. */
function withChat(f: Awaited<ReturnType<typeof draft>>) {
  const rememberFirstMessage = vi.fn();
  const deliver = vi.fn().mockResolvedValue(undefined);
  Object.assign(f.ui.ctx, { chatPlane: createChatPlaneContract() });
  const shown = new Set<string>();
  let sends = 0;
  Object.assign(f.ui, {
    identityName: () => "operator", rememberFirstMessage, send: deliver,
    sessionLaneKey: () => "lane", createSessionMessageId: () => `message-${++sends}`,
    sessionOutgoing: { hasProjected: (_lane: string, id: string) => shown.has(id) },
  });
  let settle!: { resolve(value: unknown): void; reject(reason: unknown): void };
  f.invoke.mockReturnValueOnce(new Promise((resolve, reject) => { settle = { resolve, reject }; }));
  return { ...f, rememberFirstMessage, deliver, settle, shown };
}
const willa = { agentId: "a_1", sessionId: "s_1", gatewayUrl: status.gatewayUrl };
const listed = { members: [{ name: "Willa", agentId: "a_1", sessionId: "s_1" }] };
async function sendMeanwhile(...texts: string[]) {
  for (const text of texts) {
    await waitFor(() => expect(chatBox().value).toBe(""));
    fireEvent.change(chatBox(), { target: { value: text } });
    fireEvent.keyDown(chatBox(), { key: "Enter" });
  }
}
const kept = (ui: NexusUi) => [...composerDraftRegistry<unknown, { text: string }>(ui).retained.values()];
const chat = () => document.querySelector<HTMLElement>(".nx-first-opening")!;
const chatBox = () => chat().querySelector("textarea")!;
function edit(name: string) {
  fireEvent.click(screen.getByLabelText(/^Edit agent name/));
  const field = screen.getByLabelText("Agent name");
  fireEvent.change(field, {target:{value:name}});
  fireEvent.blur(field);
}
function chooseProgram(kind: string) {
  fireEvent.keyDown(screen.getByLabelText("Harness"), { key: "Enter" });
  fireEvent.click(screen.getAllByRole("menuitem").find(item => item.getAttribute("value") === kind)!);
}
const send = () => fireEvent.click(screen.getByLabelText("Send"));

it("starts with an editable capitalized suggestion, prefers signed in and launches once with the first prompt", async () => {
  const { invoke, openAgentSession, box } = await draft();
  const suggested = screen.getByLabelText(/^Edit agent name/).textContent;
  expect(suggested).toMatch(/^[A-Z]/);
  expect((screen.getByLabelText("Harness") as HTMLSelectElement).value).toBe("agy");
  fireEvent.keyDown(screen.getByLabelText("Harness"), { key: "Enter" });
  const items = screen.getAllByRole("menuitem");
  expect(items.map(item => item.getAttribute("value"))).toEqual(["agy", "claude"]);
  expect(items[0].getAttribute("aria-current")).toBe("true");
  fireEvent.click(items[0]);
  invoke.mockResolvedValueOnce({ name:suggested, sessionId:"s_one" });
  fireEvent.keyDown(box,{key:"Enter"});
  send();
  await waitFor(() => expect(openAgentSession).toHaveBeenCalledWith(suggested));
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith("agent_launch",{
    kind:"agy", name:suggested, initialPrompt:"Hello!",
    expectedGatewayUrl:status.gatewayUrl, expectedSourceGeneration:"first",
  });
});

it("preserves manual case and draft on a refused launch with a different harness", async () => {
  const { invoke, box } = await draft();
  edit("Willa");
  chooseProgram("claude");
  invoke.mockRejectedValueOnce(new Error("Use a different agent name"));
  send();
  expect((await screen.findByRole("alert")).textContent).toContain("Choose another agent name");
  expect((box as HTMLTextAreaElement).value).toBe("Hello!");
  expect(invoke).toHaveBeenLastCalledWith("agent_launch",expect.objectContaining({ name:"Willa",kind:"claude" }));
});

it("marks a picker for the keyboard only, never after a click", async () => {
  await draft();
  const page = screen.getByLabelText("New agent");
  fireEvent.pointerDown(screen.getByLabelText("Harness"));
  expect(page.hasAttribute("data-pointer")).toBe(true);
  fireEvent.keyDown(screen.getByLabelText("Harness"), { key: "Tab" });
  expect(page.hasAttribute("data-pointer")).toBe(false);
});

it("distinguishes a missing route from no installation and lets the user check again", async () => {
  const { ui, invoke } = fixture({harnesses:[]});
  invoke.mockResolvedValueOnce(null);
  render(<FirstChat ui={ui} />);
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  fireEvent.keyDown(await screen.findByText("Choose one"), {key:"ArrowDown"});
  fireEvent.click(await screen.findByRole("menuitem", {name:/Claude/}));
  expect(await screen.findByText("Lens cannot set up Claude Code on this computer.")).toBeTruthy();
  expect(open).not.toHaveBeenCalled();
  expect(screen.queryAllByLabelText(/^Install /)).toHaveLength(0);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByLabelText("Message")).toBeNull();
  invoke.mockResolvedValueOnce({harnesses:[row("claude","signed_in")]});
  fireEvent.click(screen.getByText("Get it from the maker’s site"));
  expect(open).not.toHaveBeenCalled();
  await screen.findByLabelText("Harness");
  open.mockRestore();
});

it("does not fabricate installation results on a failed read", async () => {
  const { ui, invoke } = fixture();
  invoke.mockReset().mockRejectedValueOnce(new Error("Gateway unavailable"));
  render(<FirstChat ui={ui} />);
  expect((await screen.findByRole("alert")).textContent).toContain("Gateway unavailable");
  expect(screen.queryByLabelText("Message")).toBeNull();
  expect(screen.queryAllByLabelText(/^Install /)).toHaveLength(0);
});

it("prevents duplicate names and a launch after the authority changes", async () => {
  const { snapshot, invoke } = await draft();
  edit("Willa");
  snapshot.members.push({name:"willa"});
  send();
  expect(screen.getByRole("alert").textContent).toContain("taken");
  snapshot.status.sourceGeneration = "second";
  send();
  expect(invoke.mock.calls.every(([verb]) => verb === "harness_availability")).toBe(true);
});

it("keeps the advanced dialog and abandons drafts without a launch", async () => {
  const { ui, invoke } = fixture();
  const dispose = registerFirstChat(() => <FirstChat ui={ui} />);
  try {
    const landing = render(<WorkspaceLanding />);
    fireEvent.change(await screen.findByLabelText("Message"), { target: { value: "Explain something" } });
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toMatch(/^Explain/);
    edit("Willa");
    fireEvent.click(screen.getByLabelText("New agent settings"));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Willa");
    fireEvent.click(screen.getByText("Cancel"));
    landing.unmount();
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it("does not reoffer the sent message when refresh fails", async () => {
  const { invoke, refresh, box } = await draft();
  invoke.mockResolvedValueOnce({ name:"Willa",sessionId:"s_1" });
  refresh.mockRejectedValueOnce(new Error("offline"));
  send();
  expect((await screen.findByRole("alert")).textContent).toContain("could not open the chat");
  expect((box as HTMLTextAreaElement).value).toBe("");
  send();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("plays the opening once per fresh profile, stopping on input and staying still across remount and restart", async () => {
  localStorage.clear();
  beginFirstChatBoot();
  const show = async () => {
    const { ui } = fixture();
    const view = render(<FirstChat ui={ui} landing />);
    const field = await screen.findByLabelText("Message");
    return {
      field, unmount: view.unmount,
      glint: () => view.container.querySelector(".nx-first-mark > span"),
      active: () => view.container.querySelector(".nx-first-word [data-active=true]")?.textContent,
    };
  };
  const first = await show();
  expect(first.glint()).toBeTruthy();
  const preview = first.active();
  fireEvent.change(first.field, { target: { value: "H" } });
  expect(first.glint()).toBeNull();
  const selected = first.active();
  expect(selected).not.toEqual(preview);
  first.unmount();
  for (const reload of [false, true]) {
    if (reload) beginFirstChatBoot();
    const next = await show();
    expect(next.glint()).toBeNull();
    expect(next.active()).toEqual(selected);
    next.unmount();
  }
  localStorage.clear();
});

it.each([TILING_LAYOUT_STORAGE_KEY, LEGACY_RAIL_SHELL_STORAGE_KEY])("skips the opening on an existing profile with %s", async key => {
  localStorage.clear();
  localStorage.setItem(key, "{}");
  beginFirstChatBoot();
  const { ui } = fixture();
  const { container } = render(<FirstChat ui={ui} landing />);
  await screen.findByLabelText("Message");
  expect(container.querySelector(".nx-first-mark > span")).toBeNull();
  localStorage.clear();
});

it("pins the Advanced launch to the same Gateway and generation as the draft", async () => {
  const { invoke, openAgentSession } = await draft();
  edit("Willa");
  fireEvent.click(screen.getByLabelText("New agent settings"));
  invoke.mockResolvedValueOnce({name: "Willa", sessionId: "s_willa"});
  fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));
  await waitFor(() => expect(openAgentSession).toHaveBeenCalledWith("Willa"));
  expect(invoke).toHaveBeenLastCalledWith("agent_launch", expect.objectContaining({
    kind: "agy", name: "Willa", expectedGatewayUrl: status.gatewayUrl, expectedSourceGeneration: "first",
    initialPrompt: "Hello!",
  }));
});

it("keeps edits across a restart and waits for a live harness before consuming the intro", async () => {
  localStorage.clear();
  beginFirstChatBoot();
  const { ui, invoke, snapshot } = fixture();
  let current = { ...snapshot, status: { ...status, connected: false } };
  Object.assign(ui.store, { getSnapshot: () => current });
  const view = render(<FirstChat ui={ui} landing />);
  expect(screen.getByText(/Getting ready/)).toBeTruthy();
  expect(screen.queryByText("Look again")).toBeNull();
  expect(screen.queryByLabelText(/^Edit agent name/)).toBeNull();
  current = snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  const field = await screen.findByLabelText("Message");
  expect(view.container.querySelector(".nx-first-mark > span")).toBeTruthy();
  edit("Rosa");
  fireEvent.click(screen.getByText("Reviewer"));
  fireEvent.change(field, {target:{value:"My long first message"}});
  chooseProgram("claude");
  field.focus();
  current = { ...snapshot, status: { ...status, connected: false } };
  view.rerender(<FirstChat ui={ui} landing />);
  expect(screen.getByText(/Getting ready/)).toBeTruthy();
  expect(screen.queryByText("Look again")).toBeNull();
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, {target:{value:"My long first message continued"}});
  expect((screen.getByLabelText("Send") as HTMLButtonElement).disabled).toBe(true);
  invoke.mockResolvedValueOnce(defaults);
  current = { ...snapshot, status: { ...status, sourceGeneration: "next" } };
  view.rerender(<FirstChat ui={ui} landing />);
  await screen.findByLabelText("Harness");
  expect(document.activeElement).toBe(field);
  expect((field as HTMLTextAreaElement).value).toBe("My long first message continued");
  expect(screen.getByText("Reviewer").closest("button")?.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByLabelText("Edit agent name: Rosa")).toBeTruthy();
  expect((screen.getByLabelText("Harness") as HTMLSelectElement).value).toBe("claude");
  expect(view.container.querySelector(".nx-first-mark > span")).toBeNull();
  expect(invoke.mock.calls.every(([verb]) => verb === "harness_availability")).toBe(true);
  localStorage.clear();
});

it("shows progress and restores message focus after refusal", async () => {
  const { box, invoke } = await draft();
  edit("Rosa");
  let refuse!: (reason: Error) => void;
  invoke.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
  send();
  expect(screen.getByRole("status").textContent).toBe("Working");
  refuse(new Error("Name refused"));
  await screen.findByRole("alert");
  expect(document.activeElement).toBe(box);
});

it("creates a project inline, omits unverified skills and preserves the selection after refusal", async () => {
  const { invoke, box } = await draft();
  addRoleSkill("p42", "reviewer", "audit-work");
  runtime.projects.create.mockResolvedValueOnce({id: "p42", name: "My shop"});
  fireEvent.click(screen.getByText("Reviewer"));
  expect(screen.getByPlaceholderText("What should I review?")).toBe(box);
  fireEvent.click(screen.getByText("Create a new project"));
  const field = screen.getByLabelText("Project name");
  fireEvent.change(field, {target:{value:"My shop"}});
  fireEvent.keyDown(field, {key:"Enter"});
  await screen.findByLabelText("Project");
  await waitFor(() => expect(document.activeElement).toBe(box));
  expect(runtime.projects.create).toHaveBeenCalledTimes(1);
  edit("Rosa");
  invoke.mockRejectedValueOnce(new Error("Launch refused"));
  send();
  expect((await screen.findByRole("alert")).textContent).toBe("Lens could not start Rosa. Launch refused.");
  expect(invoke).toHaveBeenLastCalledWith("agent_launch", expect.objectContaining({
    role:"reviewer", displayRoleOnly:true, project:"My shop", name:"Rosa", kind:"agy",
    initialPrompt: "Your role is Reviewer.\n\nHello!",
  }));
  expect((screen.getByLabelText("Project") as HTMLSelectElement).value).toBe("p42");
  expect((box as HTMLTextAreaElement).value).toBe("Hello!");
  invoke.mockResolvedValueOnce({name:"Rosa",sessionId:"s2"});
  send();
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  expect(invoke.mock.calls[2]).toEqual(invoke.mock.calls[1]);
});

it("sends a projectless role as plain guidance and checks the roster after a lost answer", async () => {
  const { invoke, snapshot, refresh } = await draft();
  edit("Rosa");
  fireEvent.click(screen.getByText("Reviewer"));
  invoke.mockRejectedValueOnce(new Error("Gateway disappeared"));
  refresh.mockImplementationOnce(async () => { snapshot.members.push({name: "Rosa"}); });
  send();
  expect((await screen.findByRole("alert")).textContent).toContain("Rosa now exists");
  expect(invoke).toHaveBeenLastCalledWith("agent_launch", expect.objectContaining({
    role:"reviewer", displayRoleOnly:true,
    initialPrompt:"Your role is Reviewer.\n\nHello!",
  }));
  send();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each(["claude", "codex", "agy", "opencode", "hermes"])("asks older Gateways for %s over ACP", async kind => {
  const { invoke } = await draft(null);
  chooseProgram(kind);
  expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
  invoke.mockResolvedValueOnce({ name: "Willa", sessionId: "s_one" });
  send();
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith("agent_launch",
    expect.objectContaining({ kind, headless: true })));
});

it.each(["claude", "codex", "agy", "opencode", "hermes"])("prefers ACP for %s", async kind => {
  const { invoke } = await draft({ harnesses: [
    { ...row(kind), launchable: { headed: kind === "codex", headless: true } },
  ] });
  expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
  invoke.mockResolvedValueOnce({ name: "Willa", sessionId: "s_one" });
  send();
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith("agent_launch",
    expect.objectContaining({ kind, headless: true })));
});

it("allows a deliberate terminal launch when both modes work", async () => {
  const { invoke } = await draft({ harnesses: [
    { ...row("codex"), launchable: { headed: true, headless: true } },
  ] });
  fireEvent.click(screen.getByLabelText("New agent settings"));
  expect(screen.getByRole("button", { name: /Headless/ }).getAttribute("data-on")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: /Headed PTY/ }));
  invoke.mockResolvedValueOnce({ name:"Rosa", sessionId:"s2" });
  fireEvent.click(screen.getByRole("button", { name: "Launch agent" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke.mock.calls[1][1]).not.toHaveProperty("headless");
});

it("limits Advanced to installed harnesses and their reported modes", async () => {
  await draft({ harnesses: [row("claude"), row("agy", "unknown", false),
    { ...row("codex"), launchable: { headed: false, headless: true } },
    { ...row("hermes"), launchable: { headed: false, headless: false } },
  ] });
  fireEvent.click(screen.getByLabelText("New agent settings"));
  expect(screen.getAllByRole("radio")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: /Headless/ })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "codex" }));
  expect(screen.queryByRole("button", { name: /Headed PTY/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Headless/ }).getAttribute("data-on")).toBe("true");
});

it("offers signed-out OpenCode over ACP and sends without signing in", async () => {
  const { invoke } = await draft({ harnesses: [
    { ...row("opencode", "signed_out"), launchable: { headed: false, headless: true } },
  ] });
  expect(screen.getByText(/You can chat without an account/)).toBeTruthy();
  invoke.mockResolvedValueOnce({ name: "Willa", sessionId: "s_one" });
  send();
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith("agent_launch", expect.objectContaining({
    kind: "opencode", headless: true, initialPrompt: "Hello!",
  })));
});

it("explains an OpenCode sign-in refusal and keeps the message", async () => {
  const { invoke, box } = await draft({ harnesses: [row("opencode")] });
  invoke.mockRejectedValueOnce(new Error("Authentication required"));
  send();
  await screen.findByText(/OpenCode needs you to sign in before it can answer/);
  expect((box as HTMLTextAreaElement).value).toBe("Hello!");
  expect(screen.getByRole("button", { name: "Sign in via a Lens terminal tab" })).toBeTruthy();
});

it("uses a terminal fallback when ACP is unavailable", async () => {
  const { invoke } = await draft({ harnesses: [
    { ...row("opencode"), launchable: { headed: true, headless: false } },
  ] });
  expect(screen.queryByText(/will start in a terminal/)).toBeNull();
  invoke.mockResolvedValueOnce({ name: "Rosa", sessionId: "s2" });
  send();
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke.mock.calls[1][1]).not.toHaveProperty("headless");
});

it.each(["opencode", "hermes"])("labels the Lens terminal before signing into %s", async kind => {
  const { invoke } = await draft({ harnesses: [row(kind, "signed_out")] });
  expect(screen.getByRole("button", {name: "Sign in via a Lens terminal tab"})).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it.each(["opencode", "hermes"])("names no terminal tab for %s where Lens cannot start a shell", async kind => {
  vi.stubGlobal("lensElectron", { localShells: false });
  await draft({ harnesses: [row(kind, "signed_out")] });
  expect(screen.getByRole("button", {name: "Sign in"})).toBeTruthy();
  expect(screen.queryByText(/terminal tab/)).toBeNull();
});

it.each(['HarnessId("claude") operator action required for session (acp error code -32000 requires operator action)', "waiting for setup", "harness.auth.sign_in_required", "Authentication required"])(
  "offers harness sign-in after %s", async reason => {
    const { invoke } = await draft();
    invoke.mockRejectedValueOnce(new Error(reason));
    send();
    await screen.findByRole("alert");
    expect(screen.getByRole("button", {name:"Sign in"})).toBeTruthy();
  },
);

it("opens account sign-in before a known signed-out ACP start", async () => {
  const { invoke } = await draft({ harnesses: [
    { ...row("claude", "signed_out"), launchable: { headed: true, headless: true } },
  ] });
  invoke.mockResolvedValueOnce({harnesses: []});
  send();
  await screen.findByRole("dialog");
  expect(invoke.mock.calls.some(([verb]) => verb === "agent_launch")).toBe(false);
});

it("returns from account sign-in with the same draft and only launches on explicit Send", async () => {
  const { invoke, box } = await draft({harnesses:[row("codex","signed_out")]});
  edit("Rosa");
  fireEvent.click(screen.getByText("Reviewer"));
  runtime.projects.create.mockResolvedValueOnce({id:"p42", name:"My shop"});
  fireEvent.click(screen.getByText("Create a new project"));
  const field = screen.getByLabelText("Project name");
  fireEvent.change(field, {target:{value:"My shop"}});
  fireEvent.keyDown(field, {key:"Enter"});
  await screen.findByLabelText("Project");
  invoke.mockResolvedValueOnce({harnesses:[
    {harness:"claude", label:"Claude", modes:["browser"]},
    {harness:"codex", label:"Codex", modes:["device_code"]},
  ]}).mockResolvedValueOnce({providerAvailable:true,accounts:[]})
    .mockResolvedValueOnce({ok:true,loginId:"login",accountId:"a",harness:"codex",mode:"device_code",url:"https://auth.openai.com/device",userCode:"sample"})
    .mockResolvedValueOnce({loginId:"login",accountId:"a",mode:"device_code",harness:"codex",state:"succeeded"})
    .mockResolvedValueOnce({harnesses:[row("claude","signed_in"),row("codex","signed_in")]});
  fireEvent.click(screen.getByRole("button",{name:"Sign in"}));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => {
    const button = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Sign in");
    expect(button?.disabled).toBe(false);
    fireEvent.click(button!);
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {timeout:4000});
  expect(invoke).toHaveBeenCalledWith("accounts_login_start",expect.objectContaining({harness:"codex"}));
  expect(invoke.mock.calls.some(([action]) => action === "agent_launch")).toBe(false);
  expect(screen.getByLabelText("Message")).toBe(box);
  expect((box as HTMLTextAreaElement).value).toBe("Hello!");
  invoke.mockResolvedValueOnce({name:"Rosa",sessionId:"s2"});
  send();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({
    name:"Rosa", role:"reviewer", project:"My shop", kind:"codex", initialPrompt:expect.stringContaining("Hello!"),
  })));
});

it.each(["Gateway authentication required", 'HarnessId("claude") operator action required for session (acp error code 402 requires operator action)', 'HarnessId("claude") operator action required for session (acp error code 403 requires operator action)'])("keeps other refusals separate from harness sign-in: %s", async reason => {
  const { invoke } = await draft();
  invoke.mockRejectedValueOnce(new Error(reason));
  send();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", {name:"Sign in"})).toBeNull();
});

it("only changes the quiet cue after twenty seconds", () => {
  vi.useFakeTimers();
  try {
    const view = render(<PendingWork />);
    act(() => { vi.advanceTimersByTime(19_999); });
    expect(screen.getByRole("status").textContent).toBe("Working");
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByRole("status").textContent).toBe("Still working on it");
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("turns into the chat on Send and hands the message, the draft and the caret to the agent's own chat", async () => {
  const f = withChat(await draft());
  edit("Willa");
  f.box.focus();
  send();
  await waitFor(() => expect(chat().textContent).toContain("Hello!"));
  expect(chat().textContent).not.toMatch(/Starting|Started|Model not reported|Folder unavailable/);
  expect(chat().querySelector(".lens-aux-working-dot")).toBeTruthy();
  expect(chat().querySelector(".lens-composer-chip-model")?.textContent).toBe("Default model");
  expect(chat().querySelector(".lens-composer-scope-bar")?.textContent).toBe("No project");
  expect(screen.queryByText("Starting Willa…")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(chatBox()));
  fireEvent.change(chatBox(), { target: { value: "And then" } });
  Object.assign(f.snapshot, { members: [{ name: "Willa", agentId: "a_1", sessionId: "s_1" }] });
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  const authority = { agentId: "a_1", sessionId: "s_1", gatewayUrl: status.gatewayUrl };
  await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledWith("Willa", authority));
  expect(f.rememberFirstMessage).toHaveBeenCalledWith("Willa", authority, expect.objectContaining({
    text: "Hello!", prompt: "Hello!",
  }));
  expect([...composerDraftRegistry(f.ui).retained.values()][0]).toMatchObject({ text: "And then", focus: true });
});

it("sends what was sent meanwhile, in order, once the agent is there", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("one", "two");
  Object.assign(f.snapshot, listed);
  expect(f.deliver).not.toHaveBeenCalled();
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  await waitFor(() => expect(f.deliver.mock.calls.map(call => call[2])).toEqual(["one", "two"]));
  for (const call of f.deliver.mock.calls) expect(call[3]).toMatchObject({ sessionAuthority: willa });
});

it("never opens or sends by name: a launched agent not listed yet keeps everything until a fresh list has it", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("one");
  await waitFor(() => expect(chatBox().value).toBe(""));
  fireEvent.change(chatBox(), { target: { value: "unsent" } });
  // Another agent took the name.
  Object.assign(f.snapshot, { members: [{ name: "Willa", agentId: "a_other", sessionId: "s_other" }] });
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  expect((await screen.findByRole("alert")).textContent).toContain("could not open the chat");
  expect(chatBox().value).toBe("unsent");
  fireEvent.change(chatBox(), { target: { value: "unsent!" } });
  fireEvent.click(await screen.findByText("Try again"));
  await waitFor(() => expect(f.refresh).toHaveBeenCalledTimes(2));
  expect(f.openAgentSession).not.toHaveBeenCalled();
  expect(f.deliver).not.toHaveBeenCalled();
  Object.assign(f.snapshot, listed);
  fireEvent.click(await screen.findByText("Try again"));
  await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledWith("Willa", willa));
  expect(kept(f.ui)[0]).toMatchObject({ text: "unsent!" });
  expect(f.deliver).toHaveBeenCalledTimes(1);
  expect(f.deliver).toHaveBeenCalledWith("session", "Willa", "one", expect.objectContaining({sessionAuthority: willa}));
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
});

it("keeps what was written for an agent whose start was left behind, without opening its chat", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("one");
  await waitFor(() => expect(chatBox().value).toBe(""));
  fireEvent.change(chatBox(), { target: { value: "unsent" } });
  cleanup();
  Object.assign(f.snapshot, listed);
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  await waitFor(() => expect(f.deliver.mock.calls.map(call => call[2])).toEqual(["one"]));
  expect(kept(f.ui)[0]).toMatchObject({ text: "unsent", focus: false });
  expect(f.openAgentSession).not.toHaveBeenCalled();
});

it("returns messages that could not leave to the chat's box, in order, after this page is gone", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("one", "two", "three");
  await waitFor(() => expect(chatBox().value).toBe(""));
  fireEvent.change(chatBox(), { target: { value: "unsent" } });
  f.deliver.mockRejectedValueOnce(new Error("Gateway offline"));
  f.openAgentSession.mockImplementation(() => cleanup());
  Object.assign(f.snapshot, listed);
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  await waitFor(() => expect(kept(f.ui)[0]?.text).toBe("one\n\ntwo\n\nthree\n\nunsent"));
  expect(f.deliver).toHaveBeenCalledTimes(1);
});

it("leaves projected failures with their own retry, returning only the unsent tail", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("one", "two", "three");
  f.deliver.mockImplementation(async (_mode, _name, text, options) => {
    if (text === "one") f.shown.add(options.clientMessageId);
    throw new Error("Gateway offline");
  });
  Object.assign(f.snapshot, listed);
  f.settle.resolve({ name: "Willa", sessionId: "s_1" });
  await waitFor(() => expect(kept(f.ui)[0]?.text).toBe("two\n\nthree"));
  expect(f.deliver.mock.calls.map(call => call[2])).toEqual(["one", "two"]);
});

it("keeps the same composer, sent follow-up and unsent draft through an explicit retry", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await sendMeanwhile("second");
  const box = chatBox();
  fireEvent.change(box, { target: { value: "And then" } });
  f.settle.reject(new Error("OpenCode executable was not found on PATH"));
  expect((await screen.findByRole("alert")).textContent).toContain("could not start");
  expect(chatBox()).toBe(box);
  expect(chat().textContent).toContain("Hello!");
  expect(chat().textContent).toContain("second");
  expect(box.value).toBe("And then");
  expect(chat().querySelector(".lens-aux-working-dot")).toBeNull();
  f.invoke.mockResolvedValueOnce({ name: "Willa", sessionId: "s_1" });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  Object.assign(f.snapshot, listed);
  await waitFor(() => expect(f.deliver).toHaveBeenCalledTimes(1));
  expect(f.invoke).toHaveBeenLastCalledWith("agent_launch", expect.objectContaining({ initialPrompt: "Hello!" }));
  expect(f.deliver.mock.calls[0]?.[2]).toBe("second");
  expect(kept(f.ui)[0]?.text).toBe("And then");
});

it.each(["before", "refusal", "occupied", "suggested", "online", "revived", "reused"])("continues only a safe explicit headless Send after login (%s)", async scenario => {
  const { ui, invoke, snapshot, openAgentSession } = await draft({ harnesses: [
    { ...row("codex", scenario === "before" ? "signed_out" : "unknown"), launchable: { headed: true, headless: true } },
  ] });
  if (scenario !== "suggested" && scenario !== "online") {
    // Willa is also a generated suggestion. Submitting it unchanged is not a manual rename.
    const initial = screen.getByLabelText(/^Edit agent name/).textContent;
    edit(initial === "Willa" ? "Rosa" : "Willa");
  }
  const original = screen.getByLabelText(/^Edit agent name/).textContent!;
  if (scenario !== "before") {
    invoke.mockRejectedValueOnce(new Error('HarnessId("codex") operator action required for account (401)'));
    send();
    if (scenario !== "refusal") Object.assign(snapshot, {members:[{
      name:original, agent:"codex", agentId:"a_1", sessionId:"s_1", presence:scenario === "online" ? "online" : "offline"
    }]});
    expect((await screen.findByRole("alert")).textContent).toBe("Sign in to Codex to start this chat.");
  }
  invoke.mockResolvedValueOnce({harnesses:[{harness:"codex",label:"Codex",modes:["device_code"]}]})
    .mockResolvedValueOnce({providerAvailable:true,accounts:[]})
    .mockResolvedValueOnce({ok:true,loginId:"login",accountId:"a",harness:"codex",mode:"device_code",url:"https://auth.openai.com/device",userCode:"sample"})
    .mockResolvedValueOnce({loginId:"login",accountId:"a",mode:"device_code",harness:"codex",state:"succeeded"})
    .mockResolvedValueOnce({name:original,sessionId:"s_2"});
  if (scenario === "revived" || scenario === "reused") {
    Object.assign(snapshot, { members: [{ name: original, agent: "codex", presence: "online",
      agentId: scenario === "revived" ? "a_1" : "a_2", sessionId: "s_new" }] });
  }
  if (scenario === "before") send();
  else fireEvent.click(screen.getByRole("button",{name:"Sign in"}));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => {
    const button = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Sign in");
    expect(button?.disabled).toBe(false);
    fireEvent.click(button!);
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), {timeout:4000});
  const launches = invoke.mock.calls.filter(([action]) => action === "agent_launch");
  expect(launches).toHaveLength(scenario === "refusal" || scenario === "suggested" ? 2 : 1);
  expect(launches.at(-1)?.[1]).toMatchObject({initialPrompt:"Hello!",headless:true});
  if (scenario === "suggested") expect(launches[1]?.[1].name).not.toEqual(original);
  if (scenario === "occupied") expect(screen.getByRole("alert").textContent).toContain("please choose another name");
  expect(openAgentSession).toHaveBeenCalledTimes(scenario === "occupied" || scenario === "reused" ? 0 : 1);
  if (scenario === "revived" || scenario === "online") {
    expect(openAgentSession).toHaveBeenCalledWith(original, {
      gatewayUrl: status.gatewayUrl, agentId: "a_1", sessionId: scenario === "revived" ? "s_new" : "s_1",
    });
    expect(kept(ui)).toMatchObject([{text:"Hello!", focus:true}]);
  }
});

it.each([true, false])("only retries an offline reservation after explicit startup rejection (%s)", async refused => {
  const { invoke, refresh, snapshot, box } = await draft({ harnesses: [row("opencode")] });
  const original = screen.getByLabelText(/^Edit agent name/).textContent!;
  refresh.mockImplementation(async () => Object.assign(snapshot, { members: [
    { name: original, agent: "opencode", agentId: "a1", presence: "offline" },
  ] }));
  invoke.mockRejectedValueOnce(new Error(refused ? "OpenCode executable was not found on PATH" : "The request timed out."));
  send();
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect((box as HTMLTextAreaElement).value).toBe("Hello!");
  const launches = () => invoke.mock.calls.filter(([verb]) => verb === "agent_launch");
  expect(launches()).toHaveLength(1);
  invoke.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(retry);
  if (refused) {
    await waitFor(() => expect(launches()).toHaveLength(2));
    expect(launches()[1][1].name).not.toBe(original);
    expect(launches()[1][1].initialPrompt).toBe("Hello!");
  } else {
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
    expect(launches()).toHaveLength(1);
  }
});

it("goes on as before while an answer takes longer than the wait, and starts nothing twice", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("agent_launch", expect.anything()));
  f.settle.reject(new Error('nexus gateway 503 on /api/v1/agents: {"error":{"message":"daemon IPC request timed out after 90000ms: r1"}}'));
  await waitFor(() => expect(f.refresh).toHaveBeenCalled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(within(chat()).getByRole("status").textContent).toBe("Working");
  await sendMeanwhile("And this");
  await waitFor(() => expect(within(chat()).getByText("And this")).toBeTruthy());
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
});

it("says so once nothing came of a start that took too long", async () => {
  const f = withChat(await draft());
  edit("Willa");
  send();
  await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("agent_launch", expect.anything()));
  f.settle.reject(new Error("The request timed out."));
  await waitFor(() => expect(f.refresh).toHaveBeenCalled());
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 100_000);
  try {
    expect((await screen.findByRole("alert", {}, { timeout: 3000 })).textContent).toBe("Lens could not start Willa.");
  } finally {
    now.mockRestore();
  }
}, 8000);

it("opens the exact late session automatically without resending or dropping edits", async () => {
  const f = withChat(await draft({ harnesses: [row("opencode")] }));
  edit("Willa");
  send();
  await waitFor(() => expect(chat()).toBeTruthy());
  f.settle.reject(new Error("The request timed out."));
  await waitFor(() => expect(f.refresh).toHaveBeenCalled());
  expect(f.openAgentSession).not.toHaveBeenCalled();
  fireEvent.change(chatBox(), { target: { value: "Later" } });
  Object.assign(f.snapshot, {
    members: [{ ...listed.members[0], agent: "opencode", presence: "online" }],
    runtimes: [{ agentId: "a_1", runtimeId: "s_1", active: true, harness: "opencode" }],
  });
  f.invoke.mockResolvedValueOnce({ live: true, events: [{ role: "operator", text: "Different prompt" }] })
    .mockResolvedValueOnce({ live: true, events: [{ role: "operator", text: "Hello!" }] });
  await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("observe_tail", {
    agentId: "a_1", sessionId: "s_1", name: "Willa", expectedGatewayUrl: status.gatewayUrl,
  }), { timeout: 2800 });
  expect(f.openAgentSession).not.toHaveBeenCalled();
  await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledWith("Willa", willa), { timeout: 3000 });
  expect(f.openAgentSession).toHaveBeenCalledTimes(1);
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
  expect(f.deliver).not.toHaveBeenCalled();
  expect(kept(f.ui)[0]).toMatchObject({ text: "Later" });
}, 8000);

it("never infers login or retries while a timed-out launch still exists", async () => {
  const { invoke, snapshot, refresh } = await draft();
  edit("Willa");
  invoke.mockRejectedValueOnce(new Error("The request timed out."));
  refresh.mockImplementationOnce(async () => Object.assign(snapshot, listed));
  send();
  await screen.findByRole("alert");
  expect(screen.queryByRole("button",{name:"Sign in"})).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  send();
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
});

it("keeps one editable first message through installation and sends once when the program is ready", async () => {
  const {ui, invoke} = fixture({harnesses:[]});
  const harnesses = [{kind:"opencode", supported:true}];
  const job = {kind:"opencode" as const, jobId:"one", revision:1, state:"downloading" as const, doneBytes:2,totalBytes:null};
  invoke.mockResolvedValueOnce({harnesses, jobs:[]}).mockResolvedValueOnce(job);
  render(<FirstChat ui={ui} />);
  fireEvent.keyDown(await screen.findByText("Choose one"), {key:"ArrowDown"});
  fireEvent.click(await screen.findByRole("menuitem"));
  const box = await screen.findByLabelText("Message");
  fireEvent.change(box,{target:{value:"First"}});
  send();
  fireEvent.change(box,{target:{value:"Edited"}});
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(0);
  const ready = {...job, state:"ready" as const,revision:2};
  invoke.mockResolvedValueOnce({harnesses,jobs:[ready]})
    .mockResolvedValueOnce({harnesses:[]})
    .mockResolvedValueOnce({harnesses:[row("opencode","signed_out")]})
    .mockResolvedValueOnce({name:"Mara",sessionId:"s_new"});
  installEvent(ui,{gatewayUrl:status.gatewayUrl,job:ready});
  await screen.findByText("Checking that it works");
  expect(screen.getByLabelText("Message")).toBe(box);
  fireEvent.change(box,{target:{value:"Last edit"}});
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({
    headless:true, kind:"opencode",initialPrompt:"Last edit",
  })), {timeout:3000});
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
  expect(invoke.mock.calls.filter(([verb]) => verb === "harness_install_action")).toHaveLength(1);
});

it("waits a minute for the bundled service before offering a manual retry", async () => {
  vi.useFakeTimers();
  try {
    const {ui,snapshot,refresh} = fixture();
    snapshot.status.connected = false;
    refresh.mockRejectedValue(new Error("starting"));
    render(<FirstChat ui={ui} landing />);
    await act(() => vi.advanceTimersByTimeAsync(59999));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Look again")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("alert").textContent).toBe("Lens could not connect. Try again.");
    fireEvent.click(screen.getByText("Look again"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Getting ready/)).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("shows the local keyring notice only for the local computer while offline", async () => {
  for (const offlineGatewayUrl of ["https://remote.example", "http://127.0.0.1:4100"]) {
    const { ui, snapshot } = fixture();
    Object.assign(snapshot.status, { connected: false, gatewayUrl: undefined, offlineGatewayUrl });
    Object.assign(snapshot, { localOwnerNotice: "Local owner notice" });
    const view = render(<FirstChat ui={ui} landing />);
    await act(async () => {});
    expect(!!screen.queryByText("Local owner notice")).toBe(offlineGatewayUrl === "http://127.0.0.1:4100");
    view.unmount();
  }
});

it("shows first-start copy and waits two minutes before failing when Nexus is young, then connects on its own", async () => {
  vi.useFakeTimers();
  try {
    const { ui, snapshot, refresh } = fixture();
    snapshot.status.connected = false;
    (snapshot as Record<string, unknown>).localStarting = true;
    (snapshot as Record<string, unknown>).localFirstStart = true;
    refresh.mockRejectedValue(new Error("starting"));
    const first = render(<FirstChat ui={ui} landing />);
    expect(screen.getByText(/Starting for the first time\. This can take a minute\./)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(119_999));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("alert").textContent).toBe("Lens could not connect. Try again.");
    first.unmount();

    // When Nexus becomes ready past one minute, FirstChat continues automatically without clicking retry.
    const listeners = new Set<() => void>();
    const second = fixture();
    let currentSnapshot: Record<string, unknown> = {
      ...second.snapshot,
      status: { ...second.snapshot.status, connected: false },
      localStarting: true,
      localFirstStart: true,
    };
    second.ui.store.getSnapshot = () => currentSnapshot as unknown as ReturnType<typeof second.ui.store.getSnapshot>;
    second.ui.store.subscribe = (fn: () => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    };
    second.refresh.mockRejectedValue(new Error("starting"));
    render(<FirstChat ui={second.ui} landing />);
    await act(() => vi.advanceTimersByTimeAsync(75_000));
    expect(screen.queryByRole("alert")).toBeNull();
    second.refresh.mockImplementation(async () => {
      currentSnapshot = {
        ...currentSnapshot,
        status: { ...second.snapshot.status, connected: true },
        localStarting: false,
        localFirstStart: false,
      };
      for (const listener of listeners) listener();
    });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Starting for the first time/)).toBeNull();
    expect(screen.getByLabelText("Message")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("immediately shows crash-loop reason with Copy details, read-only older-Nexus and incompatible-store notices, and keeps Quit working while starting", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const quitApp = vi.fn().mockResolvedValue(true);
  const restartNexus = vi.fn().mockResolvedValue({ state: "starting" });
  const prevElectron = window.lensElectron;
  window.lensElectron = {
    ...(prevElectron ?? {}),
    quitApp,
    restartNexus,
  } as NonNullable<typeof window.lensElectron>;
  try {
    // 0a. While starting/connecting (even when desktop firstPrograms are present), Quit is available and interactive right away.
    const startingFix = fixture();
    startingFix.snapshot.status.connected = false;
    Object.assign(startingFix.snapshot, { localStarting: true, localFirstStart: true });
    window.lensElectron = {
      ...(prevElectron ?? {}),
      quitApp,
      restartNexus,
      firstPrograms: vi.fn().mockResolvedValue({ harnesses: [{ kind: "opencode", installed: true }] }),
    } as NonNullable<typeof window.lensElectron>;
    const startingView = render(<FirstChat ui={startingFix.ui} landing />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(quitApp).toHaveBeenCalledTimes(1);
    startingView.unmount();

    // 1. Terminal localFailure ends wait immediately (no 60s wait) and offers Copy details, Try again, and Quit.
    const failedFix = fixture();
    failedFix.snapshot.status.connected = false;
    Object.assign(failedFix.snapshot, {
      localFailure: {
        state: "failed",
        reason: "Gateway exited (code=1): recording_hotcache_permissions_invalid",
        details: "State: failed\nError: recording_hotcache_permissions_invalid",
        logFilePath: "C:\\Users\\demo\\lens-nexus.jsonl",
      },
    });
    const failedView = render(<FirstChat ui={failedFix.ui} landing />);
    expect(screen.getByRole("alert").textContent).toContain("recording_hotcache_permissions_invalid");
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("recording_hotcache_permissions_invalid"));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(restartNexus).toHaveBeenCalledTimes(1);
    expect(restartNexus).toHaveBeenLastCalledWith("user-retry");
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(quitApp).toHaveBeenCalledTimes(2);
    failedView.unmount();

    // 2. Older Nexus running shows plain message with PID/version + Try again (calls supervisor restart), Copy details, and Quit.
    const olderFix = fixture();
    olderFix.snapshot.status.connected = false;
    const older = Object.assign(olderFix.snapshot, {
      localOlderDaemon: {
        pid: 4242,
        detectedVersion: "0.1.8",
        expectedVersion: "0.3.6",
        reason: "An older Nexus (0.1.8) is running.",
        details: "PID: 4242",
      },
    });
    const useBundledNexus = vi.fn().mockResolvedValue("stop_failed");
    window.lensElectron = { ...window.lensElectron!, useBundledNexus };
    const olderView = render(<FirstChat ui={olderFix.ui} landing />);
    expect(screen.getByRole("alert").textContent).toContain("An older Nexus is running");
    expect(screen.getByRole("alert").textContent).toContain("PID 4242");
    expect(screen.queryByRole("button", { name: /Stop it/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(restartNexus).toHaveBeenCalledTimes(2);
    expect(restartNexus).toHaveBeenLastCalledWith("user-retry");
    expect(useBundledNexus).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Use Lens' Nexus" })); });
    expect(useBundledNexus).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/could not confirm/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("PID: 4242"));
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(quitApp).toHaveBeenCalledTimes(3);
    olderView.unmount();

    Object.assign(older.localOlderDaemon, {
      managed: true,
      npmManaged: true,
      npmUpdateAvailable: true,
      updateKind: "npm",
      updateCommand: "npm install -g @egregore/nexus@latest && nexus daemon install",
      detectedVersion: "0.3.7",
      expectedVersion: "0.3.10",
    });
    const managedNpmView = render(<FirstChat ui={olderFix.ui} landing />);
    expect(screen.queryByRole("button", { name: "Use Lens' Nexus" })).toBeNull();
    expect((screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(false);
    const npmAlertText = screen.getByRole("alert").textContent ?? "";
    expect(npmAlertText).toContain("This computer runs Nexus 0.3.7. Lens needs 0.3.10 or newer. Run this command in a terminal to update Nexus, then choose Try again.");
    expect(npmAlertText).not.toContain("PID 4242");
    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    expect(writeText).toHaveBeenLastCalledWith("npm install -g @egregore/nexus@latest && nexus daemon install");
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("PID: 4242"));
    managedNpmView.unmount();

    const bundledCmd = "'/opt/Egregore Lens/resources/nexus/bin/nexus' daemon install --binary '/opt/Egregore Lens/resources/nexus/bin/nexus' && NEXUS_GATEWAY_BIN='/opt/Egregore Lens/resources/nexus/gateway/scripts/nexus-gateway.mjs' PATH='/opt/Egregore Lens/resources/nexus/node-runtime':\"$PATH\" '/opt/Egregore Lens/resources/nexus/bin/nexus' gateway install";
    Object.assign(older.localOlderDaemon, {
      managed: true,
      npmManaged: true,
      npmUpdateAvailable: false,
      updateKind: "bundled",
      updateCommand: bundledCmd,
      detectedVersion: "0.3.7",
      expectedVersion: "0.3.10",
    });
    const managedBundledView = render(<FirstChat ui={olderFix.ui} landing />);
    expect(screen.queryByRole("button", { name: "Use Lens' Nexus" })).toBeNull();
    const bundledAlertText = screen.getByRole("alert").textContent ?? "";
    expect(bundledAlertText).toContain("This computer runs Nexus 0.3.7. Lens needs 0.3.10 or newer. Run this command in a terminal to switch to the Nexus that came with Lens, then choose Try again. Your chats and agents are kept. Running agents stop briefly.");
    expect(bundledAlertText).not.toContain("@egregore/nexus@latest");
    expect(bundledAlertText).not.toContain("PID 4242");
    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    expect(writeText).toHaveBeenLastCalledWith(bundledCmd);
    managedBundledView.unmount();

    Object.assign(older.localOlderDaemon, {
      managed: true,
      npmManaged: true,
      npmUpdateAvailable: false,
      updateKind: "appimage",
      updateCommand: null,
      detectedVersion: "0.3.7",
      expectedVersion: "0.3.10",
    });
    const managedAppImageView = render(<FirstChat ui={olderFix.ui} landing />);
    const appImageAlertText = screen.getByRole("alert").textContent ?? "";
    expect(appImageAlertText).toContain("This computer runs Nexus 0.3.7. Lens needs 0.3.10 or newer. Install the Lens .deb package to switch.");
    expect(appImageAlertText).not.toContain("@egregore/nexus@latest");
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy details" })).toBeTruthy();
    managedAppImageView.unmount();

    Object.assign(older.localOlderDaemon, {
      managed: true,
      npmManaged: true,
      npmUpdateAvailable: undefined,
      updateKind: undefined,
      updateCommand: undefined,
    });
    const managedUnverifiedView = render(<FirstChat ui={olderFix.ui} landing />);
    expect(screen.getByRole("alert").textContent ?? "").not.toContain("@egregore/nexus@latest");
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    managedUnverifiedView.unmount();

    // 3. Incompatible store shows plain message naming the store folder + Try again (calls supervisor restart), Copy details, and Quit.
    const storeFix = fixture();
    storeFix.snapshot.status.connected = false;
    Object.assign(storeFix.snapshot, {
      localIncompatibleStore: {
        storePath: "C:\\Users\\demo\\.nexus",
        reason: "unsupported Nexus database schema",
        summary: "Nexus cannot open the older store in C:\\Users\\demo\\.nexus (unsupported Nexus database schema).",
        details: "unsupported Nexus database schema\nStore folder: C:\\Users\\demo\\.nexus",
      },
    });
    const storeView = render(<FirstChat ui={storeFix.ui} landing />);
    expect(screen.getByText(/C:\\Users\\demo\\\.nexus/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Move old store/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(restartNexus).toHaveBeenCalledTimes(3);
    expect(restartNexus).toHaveBeenLastCalledWith("user-retry");
    fireEvent.click(screen.getByRole("button", { name: "Copy details" }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("C:\\Users\\demo\\.nexus"));
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(quitApp).toHaveBeenCalledTimes(4);
    storeView.unmount();

    // 4. Connected Gateway requiring sign-in shows "Sign in" immediately, never "Getting ready...".
    const signInFix = fixture();
    Object.assign(signInFix.snapshot.status, {
      connected: true,
      writeAuthenticated: false,
      error: "Sign in to this Gateway to continue.",
    });
    signInFix.snapshot.errors = { members: "HTTP 401 not logged in" };
    render(<FirstChat ui={signInFix.ui} landing />);
    expect(screen.getByText(/Sign in to this Gateway to continue\./)).toBeTruthy();
    expect(screen.queryByText(/Getting ready/)).toBeNull();
  } finally {
    window.lensElectron = prevElectron;
  }
});

async function freshInstall(kind: "claude" | "codex" | "agy" | "hermes", options: {
  signed?: string; queue?: boolean; authenticated?: boolean; terminal?: boolean; delayed?: boolean;
} = {}) {
  let delayed = options.delayed;
  const f = fixture({ harnesses: [] });
  const { ui, invoke, snapshot } = f;
  Object.assign(snapshot.status, { writeAuthenticated: options.authenticated ?? true });
  const open = vi.fn().mockResolvedValue({ok:true});
  vi.stubGlobal("lensElectron", { openExternal: open });
  const harness = kind === "agy" ? "antigravity" : kind;
  const host = kind === "agy" ? "accounts.google.com" : kind === "codex" ? "auth.openai.com" : "claude.com";
  const flow = {
    ok: true, loginId: "login-1", accountId: "account-1", harness,
    mode: options.terminal ? "terminal" : "browser", url: `https://${host}/login?state=private`,
  };
  const harnesses = [{kind, supported:true}];
  const job = {kind, jobId:"new", revision:1, state:"downloading" as const, doneBytes:2, totalBytes:null};
  const ready = {...job, state:"ready" as const, revision:2};
  invoke.mockResolvedValueOnce({harnesses,jobs:[]}).mockResolvedValueOnce(job);
  const view = render(<FirstChat ui={ui} />);
  fireEvent.keyDown(await screen.findByText("Choose one"), {key:"ArrowDown"});
  fireEvent.click(await screen.findByRole("menuitem"));
  fireEvent.change(await screen.findByLabelText("Message"), {target:{value:"Hold this"}});
  if (options.queue !== false) send();
  expect(open).not.toHaveBeenCalled();
  const available = {harnesses:[{...row(kind, options.signed ?? "signed_out"), launchable:{headed:true,headless:true}}]};
  invoke.mockResolvedValueOnce({harnesses,jobs:[ready]}).mockResolvedValueOnce(available)
    .mockImplementation(async (verb: string) => {
      switch (verb) {
        case "accounts_login_harnesses":
          if (delayed) { delayed = false; return {harnesses:[]}; }
          return {harnesses:[{harness,label:harness,modes:["browser"],defaultMode:"browser"}]};
        case "accounts_list": return {providerAvailable:true,accounts:[]};
        case "accounts_login_start": return flow;
        case "accounts_login_cancel": return {ok:true};
        case "accounts_login_status": return {...flow,state:"succeeded"};
        case "harness_availability": return available;
        case "agent_launch": return {name:"Mara",sessionId:"s_new"};
        default: throw Error("unexpected command " + verb);
      }
    });
  await act(async () => installEvent(ui,{gatewayUrl:status.gatewayUrl,job:ready}));
  const calls = (name:string) => invoke.mock.calls.filter(([verb])=>verb === name);
  return {...f, view, flow, open, calls};
}

it.each(["claude","codex","agy"] as const)("offers browser sign-in once for newly installed %s and opens nothing by itself", async kind => {
  const { open, calls, flow, view } = await freshInstall(kind, {signed: kind === "agy" ? "unknown" : "signed_out"});
  try {
    await screen.findByText("Open in browser");
    expect(calls("accounts_login_start")).toEqual([["accounts_login_start",{harness:flow.harness}]]);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Open in browser"));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(open).toHaveBeenCalledExactlyOnceWith(flow.url);
    expect(document.body.innerHTML).not.toContain("state=private");
    expect(calls("agent_launch")).toHaveLength(0);
    fireEvent.click(screen.getByText("Open in browser"));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(calls("agent_launch")).toHaveLength(1), {timeout:4000});
    expect(calls("agent_launch")[0][1]).toMatchObject({kind, initialPrompt:"Hold this", headless:true});
    expect(calls("accounts_login_start")).toHaveLength(1);
    expect(calls("accounts_login_cancel")).toHaveLength(0);
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  } finally { view.unmount(); open.mockRestore(); }
});

it.each(["cancel","edit","unrequested","source","terminal"] as const)("protects a newly installed program’s first draft on %s", async scenario => {
  const {open,calls,view,snapshot} = await freshInstall("codex", {queue:scenario !== "unrequested", terminal:scenario === "terminal"});
  try {
    if (scenario === "terminal") {
      await screen.findByText("Try again");
      expect(open).not.toHaveBeenCalled();
      expect(screen.queryByText(/terminal/i)).toBeNull();
      expect(calls("accounts_login_cancel")).toHaveLength(1);
    } else {
      await screen.findByText("Open in browser");
      if (scenario === "cancel") {
        fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
        expect(calls("accounts_login_cancel")).toEqual([["accounts_login_cancel",{loginId:"login-1"}]]);
      } else {
        if (scenario === "edit") fireEvent.change(screen.getByLabelText("Message"),{target:{value:"Changed"}});
        if (scenario === "source") snapshot.status.sourceGeneration = "replacement";
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 2200)); });
      }
    }
    expect(calls("agent_launch")).toHaveLength(0);
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(scenario === "edit" ? "Changed" : "Hold this");
  } finally { view.unmount(); open.mockRestore(); }
});

it.each(["signed","hermes","unauthorized"] as const)("skips automatic browser sign-in for %s", async scenario => {
  const {open,calls,view} = await freshInstall(scenario === "hermes" ? "hermes" : "claude", {
    signed:scenario === "signed" ? "signed_in" : "signed_out", authenticated:scenario !== "unauthorized",
  });
  try {
    expect(calls("accounts_login_harnesses")).toHaveLength(0);
    expect(calls("accounts_login_start")).toHaveLength(0);
    expect(open).not.toHaveBeenCalled();
    expect(calls("agent_launch")).toHaveLength(scenario === "signed" ? 1 : 0);
  } finally { view.unmount(); open.mockRestore(); }
});

it("rechecks Accounts discovery without reinstalling when the new program was missing", async () => {
  const {open,calls,view} = await freshInstall("claude", {delayed:true});
  try {
    fireEvent.click(await screen.findByText("Try again"));
    await screen.findByText("Open in browser");
    expect(calls("accounts_login_harnesses")).toHaveLength(2);
    expect(calls("accounts_login_start")).toHaveLength(1);
    expect(calls("harness_install_action")).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();
  } finally { view.unmount(); open.mockRestore(); }
});
it("accepts Send at first paint and launches the edited message once after discovery", async () => {
  const {ui, snapshot, invoke} = fixture();
  let current = {...snapshot, status: {...status, connected:false}};
  Object.assign(ui.store, {getSnapshot: () => current});
  const view = render(<FirstChat ui={ui} landing />);
  const field = screen.getByLabelText("Message");
  fireEvent.change(field, {target:{value:"Early"}});
  send();
  send();
  expect(screen.getByText(/sent as soon/)).toBeTruthy();
  fireEvent.change(field, {target:{value:"Edited early"}});
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce({name:"Mara", sessionId:"new"});
  current = snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch", expect.objectContaining({
    initialPrompt:"Edited early", expectedSourceGeneration:"first",
  })));
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
});

it("keeps early text without sending it to a replacement authority", async () => {
  const {ui, snapshot, invoke} = fixture();
  let current = {...snapshot, status: {...status, connected:false}};
  Object.assign(ui.store, {getSnapshot: () => current});
  const view = render(<FirstChat ui={ui} landing />);
  fireEvent.change(screen.getByLabelText("Message"), {target:{value:"Private"}});
  send();
  current = {...snapshot, status:{...status, sourceGeneration:"replacement"}};
  view.rerender(<FirstChat ui={ui} landing />);
  await screen.findByLabelText("Harness");
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Private");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("carries a first-paint Send through program selection and installation", async () => {
  const {ui, invoke} = fixture({harnesses:[]});
  const harnesses = [{kind:"opencode", supported:true}];
  const job = {kind:"opencode" as const, jobId:"one", revision:1, state:"downloading" as const, doneBytes:2,totalBytes:null};
  invoke.mockResolvedValueOnce({harnesses, jobs:[]}).mockResolvedValueOnce(job);
  render(<FirstChat ui={ui} landing />);
  const box = screen.getByLabelText("Message");
  fireEvent.change(box, {target:{value:"Before choosing"}});
  send();
  fireEvent.keyDown(await screen.findByText("Choose one"), {key:"ArrowDown"});
  fireEvent.click(await screen.findByRole("menuitem"));
  await screen.findByText("Cancel");
  expect((box as HTMLTextAreaElement).value).toBe("Before choosing");
  expect(screen.getByText(/sent as soon/)).toBeTruthy();
  fireEvent.change(box,{target:{value:"Edited"}});
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(0);
  const ready = {...job, state:"ready" as const,revision:2};
  invoke.mockResolvedValueOnce({harnesses,jobs:[ready]})
    .mockResolvedValueOnce({harnesses:[]})
    .mockResolvedValueOnce({harnesses:[row("opencode","signed_out")]})
    .mockResolvedValueOnce({name:"Mara",sessionId:"s_new"});
  installEvent(ui,{gatewayUrl:status.gatewayUrl,job:ready});
  await screen.findByText("Checking that it works");
  expect(screen.getByLabelText("Message")).toBe(box);
  fireEvent.change(box,{target:{value:"Last edit"}});
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({
    headless:true, kind:"opencode",initialPrompt:"Last edit",
  })), {timeout:3000});
  expect(invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
  expect(invoke.mock.calls.filter(([verb]) => verb === "harness_install_action")).toHaveLength(1);
});

it("focuses the first desktop message instead of Maximize and respects later keyboard navigation", async () => {
  vi.stubGlobal("lensElectron", {});
  const { ui, snapshot } = fixture();
  let current = { ...snapshot, status: { ...status, connected: false } };
  Object.assign(ui.store, { getSnapshot: () => current });
  render(<div className="lens-shell-titlebar"><button>Maximize</button></div>);
  const maximize = screen.getByRole("button", { name: "Maximize" });
  maximize.focus();
  const view = render(<FirstChat ui={ui} landing />);
  expect(document.activeElement).toBe(screen.getByLabelText("Message"));
  maximize.focus();
  current = snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  await screen.findByLabelText("Harness");
  expect(document.activeElement).toBe(maximize);
});

it("leaves an already focused editor alone when the desktop landing mounts", async () => {
  vi.stubGlobal("lensElectron", {});
  const { ui } = fixture();
  render(<input aria-label="Editor" />);
  const editor = screen.getByLabelText("Editor");
  editor.focus();
  render(<FirstChat ui={ui} landing />);
  await screen.findByLabelText("Harness");
  expect(document.activeElement).toBe(editor);
});

it("keeps the first dropdown open across discovery and installer inventory", async () => {
  vi.stubGlobal("lensElectron", {firstPrograms: async () => ({})});
  const {ui, snapshot, invoke} = fixture({harnesses:[]});
  let current = {...snapshot, status:{...status,connected:false}};
  Object.assign(ui.store, {getSnapshot: () => current});
  const view = render(<FirstChat ui={ui} landing />);
  const landing = view.container.querySelector(".nx-first-chat")!;
  expect(landing.hasAttribute("data-lens-opening-ready")).toBe(false);
  expect(landing.hasAttribute("data-lens-opening-pending")).toBe(true);
  const trigger = screen.getByRole("button", {name:"Choose one"});
  fireEvent.keyDown(trigger, {key:"ArrowDown"});
  const menu = screen.getByRole("menu");
  const harnesses = ["codex","opencode","agy","claude"].map(kind => ({kind, supported:true}));
  let inventory!: () => void;
  invoke.mockReturnValueOnce(new Promise(done => { inventory = () => done({harnesses,jobs:[]}); }));
  current = snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  await waitFor(() => expect(screen.getAllByText("Not installed")).toHaveLength(4));
  expect(landing.hasAttribute("data-lens-opening-ready")).toBe(false);
  await act(async () => inventory());
  await waitFor(() => expect(landing.hasAttribute("data-lens-opening-ready")).toBe(true));
  expect(landing.hasAttribute("data-lens-opening-pending")).toBe(false);
  expect(screen.getByRole("menu")).toBe(menu);
  expect(screen.getByRole("button", {name:"Choose one"})).toBe(trigger);
  expect(invoke.mock.calls.map(([verb]) => verb)).toEqual(["harness_availability","harness_installations"]);
});

it("shows four choices immediately and uses an early selection instead of the signed-in default", async () => {
  let resolve!: (result: Record<string,boolean>) => void;
  vi.stubGlobal("lensElectron", {firstPrograms: () => new Promise(done => { resolve = done; })});
  const {ui,snapshot,invoke} = fixture();
  let current = {...snapshot,status:{...status,connected:false}};
  Object.assign(ui.store,{getSnapshot:()=>current});
  const view = render(<FirstChat ui={ui} landing />);
  expect(runtime.projects.list).not.toHaveBeenCalled();
  edit("Mara");
  expect(screen.getByText(/What do you like to use/)).toBeTruthy();
  const trigger = screen.getByRole("button",{name:"Choose one"});
  fireEvent.keyDown(trigger,{key:"ArrowDown"});
  expect(screen.getAllByText("Checking…")).toHaveLength(4);
  expect(screen.queryByText("Not installed")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem",{name:/Claude Code/}));
  expect(trigger.textContent).toContain("Claude Code");
  // Let Radix restore focus from the dismissed menu before opening it again.
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.keyDown(trigger,{key:"ArrowDown"});
  await act(async()=>resolve({claude:true,agy:true,opencode:false,codex:false}));
  expect(screen.getAllByText("Installed")).toHaveLength(2);
  expect(screen.getAllByText("Not installed")).toHaveLength(2);
  fireEvent.keyDown(screen.getByRole("menu"),{key:"Escape"});
  fireEvent.change(screen.getByLabelText("Message"),{target:{value:"Use Claude"}});
  send();
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce({name:"Mara",sessionId:"new"});
  current=snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  await waitFor(()=>expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({kind:"claude",name:"Mara"})));
  expect(invoke.mock.calls.filter(([verb])=>verb==="agent_launch")).toHaveLength(1);
});

it("switches programs in new chat and installs a missing choice without sending the draft", async () => {
  const { ui, snapshot, invoke } = fixture();
  Object.assign(snapshot.status, { writeAuthenticated: true });
  invoke.mockResolvedValueOnce({ harnesses: [{kind:"codex", supported:true}], jobs:[] })
    .mockResolvedValueOnce({kind:"codex",jobId:"new",revision:1,state:"downloading",doneBytes:0});
  render(<FirstChat ui={ui} />);
  const field = await screen.findByLabelText("Message") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "Keep this" } });
  chooseProgram("claude");
  expect(field.value).toBe("Keep this");
  fireEvent.keyDown(screen.getByLabelText("Harness"), { key: "Enter" });
  const codex = screen.getByRole("menuitem", {name:/Codex/});
  expect(codex.textContent).toContain("Not installed");
  // The tick is the last thing in the chosen row, never beside its name.
  const chosen = screen.getByRole("menuitem", { name: /Claude Code/ });
  expect(chosen.lastElementChild?.tagName).toBe("svg");
  expect(chosen.querySelector("b svg")).toBeNull();
  expect(codex.lastElementChild?.tagName).toBe("SPAN");
  fireEvent.click(codex);
  await screen.findByText("Downloading");
  edit("Rosa");
  expect(screen.getByLabelText("Edit agent name: Rosa")).toBeTruthy();
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Keep this");
  expect(invoke.mock.calls.filter(([verb]) => verb === "harness_install_action")).toHaveLength(1);
  expect(invoke.mock.calls.some(([verb]) => verb === "agent_launch")).toBe(false);
});

it("offers program choices and composer on new session over bridge://local with no programs installed", async () => {
  vi.stubGlobal("lensElectron", { firstPrograms: async () => ({ claude: false, agy: false, opencode: false, codex: false }) });
  const { ui, snapshot, invoke } = fixture({ harnesses: [] });
  Object.assign(snapshot.status, {
    gatewayUrl: "bridge://local",
    writeAuthenticated: true,
    sourceGeneration: "bridge-gen",
  });
  const harnesses = ["agy", "claude", "codex", "opencode"].map(kind => ({ kind, supported: true }));
  invoke
    .mockResolvedValueOnce({ harnesses, jobs: [] })
    .mockResolvedValueOnce({ kind: "claude", jobId: "bridge-1", revision: 1, state: "downloading", doneBytes: 0 });
  render(<FirstChat ui={ui} />);
  const trigger = await screen.findByRole("button", { name: "Choose one" });
  expect(screen.getByLabelText("Message")).toBeTruthy();
  expect(screen.queryByText(/Getting ready/)).toBeNull();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const claude = await screen.findByRole("menuitem", { name: /Claude Code/ });
  fireEvent.click(claude);
  await screen.findByText("Downloading");
  expect(invoke).toHaveBeenCalledWith("harness_installations", {
    expectedGatewayUrl: "bridge://local",
    expectedSourceGeneration: "bridge-gen",
  });
  expect(invoke).toHaveBeenCalledWith("harness_install_action", {
    expectedGatewayUrl: "bridge://local",
    expectedSourceGeneration: "bridge-gen",
    action: "start",
    kind: "claude",
  });
});

it("names supported programs when no program can be offered on this computer and Try again discovers a manual install", async () => {
  const { ui, snapshot, invoke } = fixture({ harnesses: [] });
  Object.assign(snapshot.status, {
    gatewayUrl: "bridge://local",
    writeAuthenticated: true,
    sourceGeneration: "bridge-gen",
  });
  invoke.mockResolvedValueOnce({ harnesses: [], jobs: [] });
  render(<FirstChat ui={ui} />);
  const msg = await screen.findByText(/Lens works with Antigravity, Claude Code, Codex, and OpenCode/);
  expect(msg).toBeTruthy();
  expect(screen.queryByText(/Getting ready/)).toBeNull();
  invoke
    .mockResolvedValueOnce({ harnesses: [], jobs: [] })
    .mockResolvedValueOnce({ harnesses: [row("claude", "signed_in")] });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
  expect(invoke.mock.calls.map(([verb]) => verb)).toEqual([
    "harness_availability",
    "harness_installations",
    "harness_installations",
    "harness_availability",
  ]);
  await screen.findByLabelText("Harness");
});

it("recovers from a missing sourceGeneration when clicking Try again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { ui, snapshot, invoke } = fixture({ harnesses: [] });
  Object.assign(snapshot.status, {
    gatewayUrl: "bridge://local",
    writeAuthenticated: true,
  });
  Reflect.deleteProperty(snapshot.status, "sourceGeneration");
  const refreshStore = vi.fn(async () => {
    Object.assign(snapshot.status, { sourceGeneration: "bridge-gen-2" });
  });
  Object.assign(ui.store, { refresh: refreshStore });
  const view = render(<FirstChat ui={ui} />);
  await screen.findByText(/What do you like to use/);
  await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
  expect(await screen.findByText("Could not check this computer right now.")).toBeTruthy();
  const harnesses = ["agy", "claude", "codex", "opencode"].map(kind => ({ kind, supported: true }));
  invoke
    .mockResolvedValueOnce({ harnesses: [] })
    .mockResolvedValueOnce({ harnesses, jobs: [] });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(refreshStore).toHaveBeenCalledTimes(1);
  view.rerender(<FirstChat ui={ui} />);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("harness_installations", {
      expectedGatewayUrl: "bridge://local",
      expectedSourceGeneration: "bridge-gen-2",
    }),
  );
  expect(await screen.findByRole("button", { name: "Choose one" })).toBeTruthy();
  expect(screen.queryByText("Could not check this computer right now.")).toBeNull();
  vi.useRealTimers();
});

it("retries a cold-start project list timeout quietly without showing a red error on the first page", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { ui, snapshot, invoke } = fixture({ harnesses: [] });
  Object.assign(snapshot.status, {
    gatewayUrl: "bridge://local",
    writeAuthenticated: true,
    sourceGeneration: "bridge-gen",
  });
  const harnesses = ["agy", "claude", "codex", "opencode"].map(kind => ({ kind, supported: true }));
  invoke.mockResolvedValueOnce({ harnesses, jobs: [] });
  runtime.projects.list
    .mockReset()
    .mockRejectedValueOnce(new Error("projects.list timed out after 10000ms"))
    .mockResolvedValueOnce({ projects: [{ id: "p1", name: "Shop" }] });
  render(<FirstChat ui={ui} landing />);
  expect(await screen.findByRole("button", { name: "Choose one" })).toBeTruthy();
  expect(screen.queryByText(/The request timed out/)).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  expect(runtime.projects.list).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/The request timed out/)).toBeNull();
  vi.useRealTimers();
});

it("starts the requested missing program once even when another is installed", async () => {
  vi.stubGlobal("lensElectron", {firstPrograms: async () => ({claude:true,agy:true,opencode:false,codex:false})});
  const {ui,snapshot,invoke} = fixture();
  Object.assign(snapshot.status, {writeAuthenticated:true});
  let current = {...snapshot,status:{...status,connected:false}};
  Object.assign(ui.store,{getSnapshot:()=>current});
  const view = render(<FirstChat ui={ui} landing />);
  fireEvent.keyDown(screen.getByText("Choose one"),{key:"ArrowDown"});
  fireEvent.click(screen.getByRole("menuitem",{name:/OpenCode/}));
  fireEvent.change(screen.getByLabelText("Message"),{target:{value:"Use OpenCode"}});
  send();
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce({harnesses:[{kind:"opencode",supported:true}],jobs:[]})
    .mockResolvedValueOnce({kind:"opencode",jobId:"new",revision:1,state:"downloading",doneBytes:0});
  current=snapshot;
  view.rerender(<FirstChat ui={ui} landing />);
  await screen.findByText("Downloading");
  expect(invoke.mock.calls.filter(([verb])=>verb==="harness_install_action")).toHaveLength(1);
  expect(invoke.mock.calls.some(([verb])=>verb==="agent_launch")).toBe(false);
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Use OpenCode");
});

async function selectEarlyOpenCode(legacy = false) {
  vi.stubGlobal("lensElectron", {firstPrograms: async () => ({claude:false,agy:false,opencode:true,codex:false})});
  const f = fixture({harnesses:legacy ? [row("opencode")] : [row("claude")]});
  Object.assign(f.snapshot.status,{writeAuthenticated:true});
  if (legacy) Reflect.deleteProperty(f.snapshot.status,"sourceGeneration");
  let current = {...f.snapshot,status:{...f.snapshot.status,connected:false}};
  Object.assign(f.ui.store,{getSnapshot:()=>current});
  const view = render(<FirstChat ui={f.ui} landing />);
  fireEvent.keyDown(screen.getByText("Choose one"),{key:"ArrowDown"});
  await screen.findByText("Installed");
  fireEvent.click(screen.getByRole("menuitem",{name:/OpenCode/}));
  fireEvent.change(screen.getByLabelText("Message"),{target:{value:"Start once"}});
  send();
  current=f.snapshot;
  return {...f, connect:()=>view.rerender(<FirstChat ui={f.ui} landing />)};
}

it("accepts an installed early choice on a local Gateway without sourceGeneration", async () => {
  const {invoke,connect} = await selectEarlyOpenCode(true);
  invoke.mockResolvedValueOnce({name:"Mara",sessionId:"new"});
  connect();
  await waitFor(()=>expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({kind:"opencode"})));
  expect(invoke.mock.calls.map(c=>c[0])).toEqual(["harness_availability","agent_launch"]);
});

it("replaces every early label with Nexus results and launches once on fresh confirmation", async () => {
  const {invoke,connect} = await selectEarlyOpenCode();
  let resolve!: (value:unknown)=>void;
  invoke.mockReturnValueOnce(new Promise(done=>{resolve=done;})).mockResolvedValueOnce({name:"Mara",sessionId:"new"});
  connect();
  const trigger = screen.getByRole("button",{name:/OpenCode/});
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.keyDown(trigger,{key:"ArrowDown"});
  await waitFor(()=>expect(screen.getByRole("menuitem",{name:/OpenCode/}).textContent).toContain("Not installed"));
  expect(screen.getByRole("menuitem",{name:/Claude Code/}).textContent).toContain("Installed");
  await act(async()=>resolve({harnesses:[row("opencode")]}));
  await waitFor(()=>expect(invoke).toHaveBeenCalledWith("agent_launch",expect.objectContaining({kind:"opencode"})));
  expect(invoke.mock.calls.map(c=>c[0])).toEqual(["harness_availability","harness_availability","agent_launch"]);
});

it("starts only one install if a fresh Nexus read still cannot find the early choice", async () => {
  const {invoke,connect} = await selectEarlyOpenCode();
  invoke.mockResolvedValueOnce({harnesses:[]})
    .mockResolvedValueOnce({harnesses:[{kind:"opencode",supported:true}],jobs:[]})
    .mockResolvedValueOnce({kind:"opencode",jobId:"one",revision:1,state:"downloading",doneBytes:0});
  connect();
  await screen.findByText("Downloading");
  expect(invoke.mock.calls.map(c=>c[0])).toEqual(["harness_availability","harness_availability","harness_installations","harness_install_action"]);
});

it.each(["retry","choose"])("keeps a cancelled automatic login signed out and offers %s", async action => {
  const {calls,view,open,invoke} = await freshInstall("claude",{signed:"unknown"});
  try {
    await screen.findByText("Open in browser");
    fireEvent.click(screen.getByRole("button",{name:"Cancel"}));
    await screen.findByText(/not signed in to Claude Code/);
    expect(screen.queryByText(/running on/)).toBeNull();
    expect(screen.queryByRole("group",{name:"Agent role"})).toBeNull();
    expect(screen.queryByText("Create a new project")).toBeNull();
    const actions = screen.getByRole("group",{name:"Sign-in options"});
    const signIn = screen.getByRole("button",{name:"Sign in"});
    const choose = screen.getByRole("button",{name:"Choose another"});
    expect(Array.from(actions.querySelectorAll("button"))).toEqual([signIn, choose]);
    if (action==="retry") {
      fireEvent.click(signIn);
      await screen.findByText("Open in browser");
      expect(open).not.toHaveBeenCalled();
      expect(calls("accounts_login_start")).toHaveLength(2);
    } else {
      invoke.mockResolvedValueOnce({harnesses:[{kind:"opencode",supported:true}],jobs:[]});
      fireEvent.click(choose);
      fireEvent.keyDown(await screen.findByText("Choose one"),{key:"ArrowDown"});
      await screen.findByRole("menuitem",{name:/OpenCode/});
    }
    expect(calls("agent_launch")).toHaveLength(0);
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Hold this");
  } finally {view.unmount();open.mockRestore();}
});

const limitSession = "s_18ddb8c098fc461688c833f1464091b8";
function providerError(kind: string, reason = "RateLimit") {
  const message = `HarnessId("${kind}") provider limit for ${limitSession} (${reason})`;
  return new Error("nexus gateway 502 on /api/v1/agents: " + JSON.stringify({ error: { message } }));
}

it.each(["opencode", "claude", "agy", "codex"])("retries a refused %s draft on its offline reservation only on request", async kind => {
  const f = withChat(await draft({ harnesses: [row(kind, "signed_in")] }));
  edit("Willa");
  send();
  await waitFor(() => expect(chat()).toBeTruthy());
  if (kind === "opencode") expect(chat().querySelector(".lens-composer-chip-model")?.textContent).toBe("Default model");
  Object.assign(f.snapshot, { members: [{ name: "Willa", agent: kind, presence: "offline",
    agentId: "a_" + limitSession, sessionId: limitSession }] });
  f.settle.reject(providerError(kind));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/is busy right now\. Try again in a few minutes, or choose another program\./);
  expect(chat().textContent).toContain("Hello!");
  const retry = await screen.findByRole("button", { name: "Try again" });
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
  expect(chatBox().disabled).toBe(false);
  fireEvent.change(chatBox(), { target: { value: "Edited" } });
  fireEvent.keyDown(chatBox(), {key: "Enter"});
  expect(chatBox().value).toBe("Edited");
  expect(chat().querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(true);
  expect(screen.queryByText("Edited", {selector: "p"})).toBeNull();
  f.invoke.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(retry);
  await waitFor(() => expect(f.invoke).toHaveBeenLastCalledWith("agent_launch",
    expect.objectContaining({ name: "Willa", initialPrompt: "Hello!", kind })));
  expect(chatBox().value).toBe("Edited");
});

it("keeps the draft when changing programs after a quota refusal", async () => {
  const f = await draft({ harnesses: [row("opencode"), row("claude")] });
  f.invoke.mockRejectedValueOnce(providerError("opencode", "QuotaExhausted"));
  send();
  expect((await screen.findByRole("alert")).textContent).toContain("usage limit for OpenCode");
  fireEvent.keyDown(screen.getByRole("button", { name: "Choose another" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: /Claude Code/ }));
  expect((f.box as HTMLTextAreaElement).value).toBe("Hello!");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
});

it.each(["different", "live", "remote", "runtime", "session"])("blocks provider retry after reservation change (%s)", async change => {
  const f = await draft({ harnesses: [row("opencode")] });
  edit("Willa");
  f.invoke.mockRejectedValueOnce(providerError("opencode"));
  send();
  const retry = await screen.findByRole("button", { name: "Try again" });
  Object.assign(f.snapshot, { members: [{ name: "Willa", agent: "opencode", remote: change === "remote",
    agentId: change === "different" ? "a_other" : "a_" + limitSession,
    sessionId: change === "session" ? "s_other" : limitSession,
    presence: change === "live" ? "online" : "offline" }],
    runtimes: change === "runtime" ? [{ runtimeId: limitSession }] : [] });
  fireEvent.click(retry);
  await screen.findByText(/could not verify this agent/);
  expect(f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch")).toHaveLength(1);
  expect((f.box as HTMLTextAreaElement).value).toBe("Hello!");
});

const pickle = { id: "opencode/big-pickle", name: "Big Pickle", provider: "opencode", free: true, requiresSignIn: false, efforts: [] };
const paid = { id: "zen/opus", name: "Opus", provider: "zen", free: false, requiresSignIn: true, efforts: [] };
async function withModels(launch: () => Promise<unknown>, models = [pickle, paid]) {
  localStorage.removeItem("lens.first-chat.models.v1");
  const f = fixture({ harnesses: [row("opencode")] });
  Object.assign(f.snapshot.status, { launchModelAvailable: true });
  f.invoke.mockImplementation(async (verb: string) => {
    if (verb === "harness_models") return { kind: "opencode", status: "ok", refreshing: false, suggestedModel: pickle.id, models };
    if (verb === "agent_launch") return launch();
    throw Error("unexpected command " + verb);
  });
  render(<FirstChat ui={f.ui} />);
  await screen.findByRole("button", { name: "Model: Big Pickle" });
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hello!" } });
  return { ...f, launches: () => f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch").map(([, args]) => args) };
}

it("starts the chat on the model shown under the box", async () => {
  const { launches } = await withModels(async () => ({ name: "Mara", sessionId: "s_new" }));
  send();
  await waitFor(() => expect(launches()).toHaveLength(1));
  expect(launches()[0]).toMatchObject({ kind: "opencode", model: pickle.id });
  expect(launches()[0]).not.toHaveProperty("effort");
});

describe("a first message while Nexus is still starting", () => {
  const landed = { name: "Willa", sessionId: "s_1" };
  /** A Nexus that can renew itself, or be another one, at any time. */
  async function cold({ known = true, launch }: { known?: boolean; launch?: () => Promise<unknown> } = {}) {
    const f = fixture();
    let land!: (value: unknown) => void, fail!: (reason: unknown) => void;
    const answer = new Promise((resolve, reject) => { land = resolve; fail = reject; });
    let now: Record<string, unknown> = { ...f.snapshot, sourceEpoch: 1, rosterEpoch: 1, status: { ...status, connected: known } };
    const listeners = new Set<() => void>();
    const become = async (change: object, more: object = {}) => {
      await act(async () => {
        const epoch = (now.sourceEpoch as number) + 1;
        now = { ...now, sourceEpoch: epoch, rosterEpoch: epoch, status: { ...now.status as object, ...change }, ...more };
        for (const listener of [...listeners]) listener();
      });
    };
    Object.assign(f.ui.store, { getSnapshot: () => now, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } });
    const deliver = vi.fn(async () => {});
    Object.assign(f.ui.ctx, { chatPlane: createChatPlaneContract() });
    Object.assign(f.ui, {
      identityName: () => "operator", rememberFirstMessage: vi.fn(), send: deliver, sessionLaneKey: () => "lane",
      createSessionMessageId: () => "m", sessionOutgoing: { hasProjected: () => true },
    });
    f.invoke.mockReset();
    f.invoke.mockImplementation(async (verb: string) =>
      verb === "harness_availability" ? defaults : verb === "agent_launch" ? launch ? launch() : answer : null);
    if (!known) vi.stubGlobal("lensElectron", { firstPrograms: async () => null });
    const page = render(<FirstChat ui={f.ui} landing />);
    const field = await screen.findByLabelText("Message");
    const launches = () => f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch");
    return { ...f, page, field, become, land, fail, deliver, launches,
      write: async () => {
        if (known) await screen.findByLabelText("Harness");
        edit("Willa");
        fireEvent.change(field, { target: { value: "Hello!" } });
        fireEvent.keyDown(field, { key: "Enter" });
      } };
  }
  const agent = { members: [{ ...listed.members[0], agent: "agy", presence: "online" }], runtimes: [] };

  it("opens the chat of a start that Nexus renewed itself during", async () => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await f.become({ sourceGeneration: "second" });
    expect(chat().textContent).toContain("Hello!");
    expect(chatBox().value).toBe("");
    await sendMeanwhile("And this");
    await f.become({ sourceGeneration: "third" }, agent);
    await act(async () => f.land(landed));
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa));
    await waitFor(() => expect(f.deliver).toHaveBeenCalledExactlyOnceWith("session", "Willa", "And this", expect.objectContaining({ sessionAuthority: willa })));
    expect(f.launches()).toHaveLength(1);
  });

  it("waits for the list of a Nexus that is still renewing itself when the answer comes", async () => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await f.become({ sourceGeneration: "second" });
    await act(async () => f.land(landed));
    expect(screen.queryByRole("alert")).toBeNull();
    await f.become({}, agent);
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa), { timeout: 3000 });
  });

  it.each([false, true])("goes on in the page that takes the place of the first one (renewed: %s)", async renewed => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    f.page.unmount();
    if (renewed) await f.become({ sourceGeneration: "second" });
    render(<FirstChat ui={f.ui} landing />);
    expect(chat().textContent).toContain("Hello!");
    await sendMeanwhile("And this");
    await f.become({}, agent);
    await act(async () => f.land(landed));
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa), { timeout: 3000 });
    await waitFor(() => expect(f.deliver).toHaveBeenCalledTimes(1));
    expect(f.launches()).toHaveLength(1);
  });

  it("says why in the page that took over when the start is refused", async () => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    f.page.unmount();
    render(<FirstChat ui={f.ui} landing />);
    await act(async () => f.fail(new Error("Launch refused")));
    expect((await screen.findByRole("alert")).textContent).toBe("Lens could not start Willa. Launch refused.");
    expect(chat().textContent).toContain("Hello!");
  });

  it.each([false, true])("shows a message sent before the programs are known as sent, and starts it once (renewed: %s)", async renewed => {
    const f = await cold({ known: false });
    await f.write();
    expect(chat().textContent).toContain("Hello!");
    expect(within(chat()).getByRole("status").textContent).toBe("Working");
    fireEvent.keyDown(chatBox(), { key: "Enter" });
    fireEvent.keyDown(chatBox(), { key: "Enter" });
    expect(f.launches()).toHaveLength(0);
    await f.become({ connected: true });
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    expect(f.launches()[0]![1]).toMatchObject({ kind: "agy", name: "Willa", initialPrompt: "Hello!" });
    if (renewed) await f.become({ sourceGeneration: "second" });
    expect(chat().textContent).toContain("Hello!");
    await f.become({}, agent);
    await act(async () => f.land(landed));
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa), { timeout: 3000 });
    expect(f.launches()).toHaveLength(1);
  });

  it("gives an early message back with a reason when Nexus is replaced before it left", async () => {
    const f = await cold({ known: false });
    await f.write();
    await f.become({ connected: true, sourceGeneration: "another" });
    await waitFor(() => expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Hello!"));
    expect(screen.getByRole("alert").textContent).toBe("Nexus changed before your message was sent. Send it again.");
    expect(f.launches()).toHaveLength(0);
  });

  it.each([
    ["marked offline", { gatewayOffline: true }, {}],
    ["only not connected", {}, { connected: false, gatewayUrl: undefined }],
  ])("says at once that Nexus is offline, and goes on when it is back (%s)", async (_, more, gone) => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await f.become(gone, more);
    const offline = "Nexus is offline. When it is back, Lens checks whether Willa got your message.";
    expect(within(chat()).getByRole("status").textContent).toBe(offline);
    await act(async () => f.fail(new Error("nexus gateway unreachable at http://localhost:19999: Server disconnected")));
    expect(within(chat()).getByRole("status").textContent).toBe(offline);
    f.invoke.mockImplementation(async (verb: string) => verb === "observe_tail" ? { live: true, events: [{ role: "operator", text: "Hello!" }] } : null);
    await f.become({ connected: true, gatewayUrl: status.gatewayUrl }, { ...agent, gatewayOffline: false, runtimes: [{ agentId: "a_1", runtimeId: "s_1", active: true, harness: "agy" }] });
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa), { timeout: 4000 });
    expect(f.launches()).toHaveLength(1);
  }, 8000);

  it("says that the message was sent only once Nexus has confirmed it", async () => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await f.become({ sourceGeneration: "second" }, { gatewayOffline: true });
    await act(async () => f.land(landed));
    expect(within(chat()).getByRole("status").textContent).toBe("Nexus is offline. Your message was sent, and Lens opens Willa when Nexus is back.");
  });

  it("does not open it on another Nexus, and says where it runs", async () => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await sendMeanwhile("And this");
    await f.become({ gatewayUrl: "http://studio:4000" });
    await act(async () => f.land(landed));
    expect((await screen.findByRole("alert")).textContent).toBe("Willa was started on localhost:19999 and answers there.");
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("And this");
    expect(f.openAgentSession).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it.each([
    ["took too long", 'nexus gateway 503 on /api/v1/agents: {"error":{"message":"daemon IPC request timed out after 90000ms: r"}}'],
    ["was lost", "nexus gateway unreachable at http://localhost:19999: Server disconnected without sending a response."],
  ])("finds the chat of a start whose answer %s, also after a renewal, and starts no second one", async (_, reason) => {
    const f = await cold();
    await f.write();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    await f.become({ sourceGeneration: "second" });
    f.invoke.mockImplementation(async (verb: string) => verb === "observe_tail"
      ? { live: true, events: [{ role: "operator", text: "Hello!" }] } : verb === "harness_availability" ? defaults : null);
    await act(async () => f.fail(new Error(reason)));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(chat().textContent).toContain("Hello!");
    await f.become({ sourceGeneration: "third" }, { ...agent, runtimes: [{ agentId: "a_1", runtimeId: "s_1", active: true, harness: "agy" }] });
    await waitFor(() => expect(f.openAgentSession).toHaveBeenCalledExactlyOnceWith("Willa", willa), { timeout: 4000 });
    expect(f.launches()).toHaveLength(1);
  }, 8000);
});

describe("the model while the first answer runs", () => {
  const heron = { ...pickle, id: "opencode/quick-heron", name: "Quick Heron" };
  const chip = () => chat().querySelector<HTMLElement>("button.lens-composer-model-chip")!;
  async function running(offered: unknown) {
    let land!: () => void;
    const f = await withModels(() => new Promise(done => { land = () => done({ name: "Willa", sessionId: "s_1" }); }), [pickle, heron, paid]);
    const calls: string[] = [];
    Object.assign(f.ui.ctx, { chatPlane: createChatPlaneContract() });
    Object.assign(f.ui, {
      identityName: () => "operator", rememberFirstMessage() {}, sessionLaneKey: () => "lane", createSessionMessageId: () => "m",
      sessionOutgoing: { hasProjected: () => true },
      send: vi.fn(async (_mode: string, _name: string, text: string) => { calls.push("send " + text); }),
      refreshSessionModelCatalog: vi.fn(async () => offered),
      configureSessionModel: vi.fn(async (_name: string, choice: { id: string }) => { calls.push("model " + choice.id); }),
    });
    f.openAgentSession.mockImplementation(() => { calls.push("open"); });
    edit("Willa");
    send();
    await waitFor(() => expect(f.launches()).toHaveLength(1));
    const choose = async (name: string) => {
      fireEvent.keyDown(chip(), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: new RegExp(name) }));
    };
    return { ...f, calls, choose, land: async () => { Object.assign(f.snapshot, listed); await act(async () => land()); } };
  }

  it("shows the one it was started on, and uses another for the next message", async () => {
    const f = await running({ acpCatalog: { choices: [{ id: pickle.id }, { id: heron.id }] } });
    expect(chip().textContent).toContain("Big Pickle");
    fireEvent.keyDown(chip(), { key: "ArrowDown" });
    expect(screen.queryByRole("menuitemcheckbox", { name: /Opus/ })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await f.choose("Quick Heron");
    await waitFor(() => expect(chip().textContent).toContain("Quick Heron"));
    expect(f.launches()[0]).toMatchObject({ model: pickle.id });
    await sendMeanwhile("And this");
    await f.land();
    await waitFor(() => expect(f.calls).toEqual(["model " + heron.id, "open", "send And this"]));
  });

  it("says so when the program does not offer it, and still opens the chat", async () => {
    const f = await running({ acpCatalog: { choices: [{ id: pickle.id }] } });
    await f.choose("Quick Heron");
    await f.land();
    await waitFor(() => expect(f.calls).toEqual(["open"]));
    expect(f.ui.ctx.fail).toHaveBeenCalledWith("nexus.session_model",
      expect.objectContaining({ message: "Willa does not offer Quick Heron. It stays on the model it has." }));
  });

  it("asks for nothing when the model stays", async () => {
    const f = await running(null);
    await f.land();
    await waitFor(() => expect(f.calls).toEqual(["open"]));
    expect(f.ui.refreshSessionModelCatalog).not.toHaveBeenCalled();
  });
});

it("gives the message back and says so when the model is refused", async () => {
  const { launches } = await withModels(async () => {
    throw new Error('nexus gateway 400 on /api/v1/agents: {"error":{"code":"model_refused","message":"not offered"}}');
  });
  send();
  expect((await screen.findByRole("alert")).textContent).toBe("OpenCode does not take Big Pickle right now. Choose another model.");
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Hello!");
  expect(launches()).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Model: Big Pickle" })).toBeTruthy();
});

it("never asks an older Nexus for models", async () => {
  const { invoke } = await draft({ harnesses: [row("opencode")] });
  expect(invoke.mock.calls.map(([verb]) => verb)).toEqual(["harness_availability"]);
  expect(await noList()).toBe("OpenCode uses its own model. There is no list to choose from yet.");
});

/** Opens the picker of the page, which claims no model, and reads its one line. */
async function noList() {
  fireEvent.keyDown(screen.getByRole("button", { name: "Model: Default model" }), { key: "ArrowDown" });
  return within(await screen.findByRole("menu")).getByRole("status").textContent;
}

describe("the model picker is always there", () => {
  function page(models: () => Promise<unknown>, { signedIn = "signed_in", kind = "opencode" } = {}) {
    localStorage.removeItem("lens.first-chat.models.v1");
    const f = fixture({ harnesses: [row(kind, signedIn)] });
    Object.assign(f.snapshot.status, { launchModelAvailable: true });
    f.invoke.mockReset();
    f.invoke.mockImplementation(async (verb: string) => verb === "harness_availability" ? { harnesses: [row(kind, signedIn)] }
      : verb === "harness_models" ? models() : null);
    return { ...f, view: render(<FirstChat ui={f.ui} landing />) };
  }

  it("while the models load, and takes the name on in place", async () => {
    let answer!: (list: unknown) => void;
    page(() => new Promise(done => { answer = done; }));
    await screen.findByLabelText("Harness");
    const button = await screen.findByRole("button", { name: "Model: Default model" });
    await waitFor(() => expect(answer).toBeTruthy());
    expect(await noList()).toBe("Lens is still asking OpenCode for its models.");
    await act(async () => answer({ kind: "opencode", status: "ok", refreshing: false, suggestedModel: pickle.id, models: [pickle, paid] }));
    expect(screen.getByRole("button", { hidden: true, name: "Model: Big Pickle" })).toBe(button);
  });

  it("when Nexus had no list to give", async () => {
    page(async () => null);
    await screen.findByLabelText("Harness");
    await waitFor(async () => expect(await noList()).toBe("Lens could not read the models. OpenCode uses its own default."));
  });

  it("before a program is settled", async () => {
    const f = fixture();
    let current = { ...f.snapshot, status: { ...status, connected: false } };
    Object.assign(f.ui.store, { getSnapshot: () => current });
    render(<FirstChat ui={f.ui} landing />);
    expect(await noList()).toBe("Lens is still finding out what is on this computer.");
    expect(current).toBeTruthy();
  });

  it("while a sign-in is needed", async () => {
    page(async () => null, { kind: "codex", signedIn: "signed_out" });
    await screen.findByText(/Sign in to this harness/);
    expect(screen.getByRole("button", { name: "Model: Default model" })).toBeTruthy();
  });

  it("on the phone", async () => {
    document.documentElement.setAttribute("data-lens-phone", "");
    try {
      page(async () => null);
      expect(await screen.findByRole("button", { name: "Model: Default model" })).toBeTruthy();
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
    }
  });

  it("with a limit", async () => {
    const f = page(async () => ({ kind: "opencode", status: "ok", refreshing: false, suggestedModel: pickle.id, models: [pickle] }));
    await screen.findByRole("button", { name: "Model: Big Pickle" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hello!" } });
    f.invoke.mockRejectedValueOnce(providerError("opencode"));
    send();
    await screen.findByRole("alert");
    expect(screen.getByRole("button", { name: "Model: Big Pickle" })).toBeTruthy();
  });

  it("in the opened chat, where it says the same", async () => {
    const f = withChat(await draft({ harnesses: [row("opencode")] }));
    send();
    await waitFor(() => expect(chat()).toBeTruthy());
    const chip = chat().querySelector<HTMLElement>("button.lens-composer-model-chip")!;
    expect(chip.textContent).toContain("Default model");
    fireEvent.keyDown(chip, { key: "ArrowDown" });
    expect((await screen.findByTestId("composer-model-readonly")).textContent).toBe("OpenCode uses its own model. There is no list to choose from yet.");
    expect(f.invoke.mock.calls.filter(([verb]) => verb === "harness_models")).toHaveLength(0);
  });
});

it("offers the sign-in a model list asks for, even when the program's own state is unknown", async () => {
  const f = fixture({ harnesses: [row("codex")] });
  Object.assign(f.snapshot.status, { launchModelAvailable: true, writeAuthenticated: true });
  f.invoke.mockImplementation(async (verb: string) => {
    if (verb === "harness_models") return { kind: "codex", status: "sign_in_required", refreshing: false, models: [] };
    throw Error("unexpected command " + verb);
  });
  render(<FirstChat ui={f.ui} />);
  fireEvent.keyDown(await screen.findByRole("button", { name: "Model: Default model" }), { key: "ArrowDown" });
  await screen.findByText("Sign in to Codex to see its models.");
  expect(screen.getAllByRole("button", { name: "Sign in" }).length).toBeGreaterThan(0);
});

describe("after Lens installed OpenCode", () => {
  const fable = { id: "anthropic/fable", name: "Fable", provider: "anthropic", free: false, requiresSignIn: false, efforts: [] };
  const KEY = "sk-ant-not-a-real-key";
  beforeEach(() => localStorage.clear());
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

  /** Installs OpenCode from the page, with a message already waiting when `queued`. */
  async function installed({ queued, keys, modes = ["terminal"], here = false }: {
    queued?: string; keys?: () => unknown; modes?: string[]; here?: boolean;
  } = {}) {
    const f = fixture({ harnesses: [] });
    Object.assign(f.snapshot.status, { launchModelAvailable: true, writeAuthenticated: true });
    let saved = false;
    let program = here;
    let job: Record<string, unknown> | undefined;
    const listing = keys ?? (() => ({ sourceGeneration: "one", installed: true, providers: [
      { providerId: "anthropic", credentials: saved ? [{ id: "c", kind: "api_key" }] : [] }] }));
    f.invoke.mockReset();
    f.invoke.mockImplementation(async (verb: string, args: Record<string, unknown>) => {
      if (verb === "harness_availability") return { harnesses: program ? [row("opencode")] : [] };
      if (verb === "harness_installations") return { harnesses: [{ kind: "opencode", supported: true }], jobs: job ? [job] : [] };
      if (verb === "harness_install_action") return job = { kind: "opencode", jobId: "one", revision: 1, state: "downloading", doneBytes: 0, totalBytes: null };
      if (verb === "harness_models") return { kind: "opencode", status: "ok", refreshing: false, suggestedModel: pickle.id,
        ...(saved ? { models: [pickle, fable], suggestedByProvider: { anthropic: fable.id } } : { models: [pickle, paid] }) };
      if (verb === "opencode_keys") return listing();
      if (verb === "opencode_key_save") { saved = args.apiKey === KEY; return { saved, verdict: saved ? "works" : "refused" }; }
      if (verb === "accounts_login_harnesses") return { harnesses: [{ harness: "opencode", label: "OpenCode", modes, defaultMode: modes[0] }] };
      if (verb === "accounts_list") return { providerAvailable: true, accounts: [] };
      if (verb === "agent_launch") return { name: "Mara", sessionId: "s_new" };
      throw Error("unexpected command " + verb);
    });
    const view = render(<FirstChat ui={f.ui} />);
    const launches = () => f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch").map(([, args]) => args);
    if (!here) {
      fireEvent.keyDown(await screen.findByText("Choose one"), { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitem"));
      const box = await screen.findByLabelText("Message");
      if (queued) { fireEvent.change(box, { target: { value: queued } }); send(); }
      program = true;
      job = { ...job, state: "ready", revision: 2 };
      installEvent(f.ui, { gatewayUrl: status.gatewayUrl, job: job as never });
    }
    return { ...f, view, launches };
  }
  /** Second by second, so that each answer is on the page before the next one. */
  async function pass(seconds: number) {
    for (; seconds > 0; seconds--) await act(() => vi.advanceTimersByTimeAsync(1000));
  }
  const goOn = () => fireEvent.click(screen.getByRole("button", { name: "Continue with the free models" }));

  it("waits for a choice, and goes on for free with the message that was waiting", async () => {
    const { launches } = await installed({ queued: "Hello!" });
    await screen.findByRole("heading", { name: "OpenCode is ready." });
    await screen.findByRole("button", { name: "OpenRouter" });
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Model:/ })).toBeNull();
    // Nexus can only sign in to OpenCode in a terminal here, so the account takes a key.
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(screen.getByRole("button", { name: "Paste a key" })).toBeTruthy();
    expect(launches()).toEqual([]);
    goOn();
    await waitFor(() => expect(launches()).toHaveLength(1));
    expect(launches()[0]).toMatchObject({ kind: "opencode", initialPrompt: "Hello!", model: pickle.id });
  });

  it("connects a key and starts the waiting message on the model it brought", async () => {
    const { launches } = await installed({ queued: "Hello!" });
    fireEvent.click(await screen.findByRole("button", { name: "Anthropic" }));
    const field = screen.getByLabelText<HTMLInputElement>("Paste your Anthropic key");
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "sk-ant-other" } });
    fireEvent.submit(field.form!);
    await screen.findByText("Anthropic does not accept this key. Copy it again, whole.");
    expect(launches()).toEqual([]);
    fireEvent.change(field, { target: { value: KEY } });
    fireEvent.submit(field.form!);
    await waitFor(() => expect(launches()).toHaveLength(1));
    expect(launches()[0]).toMatchObject({ initialPrompt: "Hello!", model: fable.id });
    expect(JSON.stringify({ ...localStorage })).not.toContain(KEY);
  });

  it("goes back without keeping what was typed, and then to the message box", async () => {
    await installed();
    fireEvent.click(await screen.findByRole("button", { name: "Google" }));
    fireEvent.change(screen.getByLabelText("Paste your Google key"), { target: { value: "half" } });
    fireEvent.keyDown(screen.getByLabelText("Paste your Google key"), { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Google" }));
    fireEvent.click(screen.getByRole("button", { name: "Google" }));
    expect(screen.getByLabelText<HTMLInputElement>("Paste your Google key").value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    goOn();
    expect(document.activeElement).toBe(await screen.findByLabelText("Message"));
  });

  it("comes back when the page was left without an answer, and never after one", async () => {
    const { ui, view } = await installed();
    await screen.findByRole("button", { name: "Paste a key" });
    view.unmount();
    const again = render(<FirstChat ui={ui} />);
    await screen.findByRole("button", { name: "Paste a key" });
    goOn();
    await screen.findByLabelText("Message");
    again.unmount();
    render(<FirstChat ui={ui} />);
    await screen.findByRole("button", { name: "Model: Big Pickle" });
    expect(screen.queryByText("Continue with the free models")).toBeNull();
  });

  it("does not ask somebody who had OpenCode", async () => {
    await installed({ here: true });
    await screen.findByRole("button", { name: "Model: Big Pickle" });
    expect(screen.queryByText("Continue with the free models")).toBeNull();
  });

  it.each([
    ["OpenCode has a sign-in already", () => ({ sourceGeneration: "one", installed: true,
      providers: [{ providerId: "openai", credentials: [{ id: "x", kind: "oauth" }] }] })],
    ["the keys may not be read", () => { throw new Error("no"); }],
  ])("asks nothing when %s", async (_why, keys) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await installed({ keys });
    await pass(9);
    expect(screen.queryByText("Continue with the free models")).toBeNull();
    expect(screen.getByLabelText("Message")).toBeTruthy();
  });

  it.each([
    ["an older Nexus", null], ["an OpenCode Nexus has not found yet", { sourceGeneration: "one", installed: false, providers: [] }],
  ])("asks %s again a few times, with a way on all the while", async (_what, early) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    const { launches } = await installed({ queued: "Hello!", keys: () => { reads++; return early; } });
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByRole("button", { name: "Continue with the free models" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Paste a key" })).toBeNull();
    await pass(8);
    expect(reads).toBeGreaterThan(2);
    expect(reads).toBeLessThan(9);
    expect(screen.queryByText("Continue with the free models")).toBeNull();
    // The waiting message goes out by itself then.
    expect(launches()).toHaveLength(1);
  });

  it("finds the keys when Nexus notices the program a moment later", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    await installed({ keys: () => ++reads < 3 ? { sourceGeneration: "one", installed: false, providers: [] }
      : { sourceGeneration: "one", installed: true, providers: [] } });
    await pass(5);
    expect(screen.getByRole("button", { name: "Paste a key" })).toBeTruthy();
  });

  it("offers the sign-in as soon as Nexus has one that needs no terminal", async () => {
    await installed({ modes: ["device_code"] });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.getByRole("button", { name: "I have an OpenCode key" })).toBeTruthy();
  });
});

it("gets the program somebody asked for elsewhere, once, and only when it is missing", async () => {
  const f = fixture();
  Object.assign(f.snapshot.status, { writeAuthenticated: true });
  const job = { kind: "opencode", jobId: "one", revision: 1, state: "downloading", doneBytes: 0, totalBytes: null };
  f.invoke.mockImplementation(async (verb: string) => {
    if (verb === "harness_installations") return { harnesses: [{ kind: "opencode", supported: true }], jobs: [] };
    if (verb === "harness_install_action") return job;
    throw Error("unexpected command " + verb);
  });
  const taken = vi.fn();
  render(<FirstChat ui={f.ui} install="opencode" onInstall={taken} />);
  await waitFor(() => expect(f.invoke).toHaveBeenCalledWith("harness_install_action",
    expect.objectContaining({ kind: "opencode", action: "start" })));
  expect(taken).toHaveBeenCalledTimes(1);
  cleanup();
  const here = fixture({ harnesses: [row("claude", "signed_in"), row("opencode")] });
  Object.assign(here.snapshot.status, { writeAuthenticated: true });
  render(<FirstChat ui={here.ui} install="opencode" />);
  await waitFor(() => expect((screen.getByLabelText("Harness") as HTMLSelectElement).value).toBe("opencode"));
  expect(here.invoke.mock.calls.map(([verb]) => verb)).toEqual(["harness_availability"]);
});

describe("when the opened chat was refused", () => {
  const session = "s_18ddb8c098fc461688c833f1464091b8";
  const refusal = (kind: string, reason: string, code = "internal_error") => new Error("nexus gateway 500 on /api/v1/agents: " +
    JSON.stringify({ error: { code, message: `HarnessId("${kind}") operator action required for ${session} (${reason})` } }).slice(0, 200));
  const generic = "acp error code -32000 requires operator action";
  const ready = (kind: string) => ({ ...row(kind), launchable: { headed: true, headless: true } });
  const notice = () => chat().querySelector<HTMLElement>(".nx-first-signin-actions")!;
  const actions = () => [...notice().querySelectorAll("button")].map(button => button.textContent);
  const box = () => screen.getByLabelText<HTMLTextAreaElement>("Message");
  beforeEach(() => localStorage.clear());

  /** Sends "Hello!" with the chat already on screen, and has the first start refused. */
  async function refused(kind: string, error: Error, { keys, listed = {} as object, login = "device_code", times = 1, models = [pickle] }: {
    keys?: unknown; listed?: object; login?: string; times?: number; models?: unknown[];
  } = {}) {
    const f = withChat(await draftWith(kind, keys, models));
    let refuse = times;
    f.invoke.mockReset();
    f.invoke.mockImplementation(async (verb: string, args: Record<string, unknown>) => {
      if (verb === "harness_availability") return { harnesses: [ready(kind)] };
      if (verb === "agent_launch") { if (refuse-- > 0) throw error; return { name: args.name, sessionId: "s_1" }; }
      if (verb === "harness_models") return { kind, status: "ok", refreshing: false, suggestedModel: pickle.id, models };
      if (verb === "opencode_keys") return keys;
      if (verb === "opencode_key_save") return { saved: true, verdict: "works" };
      if (verb === "accounts_login_harnesses") return { harnesses: [{ harness: kind, label: kind, modes: [login] }] };
      if (verb === "accounts_list") return { providerAvailable: true, accounts: [] };
      if (verb === "accounts_login_start") return { ok: true, loginId: "login", accountId: "a", harness: kind, mode: login, url: "https://auth.openai.com/device", userCode: "sample" };
      if (verb === "accounts_login_status") return { loginId: "login", accountId: "a", mode: login, harness: kind, state: "succeeded" };
      throw Error("unexpected command " + verb);
    });
    send();
    await waitFor(() => expect(chat()).toBeTruthy());
    Object.assign(f.snapshot, listed);
    await waitFor(() => expect(notice()).toBeTruthy());
    const launches = () => f.invoke.mock.calls.filter(([verb]) => verb === "agent_launch").map(([, args]) => args);
    return { ...f, launches };
  }
  async function draftWith(kind: string, keys: unknown, models: unknown[]) {
    const f = fixture({ harnesses: [ready(kind)] });
    if (keys) Object.assign(f.snapshot.status, { launchModelAvailable: true, writeAuthenticated: true });
    f.invoke.mockReset();
    f.invoke.mockImplementation(async (verb: string) => verb === "harness_availability" ? { harnesses: [ready(kind)] }
      : verb === "harness_models" ? { kind, status: "ok", refreshing: false, suggestedModel: pickle.id, models }
        : verb === "opencode_keys" ? keys : null);
    render(<FirstChat ui={f.ui} />);
    const field = await screen.findByLabelText("Message");
    // Without keys to read, a phone has one model and so nothing to open.
    if (keys && document.documentElement.hasAttribute("data-lens-phone")) await screen.findByText("Big Pickle");
    else if (keys) await screen.findByRole("button", { name: "Model: Big Pickle" });
    fireEvent.change(field, { target: { value: "Hello!" } });
    return { ...f, box: field };
  }
  const old = { sourceGeneration: "one", installed: true, providers: [{ providerId: "opencode", credentials: [{ id: "c", kind: "api_key" }] }] };

  it("offers a key for OpenCode first, also when the one it has is old, and keeps nothing for later", async () => {
    const f = await refused("opencode", refusal("opencode", "Your OpenCode key has expired; auth_reason=expired", "provider_key_expired"), { keys: old, login: "terminal" });
    expect(screen.getByRole("alert").textContent).toBe("Your OpenCode key or sign-in has expired.");
    expect(actions()).toEqual(["Add a key", "Try again", "Edit message"]);
    fireEvent.click(screen.getByRole("button", { name: "Add a key" }));
    await screen.findByRole("heading", { name: "Your OpenCode key or sign-in has expired." });
    expect(JSON.stringify({ ...localStorage })).not.toContain("opencode-connect");
    fireEvent.click(await screen.findByRole("button", { name: "Anthropic" }));
    const field = screen.getByLabelText<HTMLInputElement>("Paste your Anthropic key");
    fireEvent.change(field, { target: { value: "sk-ant-not-a-real-key" } });
    fireEvent.submit(field.form!);
    // Back with the message, which waits for its sender.
    await waitFor(() => expect(box().value).toBe("Hello!"));
    expect(document.activeElement).toBe(box());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(f.launches()).toHaveLength(1);
    send();
    await waitFor(() => expect(f.launches()).toHaveLength(2));
    expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello!" });
  });

  it("has the sign-in beside the key where it needs no terminal", async () => {
    const f = await refused("opencode", refusal("opencode", generic), { keys: old });
    await waitFor(() => expect(actions()).toEqual(["Add a key", "Sign in", "Try again", "Edit message"]));
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(f.launches()).toHaveLength(1);
  });

  it("goes on with the free models from there", async () => {
    await refused("opencode", refusal("opencode", generic), { keys: old });
    expect(screen.getByRole("alert").textContent).toBe("OpenCode needs a key or an account to start this chat.");
    fireEvent.click(screen.getByRole("button", { name: "Add a key" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue with the free models" }));
    expect(box().value).toBe("Hello!");
  });

  const heron = { ...pickle, id: "opencode/quick-heron", name: "Quick Heron" };
  const said = "Free usage limit reached. Connect a provider or subscribe, or switch models";
  it.each([
    ["Nexus names the limit", () => providerError("opencode")],
    ["it is something for the operator to do", () => refusal("opencode", said)],
    ["only the program's own text comes through", () => new Error("nexus gateway 502 on /api/v1/agents: " + JSON.stringify({ error: { message: said } }))],
  ])("says that the free models are used up, with every way on, when %s", async (_, error) => {
    const f = await refused("opencode", error(), { keys: old, models: [pickle, heron] });
    expect(screen.getByRole("alert").textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
    expect(chat().textContent).toContain("Hello!");
    expect(actions()).toEqual(["Add a key", "Switch model", "Try again", "Edit message"]);
    fireEvent.click(screen.getByRole("button", { name: "Switch model" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Quick Heron/ }));
    await waitFor(() => expect(chat().querySelector("button.lens-composer-model-chip")!.textContent).toContain("Quick Heron"));
    expect(f.launches()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.launches()).toHaveLength(2));
    expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello!", model: heron.id });
  });

  it("reads the free limit out of what Nexus 0.3.1 really answers, and asks the same agent again", async () => {
    const real = new Error("nexus gateway 500 on /api/v1/agents: " + JSON.stringify({ error: { code: -32603, message: FREE_LIMIT_START } }).slice(0, 200));
    const f = await refused("opencode", real, { keys: old, models: [pickle, heron], listed: {} });
    expect(screen.getByRole("alert").textContent).toBe("You’ve used up the free models for now. We recommend a subscription for OpenCode.");
    expect(actions()).toEqual(["Add a key", "Switch model", "Try again", "Edit message"]);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.launches()).toHaveLength(2));
    expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello!" });
  });

  it("asks the same agent name again on an older Nexus that keeps it, and piles up no others", async () => {
    const f = await refused("opencode", providerError("opencode"), { keys: old, models: [pickle, heron], times: 2 });
    const name = f.launches()[0]!.name;
    for (const count of [2, 3]) {
      Object.assign(f.snapshot, { members: [{ name, agent: "opencode", agentId: "a_" + limitSession, sessionId: limitSession, presence: "offline" }] });
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(f.launches()).toHaveLength(count));
    }
    expect(new Set(f.launches().map(args => args.name))).toEqual(new Set([name]));
  });

  it("offers a key for used-up free models", async () => {
    await refused("opencode", providerError("opencode"), { keys: old });
    expect(actions()).toEqual(["Add a key", "Try again", "Edit message"]);
    fireEvent.click(screen.getByRole("button", { name: "Add a key" }));
    await screen.findByRole("heading", { name: "The free models are used up for now." });
  });

  it("never shows a key that a refusal repeats, nor passes it on", async () => {
    const f = await refused("codex", refusal("codex", "Incorrect API key provided: sk-made…1234"));
    expect(screen.getByRole("alert").textContent).toBe("Codex does not accept your sign-in any more.");
    expect(document.body.textContent).not.toMatch(/sk-|1234/);
    const [, passedOn] = vi.mocked(f.ui.ctx.fail).mock.calls.at(-1)!;
    expect(String(passedOn)).not.toMatch(/sk-|1234/);
  });

  it("sends nothing by itself when the message was edited after its model was switched", async () => {
    const f = await refused("codex", refusal("codex", generic), { models: [pickle, heron], keys: old });
    fireEvent.keyDown(chat().querySelector("button.lens-composer-model-chip")!, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Quick Heron/ }));
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(box(), { target: { value: "Something else" } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Sign in/ })[0]!);
    await finishLogin();
    await act(async () => { await new Promise(done => setTimeout(done, 50)); });
    expect(f.launches()).toHaveLength(1);
    expect(box().value).toBe("Something else");
  });

  it("shows the reason of a refusal it does not know", async () => {
    await refused("codex", refusal("codex", "Your account needs a phone number"));
    expect(screen.getByRole("alert").textContent).toMatch(/^Lens could not start \w+\. Your account needs a phone number\.$/);
    expect(chat().textContent).toContain("Hello!");
  });

  it("signs in where there are no keys, and then sends the refused message by itself", async () => {
    const f = await refused("codex", refusal("codex", generic));
    expect(screen.getByRole("alert").textContent).toBe("Sign in to Codex to start this chat.");
    expect(actions()).toEqual(["Sign in", "Try again", "Edit message"]);
    Object.assign(f.snapshot, listed);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await finishLogin();
    await waitFor(() => expect(f.launches()).toHaveLength(2));
    expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello!" });
  });

  it("gives the message back after a sign-in that may not send it", async () => {
    // A program that still sets itself up may have taken the message already.
    const f = await refused("codex", new Error("waiting for setup"));
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await finishLogin();
    await waitFor(() => expect(box().value).toBe("Hello!"));
    expect(chat()).toBeNull();
    expect(f.launches()).toHaveLength(1);
  });

  it("really tries again, under a free name when the refused one is still taken", async () => {
    const f = await refused("codex", refusal("codex", generic));
    const name = f.launches()[0]!.name as string;
    Object.assign(f.snapshot, { members: [{ name, agent: "codex", agentId: "a_1", sessionId: "s_0", presence: "offline" }] });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.launches()).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(chatBox());
    expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello!" });
    expect(f.launches()[1]!.name).not.toBe(name);
  });

  it.each(["phone", "remote"])("says what to do where Lens cannot sign in (%s)", async where => {
    if (where === "phone") document.documentElement.setAttribute("data-lens-phone", "");
    else vi.spyOn(gatewaySettings, "isLocalGateway").mockReturnValue(false);
    try {
      const f = await refused("codex", refusal("codex", generic), { times: 2 });
      const told = "Sign in to Codex to start this chat. Do that on the computer Nexus runs on, then try again.";
      expect(screen.getByRole("alert").textContent).toBe(told);
      expect(actions()).toEqual(["Try again", "Edit message"]);
      fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
      expect(screen.queryByRole("button", { name: /^Sign in/ })).toBeNull();
      fireEvent.change(box(), { target: { value: "Hello again" } });
      send();
      await waitFor(() => expect(f.launches()).toHaveLength(2));
      expect(f.launches()[1]).toMatchObject({ initialPrompt: "Hello again" });
      expect((await screen.findByRole("alert")).textContent).toBe(told);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
      vi.restoreAllMocks();
    }
  });

  it("takes a key for a Nexus elsewhere that lists its keys, and never on a phone", async () => {
    vi.spyOn(gatewaySettings, "isLocalGateway").mockReturnValue(false);
    try {
      await refused("opencode", refusal("opencode", generic), { keys: old });
      expect(actions()).toEqual(["Add a key", "Try again", "Edit message"]);
      expect(screen.getByRole("alert").textContent).toBe("OpenCode needs a key or an account to start this chat.");
      cleanup();
      document.documentElement.setAttribute("data-lens-phone", "");
      await refused("opencode", refusal("opencode", generic), { keys: old });
      expect(actions()).toEqual(["Try again", "Edit message"]);
    } finally {
      document.documentElement.removeAttribute("data-lens-phone");
      vi.restoreAllMocks();
    }
  });

  it("keeps the ring of the notice for somebody who moves with Tab", async () => {
    await refused("codex", refusal("codex", generic));
    const again = screen.getByRole("button", { name: "Try again" });
    fireEvent.pointerDown(again);
    expect(again.hasAttribute("data-placed")).toBe(true);
    again.focus();
    act(() => again.blur());
    expect(again.hasAttribute("data-placed")).toBe(false);
  });

  async function finishLogin() {
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      const button = Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Sign in");
      expect(button?.disabled).toBe(false);
      fireEvent.click(button!);
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  }
});

it("recovers the local program picker after early desktop refusal without sending", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("lensElectron", {});
  try {
    const { ui, invoke } = fixture();
    invoke.mockReset().mockRejectedValueOnce(new Error("desktop_parent_not_registered"))
      .mockResolvedValueOnce(defaults);
    render(<FirstChat ui={ui} />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(2100));
    expect(screen.getByLabelText("Harness")).toBeTruthy();
    expect(invoke.mock.calls.map(([verb]) => verb)).toEqual(["harness_availability", "harness_availability"]);
  } finally {
    vi.useRealTimers();
  }
});
