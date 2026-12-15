// @vitest-environment jsdom
// <Decision id /> on a page (C-072 to C-074): the Decisions tab's own card for the one record,
// answered through useProjectOpenDecisions' writer; ruled, the decided card; never a copy.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdmittedDecision, DecidedDecision, DecidedView, NeedsYouView } from "../../projects-dashboard/projectDecisions";
import type { ProjectOpenDecisions } from "../../projects-dashboard/useProjectOpenDecisions";
import type { PageComponentNode, ParsedPage } from "../pageFormat/types";
import { DecisionBlock } from "./DecisionBlock";

const hook = vi.hoisted(() => ({ value: null as ProjectOpenDecisions | null, calls: [] as unknown[][] }));

vi.mock("../../projects-dashboard/useProjectOpenDecisions", () => ({
  useProjectOpenDecisions: (...args: unknown[]) => {
    hook.calls.push(args);
    return hook.value;
  },
}));
vi.mock("../../projects-dashboard/DecisionDiscussSlot", () => ({
  renderDecisionDiscuss: () => null,
  DecisionDiscussSlot: () => <button>Discussion</button>,
  useDecisionCardSender: () => null,
}));
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  DecisionChip: ({ alias }: { alias: string }) => <span data-testid="decision-chip">{alias}</span>,
  PeekFor: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

function admitted(ref: string): AdmittedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    projectId: "p1",
    title: "Close T-552 with the subagent count shown only in the Brief?",
    context: "Composer and transcript no longer repeat the count.",
    options: Object.freeze([
      Object.freeze({ key: "a", label: "Yes, close it", description: "", recommended: true }),
      Object.freeze({ key: "b", label: "Bring back one quiet line", description: "", recommended: false }),
    ]),
    recommendation: "",
    askedBy: Object.freeze({ type: "agent" as const, id: "triage", label: "triage" }),
    createdAt: Date.now() - 60_000,
    revision: 4,
  });
}
function decidedRow(ref: string): DecidedDecision {
  return Object.freeze({ id: `id-${ref}`, ref, title: "Close T-552?", answer: "(a) Yes, close it", note: "", decidedAt: Date.now() - 1000, revision: 5 });
}
function decisions(view: NeedsYouView, decided: DecidedView, more: Partial<ProjectOpenDecisions> = {}): ProjectOpenDecisions {
  return { view, retry: null, answer: null, reopen: null, remove: null, decided, retryDecided: null, notice: null, setNotice: vi.fn(), ...more };
}
const current = (list: AdmittedDecision[]): NeedsYouView =>
  Object.freeze({ state: "current" as const, decisions: Object.freeze(list), openTotal: list.length, readAt: Date.now() });
const decidedList = (list: DecidedDecision[]): DecidedView => Object.freeze({ state: "current" as const, decisions: Object.freeze(list), total: list.length });

const page: ParsedPage = { frontmatter: { plugins: ["action-board"], raw: {} }, nodes: [], bodyStartLine: 1 };
function node(id: string): PageComponentNode {
  return { type: "component", tag: "Decision", props: { id }, children: [], range: { startLine: 9, endLine: 9 }, selfClosing: true };
}
const context = { mode: "read" as const, pagePath: "/p/brief.md", pageSlug: "brief", renderChildren: () => null };
const renderBlock = (id: string) => render(<DecisionBlock node={node(id)} page={page} projectId="p1" context={context} />);

beforeEach(() => {
  hook.value = null;
  hook.calls = [];
});
afterEach(cleanup);

describe("Decision on a page", () => {
  it("reads every page of the project's open decisions", () => {
    hook.value = decisions({ state: "loading" }, { state: "loading" });
    renderBlock("D-112");
    expect(hook.calls[0]).toEqual([{ kind: "project", projectId: "p1" }, true]);
    expect(screen.getByText("Loading D-112…")).toBeTruthy();
  });

  it("draws the Decisions tab's card for an open decision and answers the one record", async () => {
    const answer = vi.fn(async () => ({ ok: true as const, revision: 5 }));
    const setNotice = vi.fn();
    hook.value = decisions(current([admitted("D-111"), admitted("D-112")]), decidedList([]), { answer, setNotice });
    renderBlock("D-112");
    const card = screen.getByRole("article", { name: /D-112/ });
    expect(card.className).toBe("lens-decision-card");
    expect(screen.getAllByRole("article")).toHaveLength(1);
    const tiles = within(card).getByRole("group", { name: "Options for D-112" });
    fireEvent.click(within(tiles).getByRole("button", { name: /Yes, close it/ }));
    fireEvent.click(within(card).getByRole("button", { name: "Approve A: Yes, close it" }));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    const [decision, given] = answer.mock.calls[0] as unknown as [AdmittedDecision, unknown];
    expect(decision.id).toBe("id-D-112");
    expect(decision.revision).toBe(4);
    expect(given).toEqual({ kind: "option", key: "a", note: "" });
    await waitFor(() => expect(setNotice).toHaveBeenCalledWith(expect.objectContaining({ text: "Saved without notification · No linked recipient" })));
    // A page is not the board: no Remove from here.
    expect(within(card).queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("shows one discussion, a selected recommendation and a separate custom answer without submitting", () => {
    const answer = vi.fn();
    hook.value = decisions(current([admitted("D-112")]), decidedList([]), { answer });
    renderBlock("D-112");
    expect(screen.getAllByRole("button", { name: /^Discuss/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Yes, close it/, pressed: true }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Write an answer" }));
    expect(screen.getByRole("textbox", { name: "Your answer to D-112" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Bring back/ }));
    expect(screen.getByRole("button", { name: /Approve B/ })).toBeTruthy();
    expect(answer).not.toHaveBeenCalled();
  });

  it("shows the ruled answer with Reopen once the record is decided", async () => {
    const reopen = vi.fn(async () => ({ ok: true as const }));
    hook.value = decisions(current([]), decidedList([decidedRow("D-112")]), { reopen });
    renderBlock("D-112");
    const card = screen.getByRole("article", { name: /D-112/ });
    expect(card.getAttribute("data-decided")).toBe("true");
    expect(within(card).getByText("(a) Yes, close it")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Discussion" })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Reopen D-112" }));
    await waitFor(() => expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ id: "id-D-112", revision: 5 })));
  });

  it("is read-only where this window cannot write", () => {
    hook.value = decisions(current([admitted("D-112")]), { state: "unavailable" });
    renderBlock("D-112");
    const card = screen.getByRole("article", { name: /D-112/ });
    expect(within(card).queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("says so when the decision is neither open nor recently decided, and keeps the chip", () => {
    hook.value = decisions(current([]), decidedList([]));
    renderBlock("D-112");
    expect(screen.getByTestId("decision-chip").textContent).toBe("D-112");
    expect(screen.getByRole("status").textContent).toMatch(/D-112 is not open in this project/);
  });

  it("refuses a tag with no decision id", () => {
    renderBlock("112");
    expect(screen.getByRole("alert").textContent).toBe('"112" is not a decision id. Write it like D-112.');
    expect(hook.calls).toHaveLength(0);
  });
});
