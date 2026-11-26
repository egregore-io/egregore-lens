// @vitest-environment jsdom
// One source of truth (hand check 2026-11-25: the panel beside Actionables
// read "Needs you 0" while Actionables showed 2). The decisions panel counts
// open decisions only, so it says so: "Open decisions". "Needs you" means
// everything waiting on the person, which is the Actionables' count.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EmptyNeedsYou, ProjectNeedsYouPanel } from "./ProjectNeedsYouPanel";
import { PROJECT_OVERVIEW_WIDGETS, isHiddenByDefault } from "./projectOverviewWidgets";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

afterEach(cleanup);

const decisions = (openTotal: number) => ({
  view: { state: "current", readAt: 1, openTotal, decisions: openTotal ? [{
    id: "d1", ref: "D-4", projectId: "p1", title: "Ship it?", context: "", recommendation: "",
    options: [{ key: "a", label: "Ship", description: "", recommended: true }],
    askedBy: { type: "user", id: "u", label: "User" }, createdAt: 1, revision: 1,
  }] : [] },
  retry: null, answer: null, remove: null, reopen: null, notice: null, setNotice: () => undefined,
  decided: { state: "current", decisions: [] }, retryDecided: null,
}) as unknown as ProjectOpenDecisions;

describe("the decisions panel names what it counts", () => {
  it("is Open decisions on the Overview's widget list, off the Overview by default (Actionables hold its decisions)", () => {
    expect(PROJECT_OVERVIEW_WIDGETS.find((widget) => widget.id === "needs-you")?.title).toBe("Open decisions");
    expect(isHiddenByDefault("needs-you")).toBe(true);
  });

  it("is Open decisions when empty, never Needs you", () => {
    render(<EmptyNeedsYou />);
    expect(screen.getByRole("heading", { name: "Open decisions" })).toBeTruthy();
    expect(screen.queryByText(/needs you/i)).toBeNull();
    expect(screen.getByRole("img", { name: "No open decisions" })).toBeTruthy();
  });

  it("is Open decisions with decisions open", () => {
    render(<ProjectNeedsYouPanel decisions={decisions(1)} />);
    expect(screen.getByRole("heading", { name: "Open decisions" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Needs you" })).toBeNull();
  });
});
