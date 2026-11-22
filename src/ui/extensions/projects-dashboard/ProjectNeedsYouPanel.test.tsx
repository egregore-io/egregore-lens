// @vitest-environment jsdom
// The Decisions tab's "Needs you" panel (C35, C43 S7a): compact cards in the
// dashboard's console-panel family, state by icon and chip with explicit
// accessible names, detail behind a closed disclosure, and NO write
// affordance of any kind. Counts are the backend's: confirmed zero, unknown
// and not-current never look alike.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdmittedDecision, NeedsYouView } from "./projectDecisions";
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
    ...overrides,
  });
}

function current(decisions: AdmittedDecision[], openTotal = decisions.length): NeedsYouView {
  return Object.freeze({ state: "current" as const, decisions: Object.freeze(decisions), openTotal, readAt: Date.now() });
}

function panel(view: NeedsYouView, retry: (() => void) | null = null) {
  return render(<ProjectNeedsYouPanel decisions={{ view, retry }} />);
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

  it("has no write affordance of any kind", () => {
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
});
