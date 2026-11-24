// @vitest-environment jsdom
// The Decisions tab's "Needs you" panel (C35, C43 S7a): compact cards in the
// dashboard's console-panel family, state by icon and chip with explicit
// accessible names, detail behind a closed disclosure, and NO write
// affordance of any kind. Counts are the backend's: confirmed zero, unknown
// and not-current never look alike.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdmittedDecision, DecidedDecision, DecidedView, NeedsYouView } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { ProjectNeedsYouPanel } from "./ProjectNeedsYouPanel";

afterEach(cleanup);

function admitted(ref: string, overrides: Partial<AdmittedDecision> = {}): AdmittedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    projectId: "p1",
    title: `Question ${ref}`,
    context: "Line one\n**not markdown**",
    options: Object.freeze([
      Object.freeze({ key: "a", label: "Ship now", description: "Today, before the editor.", recommended: true }),
      Object.freeze({ key: "b", label: "Wait for editor", description: "", recommended: false }),
    ]),
    recommendation: "Smaller risk.",
    askedBy: Object.freeze({ type: "user" as const, id: "user", label: "User" }),
    createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
    revision: 1,
    ...overrides,
  });
}

function current(decisions: AdmittedDecision[], openTotal = decisions.length): NeedsYouView {
  return Object.freeze({ state: "current" as const, decisions: Object.freeze(decisions), openTotal, readAt: Date.now() });
}

const NO_DECIDED: DecidedView = Object.freeze({ state: "unavailable" as const });

function panel(
  view: NeedsYouView,
  retry: (() => void) | null = null,
  more: Partial<ProjectOpenDecisions> = {},
) {
  return render(
    <ProjectNeedsYouPanel decisions={{ view, retry, answer: null, reopen: null, decided: NO_DECIDED, retryDecided: null, ...more }} />,
  );
}

function decidedRow(ref: string, overrides: Partial<DecidedDecision> = {}): DecidedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    title: `Question ${ref}`,
    answer: "(a) Ship now",
    note: "",
    decidedAt: Date.now() - 60 * 60 * 1000,
    revision: 2,
    ...overrides,
  });
}

describe("ProjectNeedsYouPanel", () => {
  it("shows each open decision as a card: alias, title, options with the recommended one named, age", () => {
    panel(current([admitted("D-3"), admitted("D-5")], 2));
    const section = screen.getByRole("region", { name: "Needs you" });
    expect(within(section).getByRole("heading", { level: 2, name: "Needs you" })).toBeTruthy();
    expect(within(section).getByText("decisions · oldest first")).toBeTruthy();
    expect(within(section).getByRole("img", { name: "2 open decisions" }).textContent).toBe("2 open");
    const list = within(section).getByRole("list", { name: "Open decisions, oldest first" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((card) => card.getAttribute("aria-labelledby") && card)).toHaveLength(2);
    const card = screen.getByRole("article", { name: "D-3 Question D-3" });
    expect(within(card).getByRole("heading", { level: 3, name: "Question D-3" })).toBeTruthy();
    const options = within(card).getByRole("list", { name: "Options for D-3" });
    expect(within(options).getByRole("listitem", { name: "(a) Ship now, recommended" })).toBeTruthy();
    expect(within(options).getByRole("listitem", { name: "(b) Wait for editor" })).toBeTruthy();
    const time = card.querySelector("time");
    expect(time?.getAttribute("dateTime")).toMatch(/^\d{4}-/);
    expect(time?.textContent).toBe("2d");
    // Backend order kept: D-n ascending.
    expect(cards.map((entry) => within(entry).getByRole("heading", { level: 3 }).textContent)).toEqual([
      "Question D-3",
      "Question D-5",
    ]);
  });

  it("keeps the detail behind a closed disclosure, opened from its native summary", () => {
    panel(current([admitted("D-3")]));
    const card = screen.getByRole("article", { name: "D-3 Question D-3" });
    const details = card.querySelector("details")!;
    const summary = details.querySelector("summary")!;
    expect(details.open).toBe(false);
    expect(summary.textContent).toContain("Details");
    expect(summary.textContent).toContain("2 options");
    summary.focus();
    expect(document.activeElement).toBe(summary);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(summary);
    const body = within(details).getByRole("region", { name: "Details of D-3" });
    expect(body.getAttribute("tabindex")).toBe("0");
    expect(body.textContent).toContain("Asked by User");
    // Context is plain text, never markdown.
    expect(within(body).getByText(/\*\*not markdown\*\*/)).toBeTruthy();
    expect(body.textContent).toContain("Today, before the editor.");
    expect(body.textContent).toContain("Smaller risk.");
  });

  it("says '+N more' from the backend's total as plain text with an explanation", () => {
    const five = ["D-1", "D-2", "D-3", "D-4", "D-5"].map((ref) => admitted(ref));
    panel(current(five, 7));
    expect(screen.getByRole("img", { name: "7 open decisions" })).toBeTruthy();
    const more = screen.getByText("+2 more");
    expect(more.closest("button, a")).toBeNull();
    expect(more.parentElement?.textContent).toMatch(/full Decisions list is not built yet/);
    cleanup();
    panel(current(five, 5));
    expect(screen.queryByText(/more$/)).toBeNull();
  });

  it("shows a confirmed zero as one quiet line with no badge", () => {
    panel(current([], 0));
    const section = screen.getByRole("region", { name: "Needs you" });
    expect(section.classList.contains("lens-projects-widget-collapsed")).toBe(true);
    expect(section.querySelector("header")?.title).toMatch(/Nothing needs you/);
    expect(section.getAttribute("aria-description")).toBe(section.querySelector("header")?.title);
    expect(section.children).toHaveLength(1);
    expect(within(section).getByText("Nothing needs you").className).toContain("visually-hidden");
    expect(screen.queryByRole("img", { name: /open decision/ })).toBeNull();
    expect(section.querySelector("header")?.title).toMatch(/Decisions can't arrive yet/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows loading with no number", () => {
    panel({ state: "loading" });
    expect(screen.getByRole("status", { name: "Loading decisions…" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Open decisions unknown" }).textContent).toBe("?");
    expect(screen.queryByText(/\d+ open/)).toBeNull();
  });

  it("shows a failed first read as unknown with an alert and Retry", () => {
    const retry = vi.fn();
    panel({ state: "failed", error: "database is locked" }, retry);
    expect(screen.getByRole("img", { name: "Open decisions unknown" })).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't read decisions.");
    const button = within(alert).getByRole("button", { name: "Retry" });
    expect(button.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "database is locked",
    );
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("keeps stale rows and the last total, marked not current, never zero", () => {
    const retry = vi.fn();
    panel(
      Object.freeze({
        state: "stale" as const,
        decisions: Object.freeze([admitted("D-3")]),
        openTotal: 3,
        readAt: Date.now(),
        error: "Backend offline",
      }),
      retry,
    );
    expect(screen.getByRole("img", { name: "3 open decisions, not current" }).textContent).toBe("3 open");
    expect(screen.getByRole("article", { name: "D-3 Question D-3" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Open decisions, oldest first" }).getAttribute("data-stale")).toBe("true");
    const stale = screen.getByRole("button", { name: /^Not current, last read .+\. Retry$/ });
    expect(document.getElementById(stale.getAttribute("aria-describedby")!)?.textContent).toBe("Backend offline");
    fireEvent.click(stale);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Nothing needs you")).toBeNull();
  });

  it("shows unavailable as an alert without a number or Retry", () => {
    panel({ state: "unavailable" });
    expect(screen.getByRole("alert").textContent).toContain("Decisions are not available in this window.");
    expect(screen.getByRole("img", { name: "Open decisions unknown" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("has no write control when this window has no write door", () => {
    panel(current([admitted("D-3"), admitted("D-4", { options: Object.freeze([]) })], 2));
    for (const role of ["button", "link", "radio", "checkbox", "textbox", "combobox"] as const) {
      expect(
        screen.queryAllByRole(role).filter((element) =>
          /approve|change|discuss|reopen|withdraw|new|answer|decide/i.test(element.getAttribute("aria-label") ?? element.textContent ?? ""),
        ),
      ).toEqual([]);
    }
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(document.querySelectorAll("textarea, input, select, form")).toHaveLength(0);
  });

  describe("answering", () => {
    it("answers with the option clicked, carrying the row that was shown", async () => {
      const answer = vi.fn(async () => ({ ok: true as const }));
      const shown = admitted("D-3", { revision: 4 });
      panel(current([shown]), null, { answer });
      fireEvent.click(screen.getByRole("button", { name: "Answer D-3 with (b) Wait for editor" }));
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledWith(shown, { kind: "option", key: "b" });
      // Every choice is held while the store is asked; a second click sends nothing.
      const held = screen.getByRole("button", { name: "Answer D-3 with (a) Ship now, recommended" });
      expect((held as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(held);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status").textContent).toBe("Recording your answer…");
      await screen.findByRole("button", { name: "Answer D-3 with (a) Ship now, recommended" });
    });

    it("shows the store's refusal in place and keeps the decision open", async () => {
      const answer = vi.fn(async () => ({ ok: false as const, message: "D-3 changed while you were looking at it." }));
      panel(current([admitted("D-3")]), null, { answer });
      fireEvent.click(screen.getByRole("button", { name: "Answer D-3 with (a) Ship now, recommended" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe("D-3 changed while you were looking at it.");
      expect(screen.getByRole("heading", { level: 3, name: "Question D-3" })).toBeTruthy();
      expect((screen.getByRole("button", { name: "Answer D-3 with (b) Wait for editor" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("answers in the user's own words from Details, trimmed, and never an empty answer", async () => {
      const answer = vi.fn(async () => ({ ok: true as const }));
      const shown = admitted("D-3");
      panel(current([shown]), null, { answer });
      const box = screen.getByRole("textbox", { name: "Answer D-3 in your own words" });
      const submit = within(box.closest("form")!).getByRole("button", { name: "Answer" });
      expect((submit as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(box, { target: { value: "   " } });
      fireEvent.submit(box.closest("form")!);
      expect(answer).not.toHaveBeenCalled();
      fireEvent.change(box, { target: { value: "  Neither, park it  " } });
      fireEvent.submit(box.closest("form")!);
      expect(answer).toHaveBeenCalledWith(shown, { kind: "text", text: "Neither, park it" });
      await screen.findByRole("button", { name: "Answer" });
    });
  });

  describe("decided", () => {
    it("lists decided decisions with their answer and reopens the one clicked at the revision shown", async () => {
      const reopen = vi.fn(async () => ({ ok: true as const }));
      const row = decidedRow("D-2", { note: "after the demo" });
      panel(current([admitted("D-3")]), null, {
        reopen,
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([row]), total: 1 }),
      });
      const section = screen.getByRole("region", { name: "Decided" });
      expect(within(section).getByRole("img", { name: "1 decided" })).toBeTruthy();
      expect(within(section).getByText(/\(a\) Ship now/)).toBeTruthy();
      expect(within(section).getByText(/after the demo/)).toBeTruthy();
      fireEvent.click(within(section).getByRole("button", { name: "Reopen D-2" }));
      expect(reopen).toHaveBeenCalledWith(row);
      await within(section).findByText("Reopen");
    });

    it("shows the decided list under an empty Needs you, and an unknown list never as none", () => {
      const view = panel(current([], 0), null, {
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([decidedRow("D-2")]), total: 1 }),
      });
      expect(screen.getByRole("region", { name: "Decided" })).toBeTruthy();
      view.unmount();
      panel(current([], 0), null, { decided: Object.freeze({ state: "failed" as const, error: "store busy" }) });
      const section = screen.getByRole("region", { name: "Decided" });
      expect(within(section).getByRole("img", { name: "Decided decisions unknown" })).toBeTruthy();
      expect(within(section).getByRole("alert").textContent).toContain("store busy");
    });

    it("shows no Decided section when none is decided or the window cannot read it", () => {
      panel(current([admitted("D-3")]), null, {
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([]), total: 0 }),
      });
      expect(screen.queryByRole("region", { name: "Decided" })).toBeNull();
    });
  });
});
