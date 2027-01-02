// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { addRoleSkill, resetProjectRolesStoreForTest } from "@/stores/roles";
import type { NexusUi } from "../runtime";
import { FirstChat } from "./FirstChat";
import { FirstConversationHome } from "./HomeStates";

const runtime = vi.hoisted(() => ({
  projects: { list: vi.fn(), create: vi.fn() },
  windows: { getPathForFile: (file: File) => `/files/${file.name}` },
}));
vi.mock("@/runtime", async load => ({ ...await load<typeof import("@/runtime")>(), useLensRuntime: () => runtime, useLensRuntimeOptional: () => runtime }));

beforeEach(() => {
  document.documentElement.dataset.lensLayout = "quiet";
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  runtime.projects.list.mockResolvedValue({ projects: [{ id: "p1", name: "Garden" }, { id: "p2", name: "Attic" }] });
});
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.lensLayout;
  vi.unstubAllGlobals();
  resetProjectRolesStoreForTest();
  localStorage.clear();
});

const url = "http://localhost:19999";
const row = (kind: string, more = {}) => ({ kind, installed: true, launchable: { headed: true, headless: true }, signedInState: "signed_in", ...more });
const skill = (name: string, more = {}) => ({ name, description: `About ${name}`, source: "user", locked: false, allowedTools: [], requiredMcpServers: [], ...more });
const answers = {
  harness_availability: { harnesses: [row("claude"), row("codex"), row("opencode"), row("agy"), row("hermes")] },
  agent_config_library: {
    harness: "claude", skills: [skill("nexus-bus", { locked: true }), skill("lens-commands"), skill("mockup-review"), skill("Odd:name")],
    hubProviders: [{ id: "nexus-bus", connected: true, locked: true, tools: [] }],
    customMcpServers: [{ name: "notes", type: "stdio", summary: "", definedInScopes: ["defaults"], locked: false }],
  },
  agent_config_read: { effective: { launchConfig: null } },
  mcp_grants_global: { revision: 1, defaultPolicy: "deny_all", providers: [
    { providerId: "browser", displayName: "Browser", online: true, enabled: true, tools: [] },
    { providerId: "music", displayName: "Music", online: false, enabled: false, tools: [] },
  ] },
} as Record<string, unknown>;

async function open(more: Record<string, unknown> = {}, status = {}) {
  const snapshot = {
    status: { connected: true, gatewayUrl: url, sourceGeneration: "first", ...status },
    members: [] as { name: string; agentId?: string; sessionId?: string }[], runtimes: [], errors: {},
    threads: ["news", "design", "releases"].map(name => ({ name })),
  };
  const all: Record<string, unknown> = { ...answers, ...more };
  const invoke = vi.fn((command: string, _args?: Record<string, unknown>): Promise<unknown> => {
    const answer = all[command];
    return typeof answer === "function" ? answer(_args) : Promise.resolve(answer ?? null);
  });
  const ui = {
    ctx: { backend: { invoke }, fail: vi.fn() },
    store: { refreshSequence: () => 1, provedStatusSince: () => snapshot.status, subscribe: () => () => {}, getSnapshot: () => snapshot, refresh: vi.fn(async () => {}) },
    archivedThreadNames: () => new Set(["releases"]), openAgentSession: vi.fn(), addThreadMember: vi.fn(async () => {}),
  };
  render(<FirstChat ui={ui as unknown as NexusUi} />);
  fireEvent.change(await screen.findByLabelText("Message"), { target: { value: "Read the plan" } });
  fireEvent.click(screen.getByLabelText(/^Edit agent name/));
  fireEvent.change(screen.getByLabelText("Agent name"), { target: { value: "Willa" } });
  fireEvent.blur(screen.getByLabelText("Agent name"));
  fireEvent.click(screen.getByLabelText("New agent settings"));
  await screen.findByText("2 on");
  const launched = () => invoke.mock.calls.filter(([command]) => command === "agent_launch").map(([, args]) => args);
  return { ui, invoke, snapshot, launched };
}
const card = () => screen.getByRole("dialog", { name: "New agent" });
const tile = (label: string) => within(card()).getAllByRole("button").find(button => button.querySelector("small")?.textContent === label)!;
const start = () => within(card()).getByRole("button", { name: /^Start/ }) as HTMLButtonElement;
const pick = (role: string, name: RegExp) => fireEvent.click(screen.getByRole(role, { name }));

it("starts with everything that was chosen on it", async () => {
  const { ui, launched, invoke, snapshot } = await open({ agent_launch: () => {
    snapshot.members.push({ name: "Willa", agentId: "a_1", sessionId: "s_1" });
    return Promise.resolve({ name: "Willa", sessionId: "s_1" });
  } });
  fireEvent.click(tile("Project")); pick("radio", /Garden/);
  fireEvent.click(tile("Project")); fireEvent.click(screen.getByText("Start in another folder"));
  fireEvent.change(screen.getByLabelText("The program’s usual folder"), { target: { value: "/work/garden" } });
  fireEvent.click(screen.getByText("Use this folder"));
  fireEvent.click(tile("Role")); pick("radio", /Reviewer/);
  fireEvent.click(tile("Skills and tools"));
  expect((screen.getByRole("switch", { name: /Nexus bus/ }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("switch", { name: /Music/ }) as HTMLButtonElement).disabled).toBe(true);
  for (const name of [/Mockup review/, /Odd:name/, /Notes/, /Browser/]) pick("switch", name);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(tile("Skills and tools").textContent).toContain("6 on");
  fireEvent.click(tile("Channels"));
  expect(screen.queryByText("#releases")).toBeNull();
  pick("switch", /#news/); pick("switch", /#design/);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.click(tile("Runs with")); pick("radio", /Terminal you can open/);
  fireEvent.click(screen.getByText("Always keep in mind"));
  fireEvent.change(screen.getByLabelText("Always keep in mind"), { target: { value: "Answer short." } });
  fireEvent.change(document.querySelector("input[type=file]")!, { target: { files: [new File(["x"], "plan.txt", { type: "text/plain" })] } });
  await screen.findByText("plan.txt");
  fireEvent.click(start());
  await waitFor(() => expect(ui.openAgentSession).toHaveBeenCalledTimes(1));
  expect(launched()).toHaveLength(1);
  const args = launched()[0]!;
  expect(args).toMatchObject({
    kind: "claude", name: "Willa", cwd: "/work/garden", project: "Garden", role: "reviewer", displayRoleOnly: true,
    expectedGatewayUrl: url, expectedSourceGeneration: "first",
    setup: { skills: { "lens-commands": true, "mockup-review": true }, mcpServers: { notes: true }, instructions: "Answer short." },
  });
  expect(args).not.toHaveProperty("headless");
  expect(args.initialPrompt).toBe("Your role is Reviewer.\nLoad skills: nexus-bus, lens-commands, mockup-review, Odd:name\n\n" +
    "Read the plan\n\nAttachments:\n- plan.txt: /files/plan.txt\n  type: text/plain\n  size: 1 B");
  await waitFor(() => expect(ui.addThreadMember.mock.calls).toEqual([["news", "Willa"], ["design", "Willa"]]));
  expect(invoke).toHaveBeenCalledWith("mcp_grants_grant", expect.objectContaining({ agent: "a_1", target: "browser" }));
});

it("gives its choices back to the page when it closes, and the page starts with them", async () => {
  const { launched } = await open();
  fireEvent.change(within(card()).getByLabelText("New agent"), { target: { value: "Otto" } });
  fireEvent.click(within(card()).getByRole("radio", { name: "Codex" }));
  fireEvent.click(tile("Channels")); pick("switch", /#news/);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(card()).toBeTruthy();
  fireEvent.change(within(card()).getByLabelText("First message"), { target: { value: "Something else" } });
  fireEvent.keyDown(within(card()).getByLabelText("First message"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByLabelText("Edit agent name: Otto")).toBeTruthy();
  expect((screen.getByLabelText("Harness") as HTMLButtonElement).value).toBe("codex");
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Something else");
  expect(screen.getByLabelText("New agent settings").hasAttribute("data-changed")).toBe(true);
  fireEvent.click(screen.getByLabelText("New agent settings"));
  expect(tile("Channels").textContent).toContain("#news");
  fireEvent.click(within(card()).getByLabelText("Close"));
  await act(async () => { fireEvent.click(screen.getByLabelText("Send")); });
  await waitFor(() => expect(launched()[0]).toMatchObject({ kind: "codex", name: "Otto", headless: true }));
});

it("starts without a first message, and joins no channel when the start fails", async () => {
  const { launched, ui } = await open({ agent_launch: () => Promise.reject(new Error("Use a different agent name")) });
  fireEvent.click(tile("Channels")); pick("switch", /#news/);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  fireEvent.change(within(card()).getByLabelText("First message"), { target: { value: "" } });
  fireEvent.click(start());
  expect((await within(card()).findByRole("alert")).textContent).toContain("Choose another agent name");
  expect(launched()).toHaveLength(1);
  expect(ui.addThreadMember).not.toHaveBeenCalled();
  expect(tile("Channels").textContent).toContain("#news");
});

it("says what a program needs, and what it can run with", async () => {
  await open({ harness_availability: { harnesses: [
    row("claude"), row("codex", { signedInState: "signed_out", launchable: { headed: true, headless: true } }),
    row("agy", { installed: false }), row("hermes", { launchable: { headed: false, headless: true } }),
  ] } }, { writeAuthenticated: true });
  fireEvent.click(within(card()).getByRole("radio", { name: /Codex/ }));
  expect(within(card()).getByText("You are not signed in to Codex.")).toBeTruthy();
  expect(start().disabled).toBe(true);
  // In a terminal the person can sign in there.
  fireEvent.click(tile("Runs with")); pick("radio", /Terminal you can open/);
  expect(start().disabled).toBe(false);
  fireEvent.click(within(card()).getByRole("radio", { name: /Antigravity/ }));
  expect(within(card()).getByText("Antigravity is not on this computer.")).toBeTruthy();
  expect(within(card()).getByRole("button", { name: "Install" })).toBeTruthy();
  expect(start().disabled).toBe(true);
  fireEvent.click(within(card()).getByRole("button", { name: "Others" }));
  pick("radio", /Hermes/);
  expect(within(card()).getByRole("button", { name: "Hermes" })).toBeTruthy();
  fireEvent.click(tile("Runs with"));
  expect(within(screen.getByRole("dialog", { name: "Runs with" })).getAllByRole("radio")).toHaveLength(1);
});

it("lets the arrows walk through a menu and gives the focus back to the tile", async () => {
  await open();
  const role = tile("Role");
  role.focus();
  fireEvent.click(role);
  const rows = within(screen.getByRole("radiogroup", { name: "Role" })).getAllByRole("radio");
  await waitFor(() => expect(document.activeElement).toBe(rows[0]));
  fireEvent.keyDown(rows[0]!, { key: "ArrowUp" });
  expect(document.activeElement?.textContent).toBe("New role");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(rows[1]);
  fireEvent.click(rows[1]!);
  await waitFor(() => expect(document.activeElement).toBe(role));
});

it("switches the skills of a role with the role", async () => {
  addRoleSkill("", "designer", "mockup-review");
  await open();
  fireEvent.click(tile("Role")); pick("radio", /Designer/);
  await waitFor(() => expect(tile("Skills and tools").textContent).toContain("3 on"));
  fireEvent.click(tile("Skills and tools"));
  expect(screen.getByRole("switch", { name: /From Designer/ }).getAttribute("aria-checked")).toBe("true");
});

it("opens the new-chat page from an empty workspace only where the page asks for it", () => {
  const onNewChat = vi.fn();
  const ui = { store: { getSnapshot: () => ({ threads: [] }) }, archivedThreadNames: () => new Set() } as unknown as NexusUi;
  const rest = { onConnectGateway: vi.fn(), onAcceptInvite: vi.fn() };
  const { rerender } = render(<FirstConversationHome ui={ui} onNewChat={onNewChat} {...rest} />);
  fireEvent.click(screen.getByText("Launch an agent"));
  expect(onNewChat).toHaveBeenCalledTimes(1);
  rerender(<FirstConversationHome ui={ui} {...rest} />);
  fireEvent.click(screen.getByText("Launch an agent"));
  expect(screen.getByRole("button", { name: "Launch agent" })).toBeTruthy();
});

it("preserves popover search during IME composition and clears before closing after the menu settles", async () => {
  await open();
  fireEvent.click(tile("Channels"));
  const search = await screen.findByRole("textbox", { name: "Search channels" }) as HTMLInputElement;
  await waitFor(() => expect(document.activeElement).toBe(search));
  fireEvent.change(search, { target: { value: "news" } });
  expect(search.value).toBe("news");

  // Both IME composition signals must prevent Radix capture dismissal and preserve query/focus.
  fireEvent.keyDown(search, { key: "Escape", isComposing: true });
  fireEvent.keyDown(search, { key: "Escape", keyCode: 229 });
  expect(screen.getByRole("textbox", { name: "Search channels" })).toBe(search);
  expect(search.value).toBe("news");
  expect(document.activeElement).toBe(search);

  // First ordinary Escape clears search while keeping the popover open.
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
  expect(screen.getByRole("textbox", { name: "Search channels" })).toBe(search);

  // Second ordinary Escape closes the popover once search is empty.
  fireEvent.keyDown(search, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "Search channels" })).toBeNull());
});

it("gives Effort radiogroup one tab stop and navigates from the focused option", async () => {
  await open(
    {
      harness_models: {
        kind: "claude",
        status: "ok",
        refreshing: false,
        defaultModel: "claude-opus-4-6",
        defaultEffort: "medium",
        models: [
          {
            id: "claude-opus-4-6",
            name: "Opus 4.6",
            free: false,
            requiresSignIn: false,
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
      },
    },
    { launchModelAvailable: true },
  );
  await waitFor(() => expect(tile("Model").textContent).toContain("Opus 4.6"));
  fireEvent.click(tile("Model"));
  const effortGroup = await screen.findByRole("radiogroup", { name: "Effort" });
  const radios = within(effortGroup).getAllByRole("radio") as HTMLButtonElement[];
  expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);

  // Focus Low while Medium is checked; ArrowLeft wraps from focused Low to High (not from checked Medium).
  radios[0]!.focus();
  fireEvent.keyDown(radios[0]!, { key: "ArrowLeft" });
  await waitFor(() => expect(radios[2]!.getAttribute("aria-checked")).toBe("true"));
  expect(document.activeElement).toBe(radios[2]);
  expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);
});
