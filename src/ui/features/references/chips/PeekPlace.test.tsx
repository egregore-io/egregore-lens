// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import { registerScopedReferenceKind } from "../references";
import { resetAgentPeekDraftsForTests } from "./agentPeekDrafts";
import PeekCard from "./peekCards";
import { resetReferenceDataForTests } from "./referenceData";

const task = { id: "t", ref: "T-1", title: "Paint the boat", description: "**Now:** first coat", status: "in_progress", priority: "high", assignee: { type: "profile", id: "" }, project: "Harbour", egregoreProjectId: "", updatedAt: 1 };
const decision = { id: "d", ref: "D-1", project_id: "p", title: "Which lamp?", context: "Both fit.", state: "open", asked_by: "Milo", options: [{ key: "A", label: "The warm one" }, { key: "B", label: "The white one" }], recommended_key: "A", created_at: 1, decided_at: null };
const send = vi.fn(async () => undefined), openMain = vi.fn();
const live = <State,>(state: State) => ({ getSnapshot: () => state, subscribe: () => () => {}, setExpanded: () => {} });
const chat = { messages: [{ id: "1", mine: false, author: "Tilda", from: "Tilda", body: "The planks are done.", text: "The planks are done.", when: 1 }], canSend: true, send, openMain };
let leave: (() => void)[] = [];

beforeEach(async () => {
  resetReferenceDataForTests(); resetAgentPeekDraftsForTests(); vi.clearAllMocks();
  installLensRuntime(createTestRuntime({
    projects: { lookupRef: async (ref: string) => ref.startsWith("T") ? { ref, kind: "task", task } : { ref, kind: "decision", decision } },
    workspace: { readFile: async () => ({ path: "/w/src/light.ts", size_bytes: 1200 }) },
  } as never));
  leave = [
    registerScopedReferenceKind({ id: "test.x/agent", grammar: { type: "sigil-name", sigil: "@" }, open: () => true, provider: {
      index: () => new Map([["Tilda", { id: "g\na\ns", label: "Tilda" }]]), confirm: (token) => ({ target: token }), openPeekSession: () => live({ ...chat, name: "Tilda", state: "working", work: "Mends the pier" }) as never } }),
    registerScopedReferenceKind({ id: "test.x/channel", grammar: { type: "sigil-name", sigil: "#" }, open: () => true, provider: {
      index: () => new Map([["harbour", { id: "g\n1\n#harbour", label: "#harbour" }]]), confirm: (token) => ({ target: token }), openChannelPeekSession: () => live({ ...chat, name: "harbour", members: 6 }) as never } }),
  ];
  await wearShipped("obsidian-starlight");
});
afterEach(async () => { leave.forEach((stop) => stop()); cleanup(); await wearShipped(null); await act(async () => undefined); });

const card = (target: object) => render(<PeekCard target={target as never} actions={{ openMain, openRail: vi.fn() } as never} expanded={false} onExpand={vi.fn()} />);
const place = () => document.querySelector(".sl-peek-place")!;

it("shows a ticket in the place of its stage, and opens it", async () => {
  card({ kind: "ticket", alias: "T-1" });
  await screen.findByText("Paint the boat");
  expect(place().querySelector('[data-scene="mills"]')).not.toBeNull();
  expect(screen.getByText("first coat")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(openMain).toHaveBeenCalledOnce();
});

it("shows a decision with its answers", async () => {
  card({ kind: "decision", alias: "D-1" });
  await screen.findByText("Which lamp?");
  expect(place().textContent).toContain("D-1");
  expect(screen.getByText("Both fit.")).toBeTruthy();
  expect(screen.getByRole("button", { name: /The warm one/ })).toBeTruthy();
});

it("shows a file with where it lies", async () => {
  card({ kind: "file", path: "/w/src/light.ts", projectId: null });
  await waitFor(() => expect(place()?.textContent).toContain("light.ts"));
  expect(screen.getByText("/w/src/")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy path" })).toBeTruthy();
});

it.each([["agent", "@Tilda", "Message Tilda"], ["channel", "#harbour", "Message #harbour"]])("shows an %s with what was said, and answers there", async (_, token, field) => {
  render(<ReferenceScope value={{ gateway: "g" }}><ReferenceText text={`Ask ${token} now`} /></ReferenceScope>);
  const chip = screen.getByRole("button", { name: new RegExp(token.slice(1)) });
  fireEvent.pointerEnter(chip, { pointerType: "mouse" });
  fireEvent.pointerMove(chip, { pointerType: "mouse" });
  const peek = within(await screen.findByRole("dialog", {}, { timeout: 2500 }));
  expect(place().textContent).toContain(token.slice(1));
  expect(peek.getByText("The planks are done.")).toBeTruthy();
  const write = peek.getByRole("textbox", { name: field });
  fireEvent.change(write, { target: { value: "Thanks" } });
  fireEvent.keyDown(write, { key: "Enter" });
  await waitFor(() => expect(send).toHaveBeenCalledWith("Thanks"));
  fireEvent.click(peek.getByRole("button", { name: "Open in main area" }));
  expect(openMain).toHaveBeenCalled();
});

it("says in words when there is nothing to show", async () => {
  const quiet = { ...chat, messages: [], name: "Nora", state: "idle" };
  leave.shift()!();
  leave.push(registerScopedReferenceKind({ id: "test.x/quiet", grammar: { type: "sigil-name", sigil: "@" }, open: () => true, provider: {
    index: () => new Map([["Nora", { id: "g\na\nn", label: "Nora" }]]), confirm: (token) => ({ target: token }), openPeekSession: () => live(quiet) as never } }));
  card({ kind: "scoped", style: "agent", token: "Nora", reference: { kind: "test.x/quiet", value: "Nora" }, entry: { id: "g\na\nn", label: "Nora" }, scope: { gateway: "g" } });
  expect(await screen.findByText("No messages yet.")).toBeTruthy();
  cleanup();
  card({ kind: "file", path: "/w/src/light.ts", projectId: null });
  expect(await screen.findByText("Expand to see what is in it.")).toBeTruthy();
});

it("is a ticket with its stub in Paper, and each other peek another piece of paper", async () => {
  await wearShipped("paper");
  card({ kind: "ticket", alias: "T-1" });
  await screen.findByText("Paint the boat");
  expect(document.querySelector('[data-paper="ticket"] > aside .lens-picture')).not.toBeNull();
  expect(screen.getByText("first coat")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  expect(openMain).toHaveBeenCalledOnce();
});
