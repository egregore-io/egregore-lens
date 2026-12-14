// @vitest-environment jsdom
// The Decisions tab reads like linked records (C-075): each card says "From <page>" for the
// pages that cite it, from the docs index's decision backlinks (lane A2), and opens the page.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdmittedDecision, DecidedView, NeedsYouView } from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { decisionOriginsFromIndex, ProjectNeedsYouPanel } from "./ProjectNeedsYouPanel";

const index = vi.hoisted(() => ({ result: null as unknown, calls: [] as string[] }));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  indexProjectDocs: async (projectId: string) => {
    index.calls.push(projectId);
    return index.result;
  },
  WaitingAgentGroup: () => null,
}));
vi.mock("./projectWaitingRequests", () => ({ useProjectWaitingRequests: () => [] }));

function admitted(ref: string): AdmittedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    projectId: "p1",
    title: `Question ${ref}`,
    context: "",
    options: Object.freeze([Object.freeze({ key: "a", label: "Ship", description: "", recommended: true })]),
    recommendation: "",
    askedBy: Object.freeze({ type: "user" as const, id: "user", label: "User" }),
    createdAt: Date.now() - 1000,
    revision: 1,
  });
}
const view = (list: AdmittedDecision[]): NeedsYouView =>
  Object.freeze({ state: "current" as const, decisions: Object.freeze(list), openTotal: list.length, readAt: Date.now() });
const NO_DECIDED: DecidedView = Object.freeze({ state: "unavailable" as const });

function decisions(list: AdmittedDecision[], writable: boolean): ProjectOpenDecisions {
  return {
    view: view(list),
    retry: null,
    answer: writable ? vi.fn(async () => ({ ok: true as const })) : null,
    reopen: null,
    remove: null,
    decided: NO_DECIDED,
    retryDecided: null,
    notice: null,
    setNotice: vi.fn(),
  };
}

const backlinks = {
  project_id: "p1",
  decision_backlinks: {
    "D-112": [{ kind: "docs", slug: "close-brief-lens", title: "Close brief · Lens r8h.3", path: "/p1/docs/briefs/close-brief-lens.md", section: "briefs" }],
    "D-9": [{ kind: "reports", slug: "", title: "broken" }],
  },
};

async function flush() {
  await act(async () => {
    for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  index.result = backlinks;
  index.calls = [];
});
afterEach(cleanup);

describe("Decisions tab: From <page> (C-075)", () => {
  it("admits the index's backlinks and drops malformed rows", () => {
    const origins = decisionOriginsFromIndex(backlinks);
    expect(origins.get("D-112")).toEqual([
      { kind: "docs", slug: "close-brief-lens", title: "Close brief · Lens r8h.3", path: "/p1/docs/briefs/close-brief-lens.md", section: "briefs" },
    ]);
    expect(origins.has("D-9")).toBe(false);
    expect(decisionOriginsFromIndex({ project_id: "p1" }).size).toBe(0);
    expect(decisionOriginsFromIndex(null).size).toBe(0);
  });

  it("names the citing page on the answer card and opens it", async () => {
    const onOpenPage = vi.fn();
    render(<ProjectNeedsYouPanel decisions={decisions([admitted("D-112"), admitted("D-113")], true)} projectId="p1" onOpenPage={onOpenPage} />);
    await flush();
    expect(index.calls).toEqual(["p1"]);
    const card = screen.getByRole("article", { name: "D-112 Question D-112" });
    expect(within(card).getByText("From")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Open the page Close brief · Lens r8h.3" }));
    expect(onOpenPage).toHaveBeenCalledWith(expect.objectContaining({ slug: "close-brief-lens", kind: "docs" }));
    // A decision no page cites has no line.
    expect(within(screen.getByRole("article", { name: "D-113 Question D-113" })).queryByText("From")).toBeNull();
  });

  it("names the page as plain text on the read-only card when the host cannot open pages", async () => {
    render(<ProjectNeedsYouPanel decisions={decisions([admitted("D-112")], false)} projectId="p1" />);
    await flush();
    const card = screen.getByRole("article", { name: "D-112 Question D-112" });
    expect(within(card).getByText("Close brief · Lens r8h.3")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: /Open the page/ })).toBeNull();
  });

  it("reads the host's backlinks reader when one is passed, in its { backlinks } shape", async () => {
    const reader = vi.fn(async () => ({ project_id: "p1", backlinks: backlinks.decision_backlinks }));
    render(<ProjectNeedsYouPanel decisions={decisions([admitted("D-112")], true)} projectId="p1" readDecisionBacklinks={reader} />);
    await flush();
    expect(reader).toHaveBeenCalledWith("p1");
    expect(index.calls).toEqual([]);
    expect(within(screen.getByRole("article", { name: "D-112 Question D-112" })).getByText("Close brief · Lens r8h.3")).toBeTruthy();
  });

  it("shows nothing extra while the index has no backlinks yet", async () => {
    index.result = { project_id: "p1" };
    render(<ProjectNeedsYouPanel decisions={decisions([admitted("D-112")], true)} projectId="p1" />);
    await flush();
    expect(screen.queryByText("From")).toBeNull();
  });
});
