// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACCOUNTS_CHANGED, loadNexusManagerPreferences, saveNexusManagerPreferences, type AccountRemoval, type AccountRemoved, type AccountView, type PluginBackend } from "../nexusManagerApi";
import { NexusManagerView } from "./NexusManagerView";

const account = (id: string, label: string, more: Partial<AccountView> = {}): AccountView => ({
  id, label, harness: "claude", profileMode: "isolated", status: "active", configVersion: 1, configDrifted: false, authRevision: 0,
  attachedIdentities: [], usage: { windows: [], observedAt: null, stale: false }, ...more,
});
const facts = (more: Partial<AccountRemoval> = {}): AccountRemoval => ({
  removable: true, reason: null, revision: "r1", agents: [], folderBytes: 1_258_291_200, onlyCopyInFolder: false, onThisComputer: true, ...more,
});
const gone = (more: Partial<Extract<AccountRemoved, { outcome: "removed" }>> = {}): AccountRemoved =>
  ({ outcome: "removed", folderRemoved: true, kept: false, canShow: false, onThisComputer: true, ...more });
const reviewer = { agentId: "agt_reviewer", name: "Reviewer", running: true };
const writer = { agentId: "agt_writer", name: null, running: false };
const idle = { ...reviewer, running: false };

/** What Nexus answers, one after the other; the last answer stays. */
function nexus({ removal = [facts()], result = [gone()], canRemove = true, stays = [] as string[], accounts = [
  account("acc_work", "Work"), account("acc_own", "Home", { profileMode: "host_default" }), account("acc_spare", "Spare", { sameLoginAs: [{ id: "acc_work", label: "Work" }] }), account("acc_other", "Codex one", { harness: "codex" }),
] }: { removal?: (AccountRemoval | Error)[]; result?: (AccountRemoved | Error)[]; canRemove?: boolean; stays?: string[]; accounts?: AccountView[] } = {}) {
  let listed = accounts;
  const calls: [string, unknown][] = [];
  const next = <T,>(answers: (T | Error)[]) => { const one = answers.length > 1 ? answers.shift()! : answers[0]!; if (one instanceof Error) throw one; return one; };
  const invoke = vi.fn(async (command: string, args: { id?: string; agentId?: string } = {}) => {
    if (command !== "accounts_list" && command !== "opencode_keys") calls.push([command, args]);
    if (command === "accounts_list") return { providerAvailable: true, canRemove, accounts: listed };
    if (command === "accounts_removal") return next(removal);
    if (command === "accounts_remove") { const said = next(result); if (said.outcome === "removed") listed = listed.filter(({ id }) => id !== args.id); return said; }
    if (command === "identity_attach_account") { if (stays.includes(args.agentId!)) throw new Error("It is busy."); return {}; }
    return null;
  });
  return { backend: { invoke } as unknown as PluginBackend, calls, drop: (id: string) => { listed = listed.filter((one) => one.id !== id); } };
}
async function open(backend: PluginBackend, label = "Work") {
  render(<NexusManagerView backend={backend} availableIdentities={[{ agentId: "agt_writer", name: "Writer" }]} />);
  fireEvent.click(await screen.findByRole("button", { name: `${label} · Claude Code` }));
}
const ask = async (backend: PluginBackend) => { await open(backend); fireEvent.click(await screen.findByRole("button", { name: "Remove" })); return screen.findByTestId("nexus-remove-account"); };
/** The one in the dialog, which stands after the one that opened it. */
const agree = (name: string) => fireEvent.click(screen.getAllByRole("button", { name }).at(-1)!);
const commands = (calls: [string, unknown][]) => calls.map(([command]) => command);

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("offers nothing where Nexus can not remove an account, and never for the computer's own", async () => {
  await open(nexus({ canRemove: false }).backend);
  expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  cleanup();
  await open(nexus().backend, "Home");
  expect(await screen.findByText(/computer’s own account/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
});

it("never says that two accounts with one login have limits of their own", async () => {
  const usage = { windows: [{ label: "Weekly", weekly: true, percentLeft: 47 }], observedAt: null, stale: false };
  render(<NexusManagerView backend={nexus({ accounts: [
    account("acc_work", "Work", { usage, attachedIdentities: [{ agentId: "a", name: "Reviewer" }, { agentId: "b", name: "Writer" }], sameLoginAs: [{ id: "acc_spare", label: "Spare" }] }),
    account("acc_spare", "Spare", { usage, sameLoginAs: [{ id: "acc_work", label: "Work" }] }), account("acc_own", "Home", { usage }),
  ] }).backend} />);
  expect((await screen.findByTestId("nexus-manager-accounts-lead")).textContent).toContain("Home has its own limits.");
  expect(screen.getByTestId("nexus-manager-accounts-lead").textContent).not.toContain("and Spare have");
});

it("says what goes and what stays, and then the account is nowhere any more", async () => {
  saveNexusManagerPreferences({ ...loadNexusManagerPreferences(), pinnedAccountRefs: ["acc_work", "acc_own"], dismissedAlerts: ["acc_work"] });
  const changed = vi.fn();
  window.addEventListener(ACCOUNTS_CHANGED, changed);
  const { backend, calls } = nexus();
  const dialog = await ask(backend);
  expect(await screen.findByText("No agent uses this account.")).toBeTruthy();
  expect(dialog.textContent).toContain("Conversations and settings stay.");
  expect(dialog.textContent).toContain("1.2 GB");
  agree("Remove");
  expect(await screen.findByText("Work is removed")).toBeTruthy();
  expect(calls.at(-1)).toEqual(["accounts_remove", { id: "acc_work", revision: "r1" }]);
  expect(changed).toHaveBeenCalled();
  expect(loadNexusManagerPreferences()).toMatchObject({ pinnedAccountRefs: ["acc_own"], dismissedAlerts: [] });
  agree("Close");
  expect(screen.queryByRole("button", { name: "Work · Claude Code" })).toBeNull();
  expect(screen.getByRole("button", { name: "Spare · Claude Code" }).textContent).toContain("Same login as Work");
  window.removeEventListener(ACCOUNTS_CHANGED, changed);
});

it("moves agents that do not run and removes in one go, to an account somebody chose", async () => {
  const { backend, calls } = nexus({ removal: [facts({ agents: [idle, writer] }), facts({ revision: "r2" })] });
  const dialog = await ask(backend);
  const choice = await screen.findByLabelText<HTMLSelectElement>("Afterwards they run on");
  expect(dialog.textContent).toContain("Reviewer and Writer use this account.");
  expect([...choice.options].map(({ text }) => text)).toEqual(["Choose an account", "This computer’s own login (Home)", "Spare"]);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Move and remove" }).disabled).toBe(true);
  fireEvent.change(choice, { target: { value: "acc_own" } });
  agree("Move and remove");
  await screen.findByText("Work is removed");
  expect(calls.slice(1)).toEqual([
    ["identity_attach_account", { agentId: "agt_reviewer", accountId: "acc_own", replace: true }], ["identity_attach_account", { agentId: "agt_writer", accountId: "acc_own", replace: true }],
    ["accounts_removal", { id: "acc_work" }], ["accounts_remove", { id: "acc_work", revision: "r2" }],
  ]);
});

it("only moves agents while one runs, and removes as a step of its own once it has started again", async () => {
  const { backend, calls } = nexus({ removal: [facts({ agents: [reviewer, writer] }), facts({ agents: [reviewer], revision: "r2" }), facts({ agents: [reviewer], revision: "r2" }), facts({ revision: "r3" })] });
  const dialog = await ask(backend);
  const choice = await screen.findByLabelText("Afterwards they run on");
  expect(dialog.textContent).toContain("Reviewer is running on it now. This takes two steps");
  expect(screen.queryByRole("button", { name: "Move and remove" })).toBeNull();
  fireEvent.change(choice, { target: { value: "acc_spare" } });
  agree("Move them");
  const waits = "Reviewer still runs on this account and must start again first. Nothing was removed. Press Remove once it has.";
  expect((await screen.findByRole("alert")).textContent).toBe(waits);
  expect(commands(calls)).toEqual(["accounts_removal", "identity_attach_account", "identity_attach_account", "accounts_removal"]);
  // It is not to be moved a second time.
  expect(screen.queryByLabelText(/Afterwards/)).toBeNull();
  agree("Remove");
  await waitFor(() => expect(commands(calls)).toHaveLength(5));
  expect((await screen.findByRole("alert")).textContent).toBe(waits);
  expect(commands(calls)).not.toContain("accounts_remove");
  await waitFor(() => expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Remove" }).at(-1)!.disabled).toBe(false));
  agree("Remove");
  await screen.findByText("Work is removed");
  expect(calls.at(-1)).toEqual(["accounts_remove", { id: "acc_work", revision: "r3" }]);
});

it("promises no removal in one go when Nexus does not say whether an agent runs", async () => {
  const { backend, calls } = nexus({ removal: [facts({ agents: [{ ...idle, running: null }] }), facts({ revision: "r2" })] });
  await ask(backend);
  fireEvent.change(await screen.findByLabelText("Afterwards it runs on"), { target: { value: "acc_spare" } });
  agree("Move it");
  expect((await screen.findByRole("alert")).textContent).toContain("does not say whether one still runs");
  expect(commands(calls)).not.toContain("accounts_remove");
});

it.each([
  ["in the answer", [{ agentId: "agt_x", name: "Builder" }], [], /^Builder still runs on this account/],
  ["in the facts when the answer has none", [], [reviewer], /^Reviewer still runs on this account/],
  ["in the facts when the answer has not all", [{ agentId: "agt_x", name: "Builder" }, { agentId: null, name: null }], [reviewer], /^Reviewer still runs/],
  ["nowhere", [], [], /^An agent still runs on this account/],
])("takes the names of those that still run from where they stand: %s", async (_name, agents, listed, says) => {
  const { backend, calls } = nexus({ removal: [facts(), facts({ agents: listed, revision: "r2" })], result: [{ outcome: "agents_running", agents }] });
  await ask(backend);
  await screen.findByText("No agent uses this account.");
  agree("Remove");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(says);
  expect(alert.textContent).toContain("Nothing was removed.");
  expect(commands(calls)).toEqual(["accounts_removal", "accounts_remove", "accounts_removal"]);
});

it("removes nothing when an agent can not be moved, and says which one stayed", async () => {
  const { backend, calls } = nexus({ removal: [facts({ agents: [reviewer, writer] }), facts({ agents: [writer], revision: "r2" })], stays: ["agt_writer"] });
  await ask(backend);
  fireEvent.change(await screen.findByLabelText("Afterwards they run on"), { target: { value: "acc_spare" } });
  agree("Move them");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Writer could not be moved.*Already moved: Reviewer\. Nothing was removed\./);
  expect(commands(calls)).not.toContain("accounts_remove");
});

it.each([
  ["another agent came", facts({ agents: [writer], revision: "r2" }), /still lists agents/],
  ["something now exists only there", facts({ onlyCopyInFolder: true, revision: "r2" }), /Something changed/],
  ["it can not be read again", new Error("away"), /The agents were moved\. Nothing was removed\./],
])("removes nothing after the move when %s", async (_name, second, says) => {
  const { backend, calls } = nexus({ removal: [facts({ agents: [idle] }), second] });
  await ask(backend);
  fireEvent.change(await screen.findByLabelText("Afterwards it runs on"), { target: { value: "acc_spare" } });
  agree("Move and remove");
  await waitFor(() => expect(screen.getAllByRole("alert")[0].textContent).toMatch(says));
  expect(commands(calls)).not.toContain("accounts_remove");
});

it("can not remove without knowing which agents use it", async () => {
  const { backend, calls } = nexus({ removal: [new Error("Nexus can’t say right now which agents use this account."), facts()] });
  const dialog = await ask(backend);
  await waitFor(() => expect(dialog.textContent).toContain("Without that, nothing can be removed."));
  expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("No agent uses this account.");
  expect(commands(calls)).toEqual(["accounts_removal", "accounts_removal"]);
});

it("says that what exists only there is kept, and shows it without naming the place", async () => {
  const { backend, calls } = nexus({ removal: [facts({ onlyCopyInFolder: true, folderBytes: null })], result: [gone({ kept: true, canShow: true })] });
  const dialog = await ask(backend);
  await waitFor(() => expect(dialog.textContent).toContain("They will be kept on this computer."));
  expect(dialog.textContent).toContain("Nexus does not say how large it is.");
  agree("Remove");
  expect(await screen.findByText(/They were kept on this computer/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show what was kept" }));
  await waitFor(() => expect(calls.at(-1)).toEqual(["accounts_show_kept", { id: "acc_work" }]));
});

it("does not call it done when the folder stayed", async () => {
  await ask(nexus({ result: [gone({ folderRemoved: false })] }).backend);
  await screen.findByText("No agent uses this account.");
  agree("Remove");
  expect(await screen.findByText("Work is gone from the list")).toBeTruthy();
  expect(screen.getByText(/could not be deleted and is still on this computer/)).toBeTruthy();
  expect(screen.queryByText("Work is removed")).toBeNull();
});

it.each([
  ["changed", /Something changed/], ["only_copy_in_folder", /could not put aside/], ["agents_attached", /uses this account again/], ["unknown", /still in its list/],
] as const)("reads again and asks again after %s, and never removes by itself", async (outcome, says) => {
  const { backend, calls } = nexus({ removal: [facts(), facts({ revision: "r2", folderBytes: 2048 })], result: [{ outcome }] });
  const dialog = await ask(backend);
  await screen.findByText("No agent uses this account.");
  agree("Remove");
  await waitFor(() => { expect(dialog.textContent).toMatch(says); expect(dialog.textContent).toContain("2 KB"); });
  expect(commands(calls)).toEqual(["accounts_removal", "accounts_remove", "accounts_removal"]);
});
