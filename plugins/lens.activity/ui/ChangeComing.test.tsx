// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ChangeComing } from "./ChangeComing";
import type { ChangeSummary, GateDef } from "./changesStore";

afterEach(cleanup);

const gates: GateDef[] = [
  { id: "review", name: "Review", hint: "", kind: "review" },
  { id: "done", name: "Merged", hint: "", kind: "done" },
];
const known = {
  repoId: "harbour", branch: "feat/lamp", merged: false, shortOid: "abc123456", title: "Light the lamp", endedAt: null,
  makers: ["Lamp keeper"], agents: [], reviewerName: "Harbour master", explained: true, summary: "The lamp burns at night.",
  tickets: [{ ref: "T-5", title: "Lamp on the breakwater is dark", status: "in_review", itemId: "lamp" }],
  gate: { gateId: "review" },
} as unknown as ChangeSummary;

it("shows what the list knows of a change while the rest is read", () => {
  render(<ChangeComing known={known} gates={gates} />);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Light the lamp");
  for (const words of ["Lamp keeper", "Harbour master", "feat/lamp", "The lamp burns at night.", "Lamp on the breakwater is dark"]) {
    expect(screen.getByText(words)).toBeTruthy();
  }
  expect(screen.getByText("Review", { selector: "li" }).className).toContain("is-now");
  expect(screen.getByRole("status").textContent).toBe("Reading change…");
});

it("names the branch when the list does not know the change", () => {
  render(<ChangeComing known={null} gates={[]} branch="feat/lamp" />);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("feat/lamp");
  expect(screen.queryByText(/not known|Nobody/)).toBeNull();
});
