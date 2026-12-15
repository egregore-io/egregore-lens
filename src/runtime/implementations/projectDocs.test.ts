import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({ command, args }));
  return {
    hasBackendBridge: vi.fn(() => true),
    hasElectronBridge: vi.fn(() => false),
    isTauriRuntime: vi.fn(() => false),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import {
  PROJECT_PAGE_REFUSALS,
  ProjectPageRefusedError,
  addProjectSection,
  createProjectPage,
  listProjectPageReads,
  listProjectPageTemplates,
  readProjectPageReview,
  approveProjectPage,
  markProjectPageRead,
  projectPageReadState,
  projectPageRefusalOf,
  readProjectDecisionBacklinks,
  readProjectSections,
  searchProjectDocs,
  updateProjectSection,
} from "./projectDocs";
import { writeProjectDoc } from "./tauriDomains";
import { createTauriPythonRuntime } from "./tauriPythonRuntime";

const calls = () => vi.mocked(invokeBackend).mock.calls.map(([command, args]) => [command, args]);

it("pins review and confirmation to the same saved bytes without passing caller identity", async () => {
  vi.clearAllMocks();
  const page = { project_id: "p1", kind: "plans", slug: "pilot", sha256: "a".repeat(64) };
  const input = { ...page, approved_by: "ignored", confirmed: true as const };
  await readProjectPageReview(input);
  await approveProjectPage(input);
  expect(calls()).toEqual([
    ["projects.project_page_review", page],
    ["projects.project_page_approve", { ...page, confirmed: true }],
  ]);
});

describe("Nerve Center pages runtime (iteration 6)", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("sends each page call on its projects wire with snake_case args", async () => {
    await searchProjectDocs("p1", "gateway", { limit: 5 });
    await searchProjectDocs("p1", "gateway");
    await readProjectSections("p1");
    await addProjectSection("p1", { label: "Field notes", template: "brief", createdBy: "Owner" });
    await listProjectPageTemplates("p1");
    await listProjectPageReads("p1");
    await markProjectPageRead("p1", "/home/p1/docs/a.md");
    await markProjectPageRead("p1", "/home/p1/docs/a.md", false);
    await readProjectDecisionBacklinks("p1");

    expect(calls()).toEqual([
      ["projects.project_docs_search", { project_id: "p1", query: "gateway", limit: 5 }],
      ["projects.project_docs_search", { project_id: "p1", query: "gateway", limit: 20 }],
      ["projects.project_sections_read", { project_id: "p1" }],
      [
        "projects.project_section_add",
        { project_id: "p1", label: "Field notes", template: "brief", icon: null, created_by: "Owner" },
      ],
      ["projects.project_page_templates", { project_id: "p1" }],
      ["projects.project_page_reads", { project_id: "p1" }],
      ["projects.project_page_mark_read", { project_id: "p1", path: "/home/p1/docs/a.md", read: true }],
      ["projects.project_page_mark_read", { project_id: "p1", path: "/home/p1/docs/a.md", read: false }],
      ["projects.project_decision_backlinks", { project_id: "p1" }],
    ]);
  });

  it("updates a section: a null template clears it, a left-out one keeps it", async () => {
    await updateProjectSection("p1", "specs", { hidden: true });
    await updateProjectSection("p1", "notes", { label: "Notes", template: null });
    await updateProjectSection("p1", "notes", { template: "plan" });

    expect(calls()).toEqual([
      [
        "projects.project_section_update",
        { project_id: "p1", section_id: "specs", label: null, hidden: true, template: null, clear_template: false, icon: null },
      ],
      [
        "projects.project_section_update",
        { project_id: "p1", section_id: "notes", label: "Notes", hidden: null, template: null, clear_template: true, icon: null },
      ],
      [
        "projects.project_section_update",
        { project_id: "p1", section_id: "notes", label: null, hidden: null, template: "plan", clear_template: false, icon: null },
      ],
    ]);
  });

  it("creates a page: no template means the section's, an empty one a blank page", async () => {
    await createProjectPage({ projectId: "p1", section: "briefs", title: "Weekly" });
    await createProjectPage({ projectId: "p1", section: "plans", title: "Loose ends", template: "", createdBy: "Owner" });

    expect(calls()).toEqual([
      [
        "projects.project_page_create",
        { project_id: "p1", section: "briefs", title: "Weekly", template: null, created_by: null, session_id: null, profile_id: null },
      ],
      [
        "projects.project_page_create",
        { project_id: "p1", section: "plans", title: "Loose ends", template: "", created_by: "Owner", session_id: null, profile_id: null },
      ],
    ]);
  });

  it("sends a page's starter fields, leaving out the empty ones", async () => {
    await createProjectPage({ projectId: "p1", section: "briefs", title: "Q2", fields: { ticket: "T-526", bottom_line: " " } });
    expect(calls()).toEqual([
      [
        "projects.project_page_create",
        {
          project_id: "p1",
          section: "briefs",
          title: "Q2",
          template: null,
          created_by: null,
          session_id: null,
          profile_id: null,
          fields: { ticket: "T-526" },
        },
      ],
    ]);
  });

  it("sends the read base with a guarded write", async () => {
    await writeProjectDoc("p1", "docs", "page", "# Page\n", { expected_sha256: "abc" });
    await writeProjectDoc("p1", "docs", "page", "# Page\n");

    expect(calls().map(([, args]) => (args as Record<string, unknown>).expected_sha256)).toEqual(["abc", null]);
  });

  it("turns a changed-page refusal into a typed error with the current hash", async () => {
    vi.mocked(invokeBackend).mockRejectedValueOnce(
      new Error(
        "projects.project_doc_write: [lens:page_changed current=feed01] This page changed since you opened it, so your changes were not saved.",
      ),
    );
    const failure = await writeProjectDoc("p1", "docs", "page", "x", { expected_sha256: "abc" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProjectPageRefusedError);
    expect(failure.code).toBe("page_changed");
    expect(failure.currentSha256).toBe("feed01");
    expect(failure.message).toBe("This page changed since you opened it, so your changes were not saved.");
  });

  it("types refusals from every page call and passes other errors through", async () => {
    vi.mocked(invokeBackend).mockRejectedValueOnce(
      new Error("projects.project_page_create: [lens:unknown_section section=gone] That section no longer exists."),
    );
    const refused = await createProjectPage({ projectId: "p1", section: "gone", title: "X" }).catch((e) => e);
    expect(refused).toBeInstanceOf(ProjectPageRefusedError);
    expect(refused.code).toBe("unknown_section");
    expect(refused.detail).toEqual({ section: "gone" });

    const plain = new Error("projects.project_sections_read: project not found: p1");
    vi.mocked(invokeBackend).mockRejectedValueOnce(plain);
    await expect(readProjectSections("p1")).rejects.toBe(plain);
  });

  it("does not read an unknown code as a refusal", () => {
    expect(projectPageRefusalOf(new Error("[lens:something_else] no"))).toBeNull();
    expect(projectPageRefusalOf("[lens:empty_title] Give the page a title.")?.code).toBe("empty_title");
    expect(projectPageRefusalOf(null)).toBeNull();
  });

  it("names exactly the refusal codes of the Python schema", () => {
    const schema = readFileSync(
      path.resolve(__dirname, "../../../src-tauri/src-python/lens/schemas/projects.py"),
      "utf8",
    );
    const literal = schema.match(/ProjectPageRefusalCode = Literal\[([\s\S]*?)\]/);
    expect(literal).not.toBeNull();
    const python = [...literal![1]!.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]).sort();
    expect([...PROJECT_PAGE_REFUSALS].sort()).toEqual(python);
  });

  it("reads a page as new, changed or read", () => {
    const reads = [
      { path: "/a.md", read_sha256: "1", changed_since_read: false },
      { path: "/b.md", read_sha256: "1", changed_since_read: true },
    ];
    expect(projectPageReadState({ path: "/a.md", sha256: "1" }, reads)).toBe("read");
    expect(projectPageReadState({ path: "/a.md", sha256: "2" }, reads)).toBe("changed");
    expect(projectPageReadState({ path: "/b.md", sha256: "1" }, reads)).toBe("changed");
    expect(projectPageReadState({ path: "/c.md", sha256: "1" }, reads)).toBe("new");
  });

  it("passes project evidence, release and revision through the native review port", async () => {
    const projects = createTauriPythonRuntime().projects;
    const scope = { project_id: "p1", release: "2", feature: "Identity" };
    const review = {
      ...scope, candidate_id: "a".repeat(64), expected_revision: "b".repeat(64),
      action: "merge", merge_into: "c".repeat(64), confirmed: true,
    } as const;
    await projects.readPageCoverage(scope);
    await projects.readProjectKnowledge(scope);
    await projects.reviewProjectKnowledge(review);
    expect(calls()).toEqual([
      ["projects.project_page_coverage", scope],
      ["projects.project_knowledge", scope],
      ["projects.project_knowledge_review", review],
    ]);
  });

  it("exposes every page call on the projects runtime", () => {
    const projects = createTauriPythonRuntime().projects;
    expect(projects.searchDocs).toBe(searchProjectDocs);
    expect(projects.readSections).toBe(readProjectSections);
    expect(projects.addSection).toBe(addProjectSection);
    expect(projects.updateSection).toBe(updateProjectSection);
    expect(projects.listPageTemplates).toBe(listProjectPageTemplates);
    expect(projects.createPage).toBe(createProjectPage);
    expect(projects.listPageReads).toBe(listProjectPageReads);
    expect(projects.markPageRead).toBe(markProjectPageRead);
    expect(projects.decisionBacklinks).toBe(readProjectDecisionBacklinks);
  });
});
