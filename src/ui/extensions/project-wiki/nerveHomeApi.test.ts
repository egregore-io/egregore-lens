import { describe, expect, it, vi } from "vitest";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import {
  ADD_SECTION_UNAVAILABLE_REASON,
  BUILT_IN_TEMPLATES,
  CREATE_UNAVAILABLE_REASON,
  SEEDED_SECTIONS,
  createNerveHomeApi,
  defaultTemplateFor,
  nervePageReadState,
  nerveOriginLabel,
  nerveStorageLabel,
  nerveTemplateLabel,
  templateOriginLabel,
  type HostProjectSection,
  type HostProjectSectionsResult,
} from "./nerveHomeApi";

function hostSection(patch: Partial<HostProjectSection> & { id: string }): HostProjectSection {
  return {
    label: patch.id,
    kind: "docs",
    template: null,
    icon: null,
    hidden: false,
    source: "project",
    created_by: "Lens",
    created_at: 1,
    page_count: 0,
    ...patch,
  };
}

const sectionsResult = (sections: HostProjectSection[]): HostProjectSectionsResult => ({ project_id: "p1", path: "/home/p1/sections.json", sections });

describe("Nerve Center home API (C-038 to C-040)", () => {
  it("falls back to A2's seven seeded sections and twelve built-in templates, with create and New section off", async () => {
    const api = createNerveHomeApi();
    const sections = await api.listSections("p1");
    expect(sections.map((section) => `${section.label}:${section.template}`)).toEqual([
      "Plans:plan", "Specs:design", "Briefs:brief", "Reports:report", "Documents:note", "Decisions:decision", "RCAs:rca",
    ]);
    expect(sections.every((section) => section.madeBy === null && section.storage.kind === "nerve-center")).toBe(true);
    const templates = await api.listTemplates("p1");
    expect(templates.map((template) => template.label)).toEqual(["Document", "Decision", "Root cause analysis", "Design review", "Install steps", "Brief", "Report", "24-hour report", "Plan", "Design", "Runbook", "Contract"]);
    expect(api.createUnavailableReason).toBe(CREATE_UNAVAILABLE_REASON);
    await expect(api.createPage({ projectId: "p1", section: "briefs", template: "brief", title: "x" })).rejects.toThrow(CREATE_UNAVAILABLE_REASON);
    expect(api.addSectionUnavailableReason).toBe(ADD_SECTION_UNAVAILABLE_REASON);
    await expect(api.addSection("p1", { label: "Notes", template: null })).rejects.toThrow(ADD_SECTION_UNAVAILABLE_REASON);
    expect(await api.listReadPages("p1")).toBeNull();
  });

  it("maps A2's sections: hidden ones left out, seeded ones ship with Lens, a project's own names who made it", async () => {
    const api = createNerveHomeApi({
      readProjectSections: async () =>
        sectionsResult([
          hostSection({ id: "briefs", label: "Briefs", template: "brief", icon: "bookOpen", source: "seeded" }),
          hostSection({ id: "runbooks", label: "Runbooks", hidden: true, source: "seeded" }),
          hostSection({ id: "research", label: "Research", template: null, created_by: "Planner" }),
        ]),
    });
    expect(await api.listSections("p1")).toEqual([
      { id: "briefs", label: "Briefs", template: "brief", madeBy: null, storage: { kind: "nerve-center" }, icon: "bookOpen" },
      { id: "research", label: "Research", template: null, madeBy: "Planner", storage: { kind: "nerve-center" }, icon: null },
    ]);
    expect(await createNerveHomeApi({ readProjectSections: async () => sectionsResult([]) }).listSections("p1")).toBe(SEEDED_SECTIONS);
    expect(await createNerveHomeApi({ readProjectSections: async () => { throw new Error("offline"); } }).listSections("p1")).toBe(SEEDED_SECTIONS);
  });

  it("maps A2's templates and falls back when the call fails", async () => {
    const api = createNerveHomeApi({
      listProjectPageTemplates: async () => ({
        project_id: "p1",
        templates: [
          { id: "brief", label: "Brief", description: "d", icon: "bookOpen", section: "briefs", plugins: [], source: "built_in", path: "/t/brief.md" },
          { id: "weekly", label: "Weekly", description: "w", icon: null, section: null, plugins: [], source: "project", path: "/h/templates/weekly.md" },
        ],
      }),
    });
    expect(await api.listTemplates("p1")).toEqual([
      { id: "brief", label: "Brief", description: "d", section: "briefs", origin: "built_in" },
      { id: "weekly", label: "Weekly", description: "w", section: null, origin: "project" },
    ]);
    expect(await createNerveHomeApi({ listProjectPageTemplates: async () => { throw new Error("x"); } }).listTemplates("p1")).toBe(BUILT_IN_TEMPLATES);
  });

  it("creates through A2, passing the template only when it differs from the section's own", async () => {
    const page = { slug: "q2", path: "/home/p1/docs/q2.md", kind: "docs", title: "Q2" } as ProjectDocSummary;
    const createProjectPage = vi.fn(async () => ({ project_id: "p1", section: "briefs", template: "brief", page }));
    const api = createNerveHomeApi({
      createProjectPage,
      readProjectSections: async () => sectionsResult([hostSection({ id: "briefs", template: "brief", source: "seeded" })]),
    });
    expect(api.createUnavailableReason).toBeNull();
    expect(await api.createPage({ projectId: "p1", section: "briefs", template: "brief", title: "Q2" })).toEqual({
      slug: "q2", path: "/home/p1/docs/q2.md", kind: "docs", title: "Q2",
    });
    expect(createProjectPage).toHaveBeenLastCalledWith({ projectId: "p1", section: "briefs", title: "Q2" });
    await api.createPage({ projectId: "p1", section: "briefs", template: "close-brief", title: "Q2" });
    expect(createProjectPage).toHaveBeenLastCalledWith({ projectId: "p1", section: "briefs", title: "Q2", template: "close-brief" });
    await api.createPage({ projectId: "p1", section: "briefs", template: null, title: "Q2" });
    expect(createProjectPage).toHaveBeenLastCalledWith({ projectId: "p1", section: "briefs", title: "Q2" });
  });

  it("passes a brief's starter fields, leaving out the empty ones", async () => {
    const page = { slug: "q2", path: "/home/p1/docs/q2.md", kind: "docs", title: "Q2" } as ProjectDocSummary;
    const createProjectPage = vi.fn(async () => ({ project_id: "p1", section: "briefs", template: "brief", page }));
    const api = createNerveHomeApi({ createProjectPage });
    await api.createPage({ projectId: "p1", section: "briefs", template: null, title: "Q2", fields: { ticket: " T-526 ", bottom_line: "  " } });
    expect(createProjectPage).toHaveBeenLastCalledWith({ projectId: "p1", section: "briefs", title: "Q2", fields: { ticket: "T-526" } });
    await api.createPage({ projectId: "p1", section: "briefs", template: null, title: "Q2", fields: { ticket: "", bottom_line: "" } });
    expect(createProjectPage).toHaveBeenLastCalledWith({ projectId: "p1", section: "briefs", title: "Q2" });
  });

  it("adds a section through A2 and reads receipts as read or changed", async () => {
    const addProjectSection = vi.fn(async () => sectionsResult([hostSection({ id: "notes", label: "Notes", created_by: "Lens", source: "project" })]));
    const api = createNerveHomeApi({
      addProjectSection,
      listProjectPageReads: async () => ({
        project_id: "p1",
        reads: [
          { path: "/a.md", read_at: 1, read_sha256: "x", changed_since_read: false },
          { path: "/b.md", read_at: 1, read_sha256: "y", changed_since_read: true },
        ],
      }),
    });
    expect(api.addSectionUnavailableReason).toBeNull();
    expect((await api.addSection("p1", { label: "Notes", template: null })).map((section) => section.label)).toEqual(["Notes"]);
    expect(addProjectSection).toHaveBeenCalledWith("p1", { label: "Notes", template: null });
    expect(await api.listReadPages("p1")).toEqual([
      { path: "/a.md", changedSinceRead: false, readSha256: "x" },
      { path: "/b.md", changedSinceRead: true, readSha256: "y" },
    ]);
  });

  it("starts a section's New on its own template", () => {
    expect(defaultTemplateFor("specs", SEEDED_SECTIONS, BUILT_IN_TEMPLATES)).toBe("design");
    expect(defaultTemplateFor("reports", SEEDED_SECTIONS, BUILT_IN_TEMPLATES)).toBe("report");
    expect(defaultTemplateFor("unknown", SEEDED_SECTIONS, BUILT_IN_TEMPLATES)).toBe("note");
    expect(defaultTemplateFor(null, SEEDED_SECTIONS, BUILT_IN_TEMPLATES)).toBe("note");
  });

  it("words origin, storage and template names plainly, with no paths", () => {
    expect(nerveOriginLabel(null)).toBe("ships with Lens");
    expect(nerveOriginLabel("scribe")).toBe("made by scribe");
    expect(templateOriginLabel("project")).toBe("made for this project");
    expect(nerveStorageLabel({ kind: "nerve-center" })).toBe("kept in the Nerve Center");
    expect(nerveStorageLabel({ kind: "repo", repo: "egregore-lens" })).toBe("kept in egregore-lens");
    expect(nerveTemplateLabel(BUILT_IN_TEMPLATES, "report")).toBe("Report");
    expect(nerveTemplateLabel(BUILT_IN_TEMPLATES, "report-24h")).toBe("24-hour report");
    expect(nerveTemplateLabel(BUILT_IN_TEMPLATES, "weekly_review")).toBe("Weekly review");
    expect(nerveTemplateLabel(BUILT_IN_TEMPLATES, null)).toBe("Blank page");
  });
});

describe("nervePageReadState (C-043: read belongs to a revision)", () => {
  it("is new without a receipt, read for the bytes that were read, changed for any other bytes", () => {
    const receipt = { path: "/a.md", changedSinceRead: false, readSha256: "x" };
    expect(nervePageReadState(undefined, "x")).toBe("new");
    expect(nervePageReadState(receipt, "x")).toBe("read");
    expect(nervePageReadState(receipt, "y")).toBe("changed");
    expect(nervePageReadState({ ...receipt, changedSinceRead: true }, "x")).toBe("changed");
    expect(nervePageReadState(receipt)).toBe("read");
  });
});
