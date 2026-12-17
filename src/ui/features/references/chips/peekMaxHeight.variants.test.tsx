// @vitest-environment jsdom
// T-842: the ticket, decision and agent peeks share one shell: header on
// top, the long parts in the one scrolling middle, actions in the foot.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import type { ActionDecision } from "@/runtime/types/projects";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { ReferenceScope, ReferenceText } from "../ReferenceLink";
import { registerScopedReferenceKind, type AgentPeekLiveState, type AgentPeekSession } from "../references";
import { resetAgentPeekDraftsForTests } from "./agentPeekDrafts";
import PeekCard from "./peekCards";
import { resetReferenceDataForTests } from "./referenceData";

const longText = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1} of a long ticket body.`).join("\n\n");
const task = {
  ...EMPTY_DRAFT,
  id: "task-842", ref: "T-842", title: "Peeks have a maximum height", description: longText,
  status: "in_progress" as const, assignee: { type: "profile" as const, id: "orbit" },
  project: "Lens", egregoreProjectId: "", createdAt: 1, updatedAt: Date.now(),
};
const decision = {
  id: "decision-9", ref: "D-9", revision: 1, state: "open", title: "Which shape for the peek?",
  context: longText, created_at: 1, recommended_key: "a", answer: null,
  options: Array.from({ length: 14 }, (_, index) => ({ key: String.fromCharCode(97 + index), label: `Option ${index + 1}`, description: "" })),
} as ActionDecision;

const disposers: Array<() => void> = [];

beforeEach(() => {
  resetReferenceDataForTests();
  resetAgentPeekDraftsForTests();
  const lookupRef = vi.fn(async (ref: string): Promise<unknown> => {
    if (ref === "T-842") return { ref, kind: "task", task };
    if (ref === "D-9") return { ref, kind: "decision", decision };
    throw new Error("reference not found");
  });
  const readFile = vi.fn(async (path: string, _cwd?: string | null, maxBytes?: number | null) => ({
    path, size_bytes: 9000, binary: false, automatic_preview: true,
    // The peek shows up to five lines of up to 400 characters: give it the most.
    contents: maxBytes ? Array.from({ length: 200 }, (_, index) => `const line${index + 1} = "${"x".repeat(380)}";`).join("\n") : "",
  }));
  installLensRuntime(createTestRuntime({
    projects: { lookupRef },
    workspace: { getUserHomePath: async () => "/home/u", readFile, openDefaultApplication: vi.fn(async () => undefined) },
  } as never));
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  await act(async () => undefined);
});

function parts(root: ParentNode = document) {
  const shell = root.querySelector<HTMLElement>(".lens-peek-shell")!;
  const get = (name: string) => shell.querySelector<HTMLElement>(`:scope > [data-peek-part="${name}"]`)!;
  return { shell, head: get("head"), body: get("body"), foot: get("foot") };
}

describe("ticket peek", () => {
  it("keeps the ring, number, title and Close in the header and the long description in the middle", async () => {
    render(<PeekCard target={{ kind: "ticket", alias: "T-842" }} actions={{ open: () => {} }} expanded onExpand={() => {}} onClose={() => {}} />);
    await screen.findByText("Peeks have a maximum height");
    const { head, body, foot } = parts();
    expect(head.textContent).toContain("T-842");
    expect(head.contains(screen.getByText("Peeks have a maximum height"))).toBe(true);
    expect(foot.contains(screen.getByRole("button", { name: "Close ticket" }))).toBe(true);
    const description = body.querySelector(".lens-peek-desc")!;
    expect(description.getAttribute("data-full")).toBe("true");
    expect(description.textContent).toContain("Paragraph 80");
    expect(foot.querySelector(".lens-peek-foot")).toBeTruthy();
    expect(head.contains(screen.getByRole("button", { name: "Close" }))).toBe(true);
    expect(body.contains(head) || body.contains(foot)).toBe(false);
  });

  it("keeps the close form's opener in the foot while the form opens in the middle", async () => {
    render(<PeekCard target={{ kind: "ticket", alias: "T-842" }} actions={{}} expanded={false} onExpand={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Close ticket" }));
    const { head, body } = parts();
    const form = await waitFor(() => {
      const panel = body.querySelector(".lens-ticket-close-panel");
      expect(panel).toBeTruthy();
      return panel!;
    });
    expect(head.contains(form)).toBe(false);
    expect(parts().foot.contains(screen.getByRole("button", { name: "Close ticket" }))).toBe(true);
  });
});

describe("quick actions stay in the fixed foot (A-107)", () => {
  it("a long ticket keeps Open in the header and Open in rail in the footer", async () => {
    const order: string[] = [];
    const openMain = vi.fn(() => order.push("openMain"));
    const openRail = vi.fn(() => order.push("openRail"));
    const onClose = vi.fn(() => order.push("close"));
    render(<PeekCard target={{ kind: "ticket", alias: "T-842" }} actions={{ openMain, openRail }} expanded onExpand={() => {}} onClose={onClose} />);
    await screen.findByText("Peeks have a maximum height");
    const { body, foot } = parts();
    expect(body.textContent).toContain("Paragraph 80");
    const open = screen.getByRole("button", { name: "Open" });
    const rail = screen.getByRole("button", { name: "Open in rail" });
    const row = screen.getByTestId("ticket-peek-actions");
    expect(parts().head.contains(open)).toBe(true);
    expect(screen.queryByRole("button", { name: /^(Expand|Collapse)$/ })).toBeNull();
    for (const node of [row, rail]) {
      expect(foot.contains(node)).toBe(true);
      expect(body.contains(node)).toBe(false);
    }
    fireEvent.click(open);
    fireEvent.click(rail);
    expect(order).toEqual(["close", "openMain", "close", "openRail"]);
  });

  it("a long file's Open in app, Open external and Copy path sit in the foot, with one Open in app", async () => {
    const open = vi.fn();
    render(<PeekCard target={{ kind: "file", path: "/home/u/proj/src/long.ts" }} actions={{ open }} expanded onExpand={() => {}} onClose={() => {}} />);
    await waitFor(() => expect(document.querySelector(".lens-peek-code, .lens-peek-shell-body pre, .lens-peek-shell-body code")).toBeTruthy());
    const { body, foot } = parts();
    expect(body.textContent).toContain("line5");
    const row = screen.getByTestId("file-peek-actions");
    const buttons = [
      screen.getByRole("button", { name: "Open in app" }),
      screen.getByRole("button", { name: "Open external" }),
      screen.getByRole("button", { name: "Copy path" }),
    ];
    for (const node of [row, ...buttons]) {
      expect(foot.contains(node)).toBe(true);
      expect(body.contains(node)).toBe(false);
    }
    expect(screen.getAllByRole("button", { name: /^Open in app/ })).toHaveLength(1);
    expect(body.querySelectorAll("button").length).toBe(0);
  });
});

describe("decision peek", () => {
  it("puts a long context and many options in the middle; the reopen/discussion row stays in the foot", async () => {
    render(<PeekCard target={{ kind: "decision", alias: "D-9" }} actions={{}} expanded onExpand={() => {}} />);
    const group = await screen.findByRole("group", { name: "Options for D-9" });
    const { head, body, foot } = parts();
    expect(head.textContent).toContain("D-9");
    expect(head.contains(screen.getByText("Which shape for the peek?"))).toBe(true);
    expect(head.textContent).not.toContain("Paragraph 1");
    expect(body.contains(group)).toBe(true);
    expect(within(group).getAllByRole("button")).toHaveLength(14);
    expect(body.querySelector(".lens-peek-row-cont .lens-peek-text")?.textContent).toContain("Paragraph 80");
    expect(foot.contains(screen.getByRole("button", { name: /^Discussion/ }))).toBe(true);
    expect(foot.contains(group)).toBe(false);
  });
});

describe("agent peek", () => {
  it("keeps the agent header on top, the conversation in the middle and the message box in the foot", async () => {
    const listeners = new Set<() => void>();
    const state: AgentPeekLiveState = {
      name: "Bravo", harness: "codex", state: "working", work: "Reviewing T-842",
      messages: Array.from({ length: 30 }, (_, index) => ({
        id: `m${index}`, mine: index % 2 === 0, author: index % 2 === 0 ? "Owner" : "Bravo", body: `Message ${index}`, when: Date.now() - 1000 * (30 - index),
      })),
      canSend: true, send: vi.fn(async () => undefined), openMain: vi.fn(),
    };
    const session: AgentPeekSession = {
      getSnapshot: () => state,
      subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    disposers.push(registerScopedReferenceKind({
      id: "t842.nexus/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: scope => scope.gateway === "http://g" ? new Map([["Bravo", { id: "g\na_Bravo\ns_Bravo", label: "Bravo" }]]) : null,
        confirm: token => ({ target: token }),
        openPeekSession: () => session,
      },
      open: vi.fn(() => true),
    }));
    render(<ReferenceScope value={{ gateway: "http://g" }}><ReferenceText text="Ask @Bravo" /></ReferenceScope>);
    const chip = screen.getByRole("button", { name: /@Bob/ });
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
    fireEvent.pointerMove(chip, { pointerType: "mouse" });
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    const log = await within(dialog).findByRole("log", { name: "Conversation with Bravo" });
    expect(dialog.classList.contains("lens-peek")).toBe(true);
    const { shell, head, body, foot } = parts(dialog);
    expect(shell.classList.contains("lens-agent-peek")).toBe(true);
    expect(head.querySelector(".lens-agent-peek-head")).toBeTruthy();
    expect(head.contains(within(dialog).getByRole("button", { name: "Open in main area" }))).toBe(true);
    expect(body.contains(log)).toBe(true);
    expect(foot.contains(within(dialog).getByRole("textbox", { name: "Message Bravo" }))).toBe(true);
    expect(foot.contains(within(dialog).getByRole("button", { name: "Collapse" }))).toBe(true);
  });
});
