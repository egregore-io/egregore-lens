// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectReports } from "./ProjectReports";
import { ReportAction } from "../ReportAction";

const mocks = vi.hoisted(() => ({ list: vi.fn(), generate: vi.fn(), enabled: false }));
vi.mock("../host", () => ({
  listProjectDocs: mocks.list,
  FileChip: ({ path }: { path: string }) => <span>{path}</span>,
}));
vi.mock("../../../runtime", () => ({
  useLensRuntimeOptional: () => ({ actionItems: { generateBoardReport: mocks.enabled ? mocks.generate : undefined } }),
}));
afterEach(() => { cleanup(); mocks.enabled = false; vi.clearAllMocks(); });

it("opens only the newest project daily report in the summary, all saved reports on See all", async () => {
  const doc = { project_id: "p", kind: "reports", slug: "24-hour", updated_at: 1 };
  mocks.list.mockResolvedValue({ docs: [
    doc, { ...doc, slug: "weekly", updated_at: 4 },
    { ...doc, slug: "latest-24-hour", updated_at: 3 },
    { ...doc, project_id: "other", updated_at: 5 },
  ] });
  const open = vi.fn();
  const view = render(<ProjectReports projectId="p" open={open} />);
  fireEvent.click(await screen.findByText(/Latest 24-hour report/));
  expect(open).toHaveBeenCalledWith("latest-24-hour");
  expect(screen.queryByText("weekly")).toBeNull();
  expect(screen.queryByText("Generate")).toBeNull();
  view.rerender(<ProjectReports projectId="p" open={open} all />);
  expect(screen.getAllByRole("button").map(b => b.textContent)).toEqual(["weekly", "latest-24-hour", "24-hour"]);
});

it("generates only on request, shows warnings and opens the returned report", async () => {
  mocks.enabled = true;
  mocks.generate.mockResolvedValue({ path: "reports/test.md", warnings: ["Contains paths"] });
  render(<ReportAction target={{ itemId: "i" }} />);
  fireEvent.click(screen.getByText("Report", { selector: "summary" }));
  fireEvent.change(screen.getByLabelText("Report type"), { target: { value: "technical" } });
  expect(mocks.generate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Generate"));
  expect(await screen.findByText("reports/test.md")).toBeTruthy();
  expect(screen.getByText("Contains paths")).toBeTruthy();
  expect(mocks.generate).toHaveBeenCalledWith({ itemId: "i", kind: "technical" });
});
