// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersistedActionItem, ProjectMeta } from "@/runtime/types/projects";
import type { MockupCatalogEntry } from "./mockupDiscovery";
import { MockupsListView } from "./MockupsListView";

afterEach(() => {
  cleanup();
});

const projects: ProjectMeta[] = [
  { id: "p1", name: "Lens Core", created_at: 1, updated_at: 1, session_count: 1 },
  { id: "p2", name: "Nexus", created_at: 2, updated_at: 2, session_count: 0 },
];

const entries: MockupCatalogEntry[] = [
  {
    id: "/work/repo/mockups/notify.html",
    name: "notify",
    path: "/work/repo/mockups/notify.html",
    folder: "mockups",
    relativePath: "mockups/notify.html",
    versionLabel: "v2",
    versionCount: 2,
    siblingPaths: ["/work/repo/mockups/notify-v1.html", "/work/repo/mockups/notify.html"],
    ticket: { id: "t1", ref: "T-1040", title: "Notify" } as unknown as PersistedActionItem,
    approval: null,
    state: "in-review",
  },
  {
    id: "/work/repo/mockups/billing.html",
    name: "billing",
    path: "/work/repo/mockups/billing.html",
    folder: "mockups",
    relativePath: "mockups/billing.html",
    versionLabel: "v1b",
    versionCount: 2,
    siblingPaths: ["/work/repo/mockups/billing-v1a.html", "/work/repo/mockups/billing.html"],
    ticket: { id: "t2", ref: "T-1041", title: "Billing" } as unknown as PersistedActionItem,
    approval: { path: "/work/repo/mockups/billing.html", version: "v1b", hash: "h", approvedAt: "2026-12-06" },
    state: "approved",
  },
  {
    id: "/work/repo/mockups/login-v2.html",
    name: "login",
    path: "/work/repo/mockups/login-v2.html",
    folder: "mockups",
    relativePath: "mockups/login-v2.html",
    versionLabel: "v2",
    versionCount: 2,
    siblingPaths: ["/work/repo/mockups/login-v1.html", "/work/repo/mockups/login-v2.html"],
    ticket: null,
    approval: { path: "/work/repo/mockups/login-v1.html", version: "v1", hash: "h", approvedAt: "2026-12-05" },
    state: "superseded",
  },
];

describe("MockupsListView", () => {
  it("renders state filter tabs with counts, filters cards, and opens clicked mock-up", () => {
    const onOpenMockup = vi.fn();
    const { container } = render(
      <MockupsListView
        currentPath="/work/repo/mockups/notify.html"
        entries={entries}
        error=""
        loading={false}
        onOpenMockup={onOpenMockup}
        onSelectProject={vi.fn()}
        projects={projects}
        selectedProjectId="p1"
      />,
    );

    expect(screen.getByRole("tab", { name: /^All/ }).textContent).toContain("3");
    expect(screen.getByRole("tab", { name: /^In review/ }).textContent).toContain("1");
    expect(screen.getByRole("tab", { name: /^Approved/ }).textContent).toContain("1");
    expect(screen.getByRole("tab", { name: /^Superseded/ }).textContent).toContain("1");

    fireEvent.click(screen.getByRole("tab", { name: /^Approved/ }));
    expect(screen.queryByText("notify")).toBeNull();
    expect(screen.getByText("billing")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: /^All/ }));
    fireEvent.click(screen.getByRole("button", { name: /notify/i }));
    expect(onOpenMockup).toHaveBeenCalledWith(entries[0]);
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("renders a project selector when multiple projects exist and calls onSelectProject", () => {
    const onSelectProject = vi.fn();
    render(
      <MockupsListView
        entries={entries}
        error=""
        loading={false}
        onOpenMockup={vi.fn()}
        onSelectProject={onSelectProject}
        projects={projects}
        selectedProjectId="p1"
      />,
    );

    const select = screen.getByLabelText("Project") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "p2" } });
    expect(onSelectProject).toHaveBeenCalledWith("p2");
  });
});
