// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HarnessModel, HarnessModels } from "../model";
import type { NexusUi } from "../runtime";
import { makerOfKey, useOpenCodeKeys, type KeyMaker } from "../opencodeKeys";
import { useFirstModel } from "../harnessModels";
import { FirstModel } from "./FirstModel";
import { OpenCodeKeyField, OpenCodeKeys } from "./OpenCodeKeys";

const KEY = "sk-ant-not-a-real-key-0123456789";
type Invoke = ReturnType<typeof vi.fn<(verb: string, args: Record<string, unknown>) => Promise<unknown>>>;
const uis = new WeakMap<Invoke, NexusUi>();
function uiOf(invoke: Invoke) {
  if (!uis.has(invoke)) uis.set(invoke, { ctx: { backend: { invoke } } } as unknown as NexusUi);
  return uis.get(invoke)!;
}

/** A Nexus that keeps the makers of saved keys, as the real one does. */
function nexus(...makers: KeyMaker[]) {
  let saved = makers.map((maker, at) => ({ maker, id: `cred_${at}` }));
  let answer: () => Promise<unknown> = async () => ({ saved: true, verdict: "works" });
  let listing: () => Promise<unknown> = async () => ({
    sourceGeneration: "one", installed: true,
    providers: (["opencode", "openai", "anthropic", "google", "openrouter"] as const).map(providerId => ({
      providerId, credentials: saved.filter(key => key.maker === providerId).map(({ id }) => ({ id, kind: "api_key" })),
    })),
  });
  const invoke: Invoke = vi.fn(async (verb, args) => {
    if (verb === "opencode_keys") return listing();
    if (verb === "opencode_key_save") {
      const reply = await answer() as { saved: boolean };
      if (reply.saved) saved = [...saved.filter(key => key.maker !== args.providerId), { maker: args.providerId as KeyMaker, id: "cred_new" }];
      return reply;
    }
    if (verb === "opencode_key_remove") {
      saved = saved.filter(key => key.id !== args.credentialId);
      return { ok: true };
    }
    throw new Error("unexpected " + verb);
  });
  const calls = (verb: string) => invoke.mock.calls.filter(([name]) => name === verb).map(([, args]) => args);
  return {
    invoke, calls,
    answers(next: () => Promise<unknown>) { answer = next; },
    lists(next: () => Promise<unknown>) { listing = next; },
  };
}
function Part({ invoke, patience }: { invoke: Invoke; patience?: number }) {
  const keys = useOpenCodeKeys(uiOf(invoke).ctx.backend, "s", true, patience);
  return <><output>{keys.state}</output>{keys.state === "ready" && <OpenCodeKeys keys={keys} />}{keys.problem && <p>{keys.problem}</p>}</>;
}
const paste = (value = KEY) => fireEvent.change(screen.getByLabelText("Paste the key"), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const field = () => screen.getByLabelText<HTMLInputElement>("Paste the key");
const leaked = () => document.documentElement.outerHTML.includes(KEY) || JSON.stringify({ ...localStorage }).includes(KEY) ||
  JSON.stringify({ ...sessionStorage }).includes(KEY) || location.href.includes(KEY);

let logged: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}));
});
afterEach(() => {
  expect(JSON.stringify(logged.map(spy => spy.mock.calls))).not.toContain(KEY);
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.removeAttribute("data-lens-phone");
});

it("knows the makers whose keys begin in their own way, and no others", () => {
  expect(["sk-ant-a", "sk-or-a", "AIzaSy", "sk-proj-a", "sk-svcacct-a", "sk-plain", ""].map(makerOfKey))
    .toEqual(["anthropic", "openrouter", "google", "openai", "openai", null, null]);
});

it("saves a pasted key with one press, says so, and forgets it", async () => {
  const f = nexus();
  render(<Part invoke={f.invoke} />);
  expect((await screen.findByLabelText("Paste the key")).getAttribute("type")).toBe("password");
  expect(field().autocomplete).toBe("off");
  expect(field().getAttribute("spellcheck")).toBe("false");
  expect(screen.getByText("It stays on this computer. OpenCode in a terminal can use it too.")).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Check" }).disabled).toBe(true);
  paste();
  expect(screen.getByRole("radio", { name: "Anthropic" }).getAttribute("aria-checked")).toBe("true");
  press("Check");
  expect(screen.getByText("Asking Anthropic…")).toBeTruthy();
  await screen.findByText("Works. The key is saved.");
  expect(f.calls("opencode_key_save")).toEqual([{ providerId: "anthropic", apiKey: KEY, expectedSourceGeneration: "one" }]);
  await screen.findByRole("group", { name: "Anthropic key" });
  expect(screen.getByRole("img", { name: "A key is saved" }).textContent).toBe("••••••••");
  const next = document.activeElement as HTMLElement;
  expect(next.textContent).toBe("Add another key");
  // Placed by Lens, so it is shown quietly; coming back with Tab shows the ring.
  expect(next.hasAttribute("data-placed")).toBe(true);
  act(() => { next.blur(); next.focus(); });
  expect(next.hasAttribute("data-placed")).toBe(false);
  expect(leaked()).toBe(false);
  press("Add another key");
  expect(field().value).toBe("");
});

it.each([
  ["refused", "Anthropic does not accept this key. Copy it again, whole."],
  ["expired", "This key has expired. Get a new one from Anthropic."],
  ["no_credit", "The key is right, but there is no credit left at Anthropic. It is not saved yet."],
  ["not_reached", "Lens could not reach Anthropic. The key is not saved yet."],
])("says one sentence for %s and leaves the key to be corrected", async (verdict, sentence) => {
  const f = nexus();
  f.answers(async () => ({ saved: false, verdict, message: "words from elsewhere" }));
  render(<Part invoke={f.invoke} />);
  await screen.findByLabelText("Paste the key");
  paste();
  press("Check");
  await screen.findByText(sentence);
  expect(screen.queryByText(/elsewhere/)).toBeNull();
  expect(document.activeElement).toBe(field());
  expect(field().value).toBe(KEY);
  expect(screen.queryByText("Add another key")).toBeNull();
});

it.each([
  ["Nexus lets only its owner do this, on the computer it runs on.", "Nexus lets only its owner do this, on the computer it runs on."],
  [`gateway said ${KEY}`, "Lens could not confirm that the key was saved. Try again."],
])("shows a refusal in plain words and never somebody else's", async (thrown, sentence) => {
  const f = nexus();
  f.answers(async () => { throw new Error(thrown); });
  render(<Part invoke={f.invoke} />);
  await screen.findByLabelText("Paste the key");
  paste();
  press("Check");
  await screen.findByText(sentence);
  // The connection may have changed, so the list is read again.
  await waitFor(() => expect(f.calls("opencode_keys")).toHaveLength(2));
});

it("asks who a plain key is from, and empties the field when that is changed", async () => {
  const f = nexus();
  render(<Part invoke={f.invoke} />);
  await screen.findByLabelText("Paste the key");
  paste("sk-plain");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Check" }).disabled).toBe(true);
  const [first, second] = screen.getAllByRole("radio");
  first!.focus();
  fireEvent.keyDown(first!, { key: "ArrowRight" });
  // Moving is not choosing: the key stays until a maker is pressed.
  expect(document.activeElement).toBe(second);
  expect(field().value).toBe("sk-plain");
  fireEvent.click(second!);
  expect(field().value).toBe("sk-plain");
  fireEvent.click(first!);
  expect(field().value).toBe("");
});

it("does not send a key to another maker than its beginning says", async () => {
  const save = vi.fn();
  render(<OpenCodeKeyField save={save} maker="openai" label="Paste the key" action={{ idle: "Connect", busy: "Checking" }} onSaved={vi.fn()} />);
  paste();
  press("Connect");
  expect(screen.getByRole("status").textContent).toBe("This looks like a key from Anthropic, not from OpenAI.");
  expect(save).not.toHaveBeenCalled();
});

it("replaces and removes only the key that was pressed", async () => {
  const f = nexus("openai", "anthropic");
  render(<Part invoke={f.invoke} />);
  press((await screen.findByRole("button", { name: "Replace the OpenAI key" })).getAttribute("aria-label")!);
  const input = await screen.findByLabelText("Paste the new OpenAI key");
  expect(document.activeElement).toBe(input);
  expect(screen.queryByRole("radiogroup")).toBeNull();
  press("Cancel");
  expect(screen.queryByLabelText("Paste the new OpenAI key")).toBeNull();
  press("Remove the Anthropic key");
  const row = screen.getByRole("group", { name: "Anthropic key" });
  expect(within(row).getByText("This also removes it from OpenCode in a terminal.")).toBeTruthy();
  expect(document.activeElement?.textContent).toBe("Keep it");
  expect(document.activeElement?.hasAttribute("data-placed")).toBe(true);
  expect(f.calls("opencode_key_remove")).toEqual([]);
  fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
  await screen.findByText("The Anthropic key is removed.");
  expect(f.calls("opencode_key_remove")).toEqual([{ providerId: "anthropic", credentialId: "cred_1", expectedSourceGeneration: "one" }]);
  await waitFor(() => expect(screen.queryByRole("group", { name: "Anthropic key" })).toBeNull());
  expect(screen.getByRole("group", { name: "OpenAI key" })).toBeTruthy();
  expect(document.activeElement?.hasAttribute("data-placed")).toBe(true);
});

it("shows no sign-in as a key", async () => {
  const f = nexus();
  f.lists(async () => ({ sourceGeneration: "one", installed: true, providers: [{ providerId: "openai", credentials: [{ id: "x", kind: "oauth" }] }] }));
  render(<Part invoke={f.invoke} />);
  await screen.findByLabelText("Paste the key");
  expect(screen.queryByRole("group", { name: "OpenAI key" })).toBeNull();
});

it("shows nothing without the calls, asks a phone nothing, and keeps asking only when told to", async () => {
  vi.useFakeTimers();
  const f = nexus();
  f.lists(async () => null);
  render(<Part invoke={f.invoke} />);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.getByRole("status").textContent).toBe("absent");
  expect(f.invoke).toHaveBeenCalledTimes(1);
  cleanup();
  render(<Part invoke={f.invoke} patience={2} />);
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(screen.getByRole("status").textContent).toBe("reading");
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByRole("status").textContent).toBe("absent");
  expect(f.invoke).toHaveBeenCalledTimes(4);
  cleanup();
  document.documentElement.setAttribute("data-lens-phone", "");
  render(<Part invoke={f.invoke} />);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(f.invoke).toHaveBeenCalledTimes(4);
});

it("tells a missing OpenCode from an older Nexus", async () => {
  const f = nexus();
  f.lists(async () => ({ sourceGeneration: "one", installed: false, providers: [] }));
  render(<Part invoke={f.invoke} />);
  await screen.findByText("missing");
  expect(screen.queryByLabelText("Paste the key")).toBeNull();
});

it("says why the keys may not be read here", async () => {
  const f = nexus();
  f.lists(async () => { throw new Error("Nexus lets only its owner do this, on the computer it runs on."); });
  render(<Part invoke={f.invoke} />);
  await screen.findByText("Nexus lets only its owner do this, on the computer it runs on.");
  expect(screen.queryByLabelText("Paste the key")).toBeNull();
});

const model = (id: string, provider: string, more: Partial<HarnessModel> = {}): HarnessModel =>
  ({ id, name: id, provider, free: false, requiresSignIn: false, efforts: [], ...more });
const free = model("pickle", "opencode", { free: true });
const opus = model("opus", "anthropic");
const sonnet = model("sonnet", "anthropic");
function Menu({ invoke }: { invoke: Invoke }) {
  const ui = uiOf(invoke);
  const first = useFirstModel(ui, "opencode", "s", true);
  const keys = useOpenCodeKeys(ui.ctx.backend, "s", true);
  return first ? <FirstModel model={first} why="" disabled={false} keys={keys} /> : null;
}
function withList(f: ReturnType<typeof nexus>, list: (args: Record<string, unknown>) => Partial<HarnessModels>) {
  const base = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async (verb, args) => verb === "harness_models"
    ? { kind: "opencode", status: "ok", refreshing: false, suggestedModel: "pickle", models: [free], ...list(args) } : base(verb, args));
}
const openMenu = async () => fireEvent.keyDown(await screen.findByRole("button", { name: /^Model:/ }), { key: "ArrowDown" });

it("takes a key at the end of the model menu, and starts with what Nexus suggests for it", async () => {
  const f = nexus();
  withList(f, ({ refresh }) => refresh || f.calls("opencode_key_save").length
    ? { models: [free, opus, sonnet], suggestedByProvider: { anthropic: "sonnet" } } : {});
  render(<Menu invoke={f.invoke} />);
  // One model alone would be plain text; a key makes the menu worth opening.
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Use my own key" }));
  await screen.findByRole("dialog", { name: "Your own key" });
  await waitFor(() => expect(document.activeElement).toBe(field()));
  paste();
  fireEvent.submit(field().form!);
  await screen.findByText("Works. 2 models from Anthropic are in the list now.");
  expect(f.calls("harness_models")).toContainEqual({ kind: "opencode", refresh: true });
  expect(screen.getByLabelText("Model: sonnet")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to the models" }));
  const group = await screen.findByRole("group", { name: "With your Anthropic key" });
  expect(within(group).getAllByRole("menuitemcheckbox").map(row => row.title)).toEqual(["opus", "sonnet"]);
  expect(screen.getByRole("menuitem", { name: "Use my own key 1 saved" })).toBeTruthy();
  expect(leaked()).toBe(false);
});

it("keeps the chosen model when Nexus suggests none, and drops a typed key with Escape", async () => {
  const f = nexus();
  withList(f, () => ({ models: [free, opus] }));
  render(<Menu invoke={f.invoke} />);
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Use my own key" }));
  await screen.findByLabelText("Paste the key");
  paste("sk-half");
  fireEvent.keyDown(field(), { key: "Escape" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Use my own key" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Paste the key")).value).toBe("");
  paste();
  fireEvent.submit(field().form!);
  await screen.findByText("Works. 1 model from Anthropic is in the list now.");
  expect(screen.getByLabelText("Model: pickle")).toBeTruthy();
});

it("has nothing about keys in the menu of a Nexus without them", async () => {
  const f = nexus();
  f.lists(async () => null);
  withList(f, () => ({ models: [free, opus] }));
  render(<Menu invoke={f.invoke} />);
  await openMenu();
  await screen.findByRole("menu");
  expect(screen.queryByRole("menuitem", { name: /key/ })).toBeNull();
});
