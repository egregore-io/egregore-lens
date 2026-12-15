// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import { BoardMarks, BoardProgress } from "./BoardProgress";
import { ActionItemMeta } from "./ActionBoardCard";
import { Owner } from "./ActionBoardList";
import type { BoardLink } from "@/runtime/types/projects";

const ticket: ActionItem = {
  ...EMPTY_DRAFT, id: "a", title: "Read", status: "in_review", createdAt: 1, updatedAt: 1,
  assignee: { type: "profile", id: "bravo" },
};
const review = { roundRef: "round-4", round: 4, reviewerId: "runner", verdict: "PASS" };
afterEach(cleanup);

it("keeps the update age on hover instead of repeating the card's age", () => {
  const item: ActionItem = { ...ticket, latestUpdate: { id: "u", kind: "note", body: "Testing now", author: "bravo", auto: false, createdAt: Date.now() } };
  const {container, rerender} = render(<BoardProgress item={item} card />);
  expect(screen.getByTitle("Testing now · now").textContent).toBe("Testing now");
  expect(container.querySelector(".lens-board-update small")).toBeNull();
  rerender(<BoardProgress item={item} />);
  expect(container.querySelector(".lens-board-update small")?.textContent).toBe("now");
});

function work(toType: string, toRef: string, patch: Partial<BoardLink> = {}): BoardLink {
  return { id: toRef, fromId: "a", state: "active", kind: "implemented_in", toType, toRef,
    toVersion: null, metadata: {}, createdAt: 0, updatedAt: 1, ...patch };
}

it("uses the latest active typed work links instead of stale metadata, with no paths in the card", () => {
  const item = { ...ticket, egregoreProjectId: "project", metadata: { pin:"badbad", current_step:"tested" },
    boardLinks: [work("branch","fix/my-branch"), work("worktree","/work/bravo/my-folder"),
      work("pin","0123456789", { updatedAt: 3 }), work("pin","deadbeef"), work("pin","feedface",{fromId:"other"}),
      work("merge_commit","abcdef12",{state:"superseded"})] };
  const {container, rerender} = render(<BoardProgress item={item}/>);
  expect(container.textContent).toContain("fix/my-branch");
  expect(container.textContent).toContain("my-folder");
  expect(container.textContent).toContain("01234567");
  expect(container.textContent).not.toMatch(/deadbeef|feedface|badbad|0123456789|\/work/);
  expect(screen.getByRole("img", {name:/Built \(current\)/})).toBeTruthy();
  rerender(<BoardProgress item={{...item, boardLinks: [work("merge_commit","abcdef")]}}/>);
  expect(screen.getByRole("img", {name:/Merged \(current\)/})).toBeTruthy();
  rerender(<BoardProgress item={{...item, currentStep:"Test"}}/>);
  expect(screen.getByRole("img", {name:/Tested \(current\)/})).toBeTruthy();
  rerender(<BoardProgress compact item={item}/>);
  expect(container.textContent).not.toMatch(/my-folder|my-branch|01234567/);
});

it("never promotes a stored epic or story marker to a ticket type", () => {
  const view = render(<BoardMarks item={{ ...ticket, kind:"epic", labels:["type:story"] }} />);
  expect(screen.getByText("Ticket")).toBeTruthy();
  view.rerender(<BoardMarks item={{ ...ticket, kind:"story", labels:["type:epic", "type:bug"] }} />);
  expect(screen.getByText("Bug")).toBeTruthy();
});

it("shows the current linked reviewer alongside the assignee on both card layouts", () => {
  const faces = (item: ActionItem) => <>
    <ActionItemMeta item={item} variant="card" />
    <Owner item={item} reviewing />
  </>;
  const view = render(faces({ ...ticket, activeReview: review }));
  expect(screen.getAllByTitle("Reviewer (linked): runner")).toHaveLength(2);
  view.rerender(faces({ ...ticket, activeReview: { ...review, reviewerId: "triage" } }));
  expect(screen.queryByTitle("Reviewer (linked): runner")).toBeNull();
  expect(screen.getAllByTitle("Reviewer (linked): triage")).toHaveLength(2);
  view.rerender(faces(ticket));
  expect(document.querySelector("[data-reviewer-link]")).toBeNull();
});

it("presents a single hold once on a card without dropping the reason or standalone mark", () => {
  const item = { ...ticket, activeReview: { ...review, verdict: "HOLD", holdCount: 1, holdReasons: ["missing test"] } };
  const { container, rerender } = render(<><BoardMarks item={item} withProgress /><BoardProgress item={item} card /></>);
  expect(container.textContent?.match(/Held/g)).toHaveLength(1);
  expect(screen.getByText("Missing test")).toBeTruthy();
  rerender(<BoardMarks item={item} />);
  expect(screen.getByText("Held")).toBeTruthy();
});

it("displays projected HOLD counts and reasons, never estimating them from the round number", () => {
  const item = { ...ticket, activeReview: { ...review, holdCount: 3, holdReasons: ["bug", "missing test"] } };
  const view = render(<BoardProgress item={item} />);
  expect(screen.getByText(/3 holds/)).toBeTruthy();
  expect(screen.getByText("Bug")).toBeTruthy();
  expect(screen.getByText("Missing test")).toBeTruthy();
  view.rerender(<BoardProgress item={{ ...ticket, activeReview: review }} />);
  expect(screen.queryByText(/holds?/i)).toBeNull();
  expect(screen.getByRole("img", {name:/Reviewed \(current\)/})).toBeTruthy();
  view.rerender(<BoardProgress item={{ ...ticket, status:"done", activeReview:review }} />);
  expect(screen.getByRole("img", {name:/Done \(current\)/})).toBeTruthy();
});

it("reads versioned mock-up links, preserves dim steps and shows only known progress", () => {
  const mockup = work("document", "mock.html", { kind:"documented_by", metadata: { docType:"mockup" } });
  const item = { ...ticket, egregoreProjectId: "p", metadata: { ui_part:"Both" } };
  const view = render(<BoardProgress item={item} />);
  view.rerender(<BoardProgress item={{ ...item, boardLinks:[mockup] }} />);
  expect(screen.getByRole("img", {name:/Mock-up ready \(current\)/}).children).toHaveLength(8);
  view.rerender(<BoardProgress item={{ ...item, metadata:{
    ui_part:"UI", mockup_approved_path:"mock.html", mockup_approved_version:"v2",
  } }} />);
  expect(screen.getByRole("img", {name:/Approved \(current\)/})).toBeTruthy();
  view.rerender(<BoardProgress item={{ ...item, metadata:{
    ui_part:"UI", mockup_approved_path:"mock.html", mockup_approved_version:"v2",
  }, boardLinks:[] }} />);
  expect(document.querySelector("[data-current]")).toBeNull();
  view.rerender(<BoardProgress item={{ ...item, metadata:{ui_part:"No UI"} }} />);
  expect(screen.getByRole("img").children).toHaveLength(6);
  expect(document.querySelector("[data-current]")).toBeNull();
});
