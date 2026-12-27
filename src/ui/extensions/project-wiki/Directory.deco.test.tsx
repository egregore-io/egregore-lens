// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { publishTicketOwnerNames } from "@/lib/ticketOwnerNamesCache";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { SEEDED_SECTIONS, type NervePageReadState } from "./nerveHomeApi";
import { Directory } from "./Directory";

afterEach(() => {
  cleanup();
  publishTicketOwnerNames("__nexus_fleet__", []);
});

const PLANS_SECTION = SEEDED_SECTIONS.find((sec) => sec.id === "plans")!;

const OLDER_PLAN: ProjectDocSummary = {
  project_id: "proj-1",
  kind: "plans",
  section: "plans",
  slug: "older-plan",
  title: "Older plan",
  status: "draft",
  importance: "normal",
  updated_at: Date.parse("2025-05-01T10:00:00Z"),
  path: "/plans/older-plan.md",
  wikilinks: [],
  metadata: {},
  word_count: 690,
  checklist_done: 2,
  checklist_total: 7,
  owner: "scout",
};

const NEWER_PLAN: ProjectDocSummary = {
  project_id: "proj-1",
  kind: "plans",
  section: "plans",
  slug: "newer-plan",
  title: "Newer plan",
  status: "draft",
  importance: "normal",
  updated_at: Date.parse("2025-05-05T10:00:00Z"),
  path: "/plans/newer-plan.md",
  wikilinks: [],
  metadata: {},
  word_count: 460,
  checklist_done: 0,
  checklist_total: 5,
};

describe("Obsidian Deco section page", () => {
  it("renders Deco vector art, Newest first default, New plan action, reading time/progress, unread dot, and no placeholder columns", () => {
    publishTicketOwnerNames("__nexus_fleet__", [
      { id: "a_s_33333333333333333333333333333333", label: "Scout" },
    ]);
    const onNew = vi.fn();
    const readPages = new Map<string, NervePageReadState>([
      [NEWER_PLAN.path, "new"],
      [OLDER_PLAN.path, "read"],
    ]);
    const { container } = render(
      <ThemeScope value={{ "data-pc-design": "deco" }}>
        <Directory
          projectId="proj-1"
          projectName="Workspace"
          section={PLANS_SECTION}
          sections={SEEDED_SECTIONS}
          docs={[OLDER_PLAN, NEWER_PLAN]}
          visit={null}
          readPages={readPages}
          newLabel="New plan"
          onNew={onNew}
          onHome={vi.fn()}
          onSection={vi.fn()}
          onRead={vi.fn()}
          failed={false}
          onRefresh={vi.fn()}
        />
      </ThemeScope>,
    );

    expect(container.querySelector(".nd-deco-banner-art")).toBeTruthy();
    expect(container.querySelector(".lens-nerve-art")).toBeNull();
    expect(container.querySelector(".nd-columns")).toBeNull();

    const sortSelect = screen.getByLabelText("Sort pages") as HTMLSelectElement;
    expect(sortSelect.value).toBe("Newest first");

    const rows = within(screen.getByRole("list", { name: "Plans pages" })).getAllByRole("button");
    expect(rows[0].textContent).toContain("Newer plan");
    expect(rows[0].textContent).toContain("Plan, 2 min, 0 of 5 done");
    expect(rows[0].querySelector(".nd-deco-dot.is-on")).toBeTruthy();
    expect(rows[0].textContent).not.toContain("Author unlisted");
    expect(rows[0].textContent).not.toContain("—");

    expect(rows[1].textContent).toContain("Older plan");
    expect(rows[1].textContent).toContain("Plan, 3 min, 2 of 7 done");
    expect(rows[1].textContent).toContain("Scout");
    expect(rows[1].querySelector(".nd-deco-dot.is-on")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "New plan" }));
    expect(onNew).toHaveBeenCalledTimes(1);
  });

  it("keeps the classic directory table, wave art, and Index order outside Deco", () => {
    const { container } = render(
      <ThemeScope value={{ "data-pc-design": "starlight" }}>
        <Directory
          projectId="proj-1"
          projectName="Workspace"
          section={PLANS_SECTION}
          sections={SEEDED_SECTIONS}
          docs={[OLDER_PLAN, NEWER_PLAN]}
          visit={null}
          readPages={null}
          newLabel="New plan"
          onNew={vi.fn()}
          onHome={vi.fn()}
          onSection={vi.fn()}
          onRead={vi.fn()}
          failed={false}
          onRefresh={vi.fn()}
        />
      </ThemeScope>,
    );

    expect(container.querySelector(".lens-nerve-art")).toBeTruthy();
    expect(container.querySelector(".nd-deco-banner-art")).toBeNull();
    expect(container.querySelector(".nd-columns")).toBeTruthy();
    expect((screen.getByLabelText("Sort pages") as HTMLSelectElement).value).toBe("Index order");
    expect(within(screen.getByRole("list", { name: "Plans pages" })).getByText("Author unlisted")).toBeTruthy();
  });
});
