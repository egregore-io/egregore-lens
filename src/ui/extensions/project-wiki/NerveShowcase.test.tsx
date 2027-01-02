// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { nerveLayouts } from "../projects-dashboard/projectAppearance";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { NerveShowcase } from "./NerveShowcase";
import { SEEDED_SECTIONS } from "./nerveHomeApi";
import { groupNerveDocsBySection } from "./projectWikiModel";

const spec: ProjectDocSummary = {
  project_id: "p", path: "specs/scope.md", title: "Release scope", kind: "docs", section: "specs",
  slug: "scope", status: "draft", importance: "normal", metadata: {}, wikilinks: [], updated_at: 1734000000000,
  header: { ticket: "T-1138" }, contributors: ["one", "two", "three", "four", "five"],
};
const docs = [spec, { ...spec, section: "decisions", slug: "order", path: "decisions/order.md", title: "Rollout order" }];
const groups = groupNerveDocsBySection(docs, SEEDED_SECTIONS.map(s => s.id));
const show = (layout: typeof nerveLayouts[number]) => {
  const onOpenDocument = vi.fn();
  const onOpenSection = vi.fn();
  render(<NerveShowcase layout={layout} docs={docs} groups={groups} sections={SEEDED_SECTIONS}
    loaded failed={false} onOpenDocument={onOpenDocument} onOpenSection={onOpenSection} onCreate={vi.fn()} />);
  return { onOpenDocument, onOpenSection };
};
afterEach(cleanup);

it.each(nerveLayouts)("keeps the real section targets in %s", layout => {
  const { onOpenSection } = show(layout);
  const shelf = within(screen.getByRole("region", { name: "Page collections" }));
  const target = layout === "gallery" ? /^Specs 1/ : "Open Specs, 1 page";
  fireEvent.click(shelf.getByRole("button", { name: target }));
  expect(onOpenSection).toHaveBeenCalledWith("specs");
});

it("Reader groups contributors with section links and keeps page counts in accessible names", () => {
  show("reader");
  const section = screen.getByRole("button", { name: "Open Specs, 1 page" });
  expect(section.textContent).toBe("Specs");
  expect(section.querySelector("strong svg")).toBeTruthy();
  expect(section.parentElement?.contains(screen.getByLabelText("Who writes here"))).toBe(true);
});

it("Spotlight shows a ticket, expandable contributors and a real page link", () => {
  const { onOpenDocument } = show("spotlight");
  expect(screen.getByText(/^T-1138 · .*2024$/)).toBeTruthy();
  expect(screen.queryByText("five")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "+1" }));
  expect(screen.getByText("five")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Read page" }));
  expect(onOpenDocument).toHaveBeenCalledWith({ kind: "docs", slug: "scope", title: "Release scope" });
});

it("Decision Desk features a decision even when a spec was edited later", () => {
  const { onOpenDocument } = show("desk");
  fireEvent.click(screen.getByRole("button", { name: "Read Rollout order" }));
  expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "order" }));
});

it("pairs the Horizon landscape with its library and keeps recent pages above contributors", () => {
  const { onOpenDocument } = show("horizon");
  const stacks = screen.getByRole("region", { name: "Page collections" }).querySelectorAll(".lens-nerve-stack");
  expect(stacks[0].querySelector(".lens-nerve-feature > svg.sky")).toBeTruthy();
  expect(stacks[0].lastElementChild?.classList.contains("lens-nerve-tiles")).toBe(true);
  expect(stacks[1].firstElementChild?.classList.contains("lens-nerve-recent")).toBe(true);
  expect(stacks[1].lastElementChild?.classList.contains("lens-nerve-contributors")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "View details" }));
  expect(onOpenDocument).toHaveBeenCalledWith({ kind: "docs", slug: "scope", title: "Release scope" });
});

it("uses the Deco shelf with real counts, document targets and contributor totals", () => {
  const onOpenDocument = vi.fn();
  const onOpenSection = vi.fn();
  render(<ThemeScope value={{ "data-pc-design": "deco" }}>
    <NerveShowcase layout="horizon" docs={docs} groups={groups} sections={SEEDED_SECTIONS}
      loaded failed={false} onOpenDocument={onOpenDocument} onOpenSection={onOpenSection} onCreate={vi.fn()} />
  </ThemeScope>);
  fireEvent.click(screen.getByRole("button", { name: "Open Specs, 1 page" }));
  expect(onOpenSection).toHaveBeenCalledWith("specs");
  fireEvent.click(screen.getByRole("button", { name: "Read page" }));
  expect(onOpenDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "scope" }));
  expect(screen.getByLabelText("Who writes here").textContent).toContain("one 2 pages");
});

it("keeps loading and failed showcase hero states non-interactive and only offers Create when loaded empty", () => {
  const emptyGroups = groupNerveDocsBySection([], SEEDED_SECTIONS.map(s => s.id));
  const onCreate = vi.fn();

  // Loading: non-interactive status, never invokes onCreate.
  render(
    <NerveShowcase layout="horizon" docs={[]} groups={emptyGroups} sections={SEEDED_SECTIONS}
      loaded={false} failed={false} onOpenDocument={vi.fn()} onOpenSection={vi.fn()} onCreate={onCreate} />,
  );
  expect(screen.queryByRole("button", { name: "Start a page" })).toBeNull();
  fireEvent.click(screen.getByText("Loading pages…"));
  expect(onCreate).not.toHaveBeenCalled();
  cleanup();

  // Failed: alert status, never invokes onCreate.
  render(
    <NerveShowcase layout="horizon" docs={[]} groups={emptyGroups} sections={SEEDED_SECTIONS}
      loaded={false} failed onOpenDocument={vi.fn()} onOpenSection={vi.fn()} onCreate={onCreate} />,
  );
  expect(screen.queryByRole("button", { name: "Start a page" })).toBeNull();
  fireEvent.click(screen.getByText("Pages unavailable"));
  expect(onCreate).not.toHaveBeenCalled();
  expect(screen.getByText("Could not load pages.")).toBeTruthy();
  cleanup();

  // Loaded empty: interactive Create button works.
  render(
    <NerveShowcase layout="horizon" docs={[]} groups={emptyGroups} sections={SEEDED_SECTIONS}
      loaded failed={false} onOpenDocument={vi.fn()} onOpenSection={vi.fn()} onCreate={onCreate} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Start a page" }));
  expect(onCreate).toHaveBeenCalledTimes(1);
});
