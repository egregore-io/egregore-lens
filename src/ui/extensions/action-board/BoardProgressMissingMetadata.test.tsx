// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionItem } from "./actionBoardModel";
import { mockupProgress, needsMockup, possiblyStuck } from "./actionBoardListModel";
import { BoardMarks, BoardProgress, TicketStage } from "./BoardProgress";

afterEach(cleanup);

describe("BoardProgress missing metadata guard", () => {
  it("handles partial ActionItem records whose metadata is undefined without throwing", () => {
    const partial = {
      id: "a1",
      ref: "T-1",
      title: "Partial card",
      description: "",
      status: "todo",
      priority: "medium",
      project: "Lens",
      egregoreProjectId: "p1",
      assignee: { type: "user", id: "" },
      labels: [],
      updatedAt: Date.now(),
    } as unknown as ActionItem;

    expect(mockupProgress(partial)).toBe("");
    expect(needsMockup(partial)).toBe(false);
    expect(possiblyStuck(partial)).toBe(false);

    render(
      <>
        <BoardMarks item={partial} withProgress />
        <BoardProgress item={partial} card />
        <TicketStage item={partial} />
      </>,
    );

    expect(screen.getByText("Ticket")).toBeTruthy();
  });
});
