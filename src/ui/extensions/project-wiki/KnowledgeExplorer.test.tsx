// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { KnowledgeExplorer } from "./KnowledgeExplorer";
import type { KnowledgeLink, ProjectKnowledgeResult } from "@/ui/extensions/host";

const api = vi.hoisted(() => ({ read: vi.fn(), review: vi.fn() }));
vi.mock("@/ui/extensions/host", () => ({
  readProjectKnowledge: api.read, reviewProjectKnowledge: api.review,
  TicketChip: ({ alias }: { alias: string }) => <span>{alias}</span>,
}));

const pending: KnowledgeLink = {
  id: "a".repeat(64), source: "Identity", target: "Profiles", relation: "depends on", kind: "feature",
  origin: "inferred", state: "pending", reason: "Both cite the same decision.", ticket_ref: "T-1",
  commit: "a".repeat(40), via: [], merged_into: null,
};
const accepted: KnowledgeLink = {
  ...pending, id: "b".repeat(64), state: "accepted", origin: "reviewed", reason: "Both use a shared test.",
};
const view: ProjectKnowledgeResult = {truncated: false,
  project_id: "p", feature: "Identity", release: "2", releases: ["2", "1"], features: ["Identity", "Profiles", "Sessions"],
  aliases: ["Authors"], revision: "c".repeat(64), editable: true, candidates: [pending, accepted],
  links: [
    accepted,
    { ...accepted, id: "d".repeat(64), source: "Profiles", target: "Sessions", via: ["Profiles"], reason: "Sessions share this profile." },
    { ...accepted, id: "e".repeat(64), target: "D-42", relation: "governed by", kind: "decision",
      state: "verified", origin: "coverage", reason: "T-1 cites D-42" },
  ],
};

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
function open() {
  const result = render(<KnowledgeExplorer projectId="p" release="2" feature="Identity"/>);
  click("Explore dependencies");
  return result;
}
beforeEach(() => { api.read.mockResolvedValue(view); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it("reads on demand and explains a dependency with its path and evidence", async () => {
  render(<KnowledgeExplorer projectId="p" feature="Authors"/>);
  expect(api.read).not.toHaveBeenCalled();
  click("Explore dependencies");
  await screen.findByText("Via Profiles");
  expect(screen.getByText("Sessions share this profile.")).toBeTruthy();
  expect(screen.getByText("Previously known as Authors")).toBeTruthy();
  expect(screen.getByText("Possible dependencies · 1")).toBeTruthy();
  fireEvent.click(screen.getByText("Source records · 1"));
  expect(screen.getByText("T-1 cites D-42")).toBeTruthy();
  api.read.mockResolvedValueOnce({ ...view, feature: "Sessions", candidates: [], links: [] });
  click("Sessions");
  await screen.findByText("No confirmed dependencies for Sessions.");
  expect(api.read).toHaveBeenLastCalledWith({ project_id: "p", release: "2", feature: "Sessions" });
  click("Explore dependencies");
  expect(screen.queryByText("Confirmed dependencies")).toBeNull();
});

it("clears feature and pending confirmation when changing release", async () => {
  open();
  await screen.findByText("Accept");
  click("Accept");
  api.read.mockResolvedValueOnce({ ...view, release: "1", editable: false });
  fireEvent.change(screen.getByLabelText("Dependency release"), { target: { value: "1" } });
  await screen.findByText("This release is read-only.");
  expect(api.read).toHaveBeenLastCalledWith({ project_id: "p", release: "1", feature: undefined });
  expect(screen.queryByText("Confirm")).toBeNull();
  expect(screen.queryByText("Accept")).toBeNull();
  expect(api.review).not.toHaveBeenCalled();
});

it.each([
  ["Accept", "accepted"], ["Reject", "rejected"], ["Merge", "merged"], ["Retire", "retired"],
] as const)("requires confirmation to %s at the observed revision", async (action, state) => {
  const candidate = action === "Retire" ? accepted : pending;
  const changed = { ...candidate, state, origin: "reviewed", merged_into: action === "Merge" ? accepted.id : null };
  api.review.mockResolvedValueOnce({ ...view, revision: "d".repeat(64), candidates: [changed] });
  open();
  await screen.findByText("Accept");
  if (action === "Retire") fireEvent.click(screen.getByText("Previous reviews · 1"));
  click(action);
  click("Cancel");
  click(action);
  expect(api.review).not.toHaveBeenCalled();
  click("Confirm");
  await screen.findByText("Dependency " + state + ".");
  expect(api.review).toHaveBeenCalledTimes(1);
  expect(api.review).toHaveBeenCalledWith({
    project_id: "p", feature: "Identity", release: "2", expected_revision: view.revision,
    candidate_id: candidate.id, action: action.toLowerCase(), confirmed: true,
    ...(action === "Merge" ? { merge_into: accepted.id } : {}),
  });
});

it("offers a merge only into an accepted edge with matching endpoints", async () => {
  api.read.mockResolvedValueOnce({ ...view, candidates: [pending, { ...accepted, target: "Sessions" }] });
  open();
  await screen.findByText("Accept");
  expect(screen.queryByText("Merge")).toBeNull();
});

it("disables review on an incomplete graph and rejects a mismatched result", async () => {
  const incomplete = { ...view };
  incomplete.truncated = true;
  api.read.mockResolvedValueOnce(incomplete).mockResolvedValueOnce({ ...view, project_id: "wrong" });
  open();
  await screen.findByText(/Only part of this release/);
  expect(screen.queryByText("Accept")).toBeNull();
  click("Explore dependencies");
  click("Explore dependencies");
  await screen.findByRole("alert");
  expect(screen.queryByText("Via Profiles")).toBeNull();
});

it("ignores old reads across project changes", async () => {
  let resolve!: (value: ProjectKnowledgeResult) => void;
  api.read.mockReturnValueOnce(new Promise<ProjectKnowledgeResult>(r => { resolve = r; }));
  const { rerender } = open();
  api.read.mockResolvedValueOnce({ ...view, project_id: "other", feature: null, release: null,
    releases: [], features: [], links: [], candidates: [] });
  rerender(<KnowledgeExplorer projectId="other"/>);
  await screen.findByText(/No releases recorded/);
  await act(async () => resolve(view));
  expect(screen.queryByText("Via Profiles")).toBeNull();
});

it("blocks further actions after a stale review until the snapshot is refreshed", async () => {
  api.review.mockResolvedValueOnce(view);
  open();
  await screen.findByText("Accept");
  click("Accept");
  click("Confirm");
  await screen.findByRole("alert");
  expect(screen.queryByText("Reject")).toBeNull();
  click("Refresh evidence");
  await screen.findByText("Accept");
  expect(api.read).toHaveBeenCalledTimes(2);
  expect(api.review).toHaveBeenCalledTimes(1);
});
