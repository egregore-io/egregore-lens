// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { DecoOverview } from "./DecoOverview";
import { ProjectFigure } from "./ProjectFigure";
import type { OverviewFleet } from "./OverviewRightColumn";

vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(),
  useOperatorIdentity: () => null,
  useTicketOwnerDisplay: () => (_project: string, name: string) => ({ name }),
}));
vi.mock("./useProjectActivity", () => ({ useProjectActivity: () => ({ items: entries }) }));

const now = Date.now();
const names = ["verifier","triage","Observer","tester","scout","keeper"];
const entries = names.map((actor, i) => ({
  actor, id: String(i), ticket_id: String(i), kind: "verdict", source_kind: "action_item_update",
  target_kind: "ticket", summary: "PASS\nDetailed review", created_at: now - (i+1)*120000,
}));

it("keeps long ticket and review rows actionable and passes the original event to details", () => {
  const titles = ["Fix the Gateway A→B→A option timing test flake", "Restore agent session tools",
    "Collect peer delivery reports", "Keep the board in sync", "Compact the agent list", "Update the theme picker"];
  const tickets = titles.map((title, i) => ({
    id: String(i), title, egregoreProjectId: "p", status: i < 3 ? "in_review" : "done",
    assignee: { id: names[i] }, updatedAt: entries[i].created_at,
  })) as unknown as PersistedActionItem[];
  const fleet = { linked: names.map(name => ({ name, id: name })) } as OverviewFleet;
  const onActivity = vi.fn(), onOpen = vi.fn();
  const { container } = render(<DecoOverview projectId="p" name="Lens" tickets={tickets} current={tickets.slice(0,3)}
    closed={tickets.slice(3)} total={tickets.length} unavailable={false} now={now} fleet={fleet}
    needs={null} tracks={<ul>{["Development", "Design", "Release"].map(name =>
      <li key={name} className="overview-track-row">{name}<small>1 / 2</small></li>)}</ul>} folders={null}
    onOpen={onOpen} onActivity={onActivity} onTeam={vi.fn()} onQueue={vi.fn()} onStatistics={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: /Fix the Gateway.*In review/i }));
  expect(onOpen).toHaveBeenCalledWith("0");
  fireEvent.click(screen.getByText("Passed review · " + titles[0]));
  expect(onActivity).toHaveBeenCalledWith(entries[0]);
  expect(container.textContent).not.toContain("Detailed review");
});

it.each(["deco", "starlight"])("wears the pictures of %s", (family) => {
  const { container } = render(<ThemeScope value={{ "data-pc-design": family }}>
    <DecoOverview projectId="p" name="Lens" tickets={[]} current={[]} closed={[]} total={0} unavailable={false} now={now}
      fleet={{ linked: [] } as unknown as OverviewFleet} needs={null} tracks={null} folders={null}
      onOpen={vi.fn()} onActivity={vi.fn()} />
    <ProjectFigure id="p" cover="Peaks" />
  </ThemeScope>);
  const stars = family === "starlight";
  expect(!!container.querySelector(".deco-lead > svg.sky")).toBe(stars);
  expect(!!container.querySelector(".project-cover-figure .pc-scene")).toBe(stars);
  expect(!!container.querySelector("canvas.lens-engraved")).toBe(!stars);
});
