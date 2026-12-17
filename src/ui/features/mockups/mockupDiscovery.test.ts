import { describe, expect, it } from "vitest";
import type { FileTreeNode } from "@/lib/types";
import type { PersistedActionItem, ProjectResource } from "@/runtime/types/projects";
import {
  buildProjectMockupCatalog,
  collectMockupFilesFromTree,
  filterMockupCatalog,
  isProjectWorkspaceResource,
} from "./mockupDiscovery";

function resource(overrides: Partial<ProjectResource>): ProjectResource {
  return {
    id: "res-1",
    project_id: "proj-1",
    kind: "repo",
    label: "repo",
    uri: "",
    path: "/work/repo",
    role: "primary",
    trust_level: "trusted",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    ...overrides,
  };
}

function ticket(overrides: Partial<PersistedActionItem>): PersistedActionItem {
  return {
    id: "uuid-1",
    ref: "T-100",
    title: "Ticket",
    egregoreProjectId: "proj-1",
    updatedAt: 1,
    metadata: {},
    ...overrides,
  } as unknown as PersistedActionItem;
}

describe("isProjectWorkspaceResource", () => {
  it("accepts repo and folder resources and rejects internal or empty resources", () => {
    expect(isProjectWorkspaceResource(resource({ kind: "repo", path: "/work/repo" }))).toBe(true);
    expect(isProjectWorkspaceResource(resource({ kind: "folder", path: "/work/docs" }))).toBe(true);
    expect(isProjectWorkspaceResource(resource({ kind: "url", path: "/work/repo" }))).toBe(false);
    expect(isProjectWorkspaceResource(resource({ role: "internal" }))).toBe(false);
    expect(isProjectWorkspaceResource(resource({ role: "session_internal" }))).toBe(false);
    expect(isProjectWorkspaceResource(resource({ metadata: { lens_internal: true } }))).toBe(false);
    expect(isProjectWorkspaceResource(resource({ path: "  " }))).toBe(false);
    expect(isProjectWorkspaceResource(resource({ path: null }))).toBe(false);
  });
});

describe("collectMockupFilesFromTree", () => {
  it("lists a design run once, by its manifest, and never its board files (6.2)", () => {
    const file = (dir: string, name: string) => ({ name, path: `${dir}/${name}`, is_dir: false });
    const run = "/w/nexus-redesign-mockups";
    const root = { name: "w", path: "/w", is_dir: true, children: [
      { name: "nexus-redesign-mockups", path: run, is_dir: true, children: [
        file(run, "design-run.json"),
        { name: "revisions", path: `${run}/revisions`, is_dir: true, children: [
          { name: "c3", path: `${run}/revisions/c3`, is_dir: true, children: [file(`${run}/revisions/c3`, "agents.html")] },
        ] },
      ] },
      { name: "old-mockups", path: "/w/old-mockups", is_dir: true, children: [file("/w/old-mockups", "home-v1.html")] },
    ] };
    // T-1743: a plain folder is listed once too, by its folder's (unwritten) manifest path.
    expect(collectMockupFilesFromTree(root)).toEqual([`${run}/design-run.json`, "/w/old-mockups/design-run.json"]);
    // C47 R6 rollback: with the run reader off, its boards are ordinary mock-ups again.
    expect(collectMockupFilesFromTree(root, { runs: false })).toEqual([`${run}/revisions/c3/agents.html`, "/w/old-mockups/home-v1.html"]);
    expect(buildProjectMockupCatalog({ files: [`${run}/design-run.json`], tickets: [] })[0]!.name).toBe("nexus-redesign-mockups");
    const hash = "a".repeat(64);
    const ticket = { id: "t", ref: "T-1", egregoreProjectId: "p", updatedAt: 1, boardLinks: [{
      id: "l", fromId: "t", kind: "documented_by", toType: "document", state: "active", createdAt: 1, updatedAt: 1,
      toRef: `${run}/.design-run/approvals/c3-${hash.slice(0, 16)}.json`, toVersion: "C3",
      metadata: { docType: "mockup", approved: true, sourceHash: hash },
    }] } as unknown as PersistedActionItem;
    const [entry] = buildProjectMockupCatalog({ files: [`${run}/design-run.json`], tickets: [ticket] });
    expect(entry).toMatchObject({ state: "approved", ticket, runApprovals: [{ root: run, revision: "c3", hash }] });
  });
  it("discovers mockups/, <topic>-mockups/, and .mockup-owner folders while skipping build/vendor dirs", () => {
    const root: FileTreeNode = {
      name: "repo",
      path: "/work/repo",
      is_dir: true,
      children: [
        {
          name: "mockups",
          path: "/work/repo/mockups",
          is_dir: true,
          children: [
            { name: "home.html", path: "/work/repo/mockups/home.html", is_dir: false },
            { name: "notes.md", path: "/work/repo/mockups/notes.md", is_dir: false },
          ],
        },
        {
          name: "auth-mockups",
          path: "/work/repo/auth-mockups",
          is_dir: true,
          children: [{ name: "login.htm", path: "/work/repo/auth-mockups/login.htm", is_dir: false }],
        },
        {
          name: "custom",
          path: "/work/repo/custom",
          is_dir: true,
          children: [
            { name: ".mockup-owner", path: "/work/repo/custom/.mockup-owner", is_dir: false },
            { name: "owned.html", path: "/work/repo/custom/owned.html", is_dir: false },
          ],
        },
        {
          name: "docs",
          path: "/work/repo/docs",
          is_dir: true,
          children: [{ name: "index.html", path: "/work/repo/docs/index.html", is_dir: false }],
        },
        {
          name: "node_modules",
          path: "/work/repo/node_modules",
          is_dir: true,
          children: [
            {
              name: "mockups",
              path: "/work/repo/node_modules/mockups",
              is_dir: true,
              children: [{ name: "ignored.html", path: "/work/repo/node_modules/mockups/ignored.html", is_dir: false }],
            },
          ],
        },
      ],
    };

    expect(collectMockupFilesFromTree(root, { runs: false })).toEqual([
      "/work/repo/mockups/home.html",
      "/work/repo/auth-mockups/login.htm",
      "/work/repo/custom/owned.html",
    ]);
    // T-1743: with the Mock-ups design on, each folder is one entry (its pages open as its boards).
    expect(collectMockupFilesFromTree(root)).toEqual([
      "/work/repo/mockups/design-run.json",
      "/work/repo/auth-mockups/design-run.json",
      "/work/repo/custom/design-run.json",
    ]);
  });

  it("lists a folder of versions once, not each page, and keeps its ticket and approval", () => {
    const dir = "/w/peek-mockups";
    const file = (name: string) => ({ name, path: `${dir}/${name}`, is_dir: false });
    const root: FileTreeNode = { name: "w", path: "/w", is_dir: true, children: [
      { name: "peek-mockups", path: dir, is_dir: true, children: [
        file("index.html"), file("peek-v1.html"), file("peek-v2.html"), file("peek-v2-edit-1.html"), file("notes.md"),
        { name: "phone-mockups", path: `${dir}/phone-mockups`, is_dir: true, children: [
          { name: "a.html", path: `${dir}/phone-mockups/a.html`, is_dir: false }] },
      ] },
    ] };
    const files = collectMockupFilesFromTree(root);
    expect(files).toEqual([`${dir}/design-run.json`, `${dir}/phone-mockups/design-run.json`]);
    const ticket = { id: "t", ref: "T-9", egregoreProjectId: "p", updatedAt: 1, boardLinks: [{
      id: "l", fromId: "t", kind: "documented_by", toType: "document", state: "active", createdAt: 1, updatedAt: 1,
      toRef: `${dir}/peek-v2.html`, toVersion: "v2", metadata: { docType: "mockup", approved: true, sourceHash: "h" },
    }] } as unknown as PersistedActionItem;
    const catalog = buildProjectMockupCatalog({ files, tickets: [ticket] });
    // The ticket's page is not listed again on its own.
    expect(catalog.map((e) => e.name).sort()).toEqual(["peek-mockups", "phone-mockups"]);
    expect(catalog.find((e) => e.name === "peek-mockups")).toMatchObject({ ticket, state: "approved", approval: { path: `${dir}/peek-v2.html`, version: "v2" } });
  });
});

describe("buildProjectMockupCatalog", () => {
  it("groups sibling -vN files to latest version, includes ticket-linked HTML, derives states, and avoids URLs/hosts/ports", () => {
    const entries = buildProjectMockupCatalog({
      rootPaths: ["/work/repo"],
      files: [
        "/work/repo/mockups/notify-v1a.html",
        "/work/repo/mockups/notify-v1b.html",
        "/work/repo/mockups/alpha-v1.html",
        "/work/repo/mockups/alpha-v2.html",
        "/work/repo/mockups/zebra.html",
      ],
      tickets: [
        ticket({
          id: "t-1",
          ref: "T-101",
          title: "Notify approval",
          metadata: {
            mockup_approved_path: "/work/repo/mockups/notify-v1b.html",
            mockup_approved_version: "v1b",
          },
        }),
        ticket({
          id: "t-2",
          ref: "T-102",
          title: "Alpha superseded",
          metadata: {
            mockup_approved_path: "/work/repo/mockups/alpha-v1.html",
            mockup_approved_version: "v1",
          },
        }),
        ticket({
          id: "t-3",
          ref: "T-103",
          title: "Standalone ticket mockup",
          metadata: {
            mockup_path: "/work/repo/scratch/landing.html",
          },
        }),
      ],
    });

    expect(
      entries.map((e) => ({
        name: e.name,
        path: e.path,
        relativePath: e.relativePath,
        versionLabel: e.versionLabel,
        versionCount: e.versionCount,
        state: e.state,
        ticketRef: e.ticket?.ref ?? null,
      })),
    ).toEqual([
      {
        name: "landing",
        path: "/work/repo/scratch/landing.html",
        relativePath: "scratch/landing.html",
        versionLabel: "v1",
        versionCount: 1,
        state: "in-review",
        ticketRef: "T-103",
      },
      {
        name: "zebra",
        path: "/work/repo/mockups/zebra.html",
        relativePath: "mockups/zebra.html",
        versionLabel: "v1",
        versionCount: 1,
        state: "in-review",
        ticketRef: null,
      },
      {
        name: "notify",
        path: "/work/repo/mockups/notify-v1b.html",
        relativePath: "mockups/notify-v1b.html",
        versionLabel: "v1b",
        versionCount: 2,
        state: "approved",
        ticketRef: "T-101",
      },
      {
        name: "alpha",
        path: "/work/repo/mockups/alpha-v2.html",
        relativePath: "mockups/alpha-v2.html",
        versionLabel: "v2",
        versionCount: 2,
        state: "superseded",
        ticketRef: "T-102",
      },
    ]);

    expect(JSON.stringify(entries)).not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("keeps a single non-sibling file approved at a stored version (e.g. v2) as approved", () => {
    const entries = buildProjectMockupCatalog({
      rootPaths: ["/work/repo"],
      files: ["/work/repo/mockups/settings.html"],
      tickets: [
        ticket({
          id: "t-4",
          ref: "T-104",
          title: "Settings stored v2 approval",
          metadata: {
            mockup_approved_path: "/work/repo/mockups/settings.html",
            mockup_approved_version: "v2",
          },
        }),
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: "settings",
      versionLabel: "v2",
      versionCount: 1,
      state: "approved",
    });
  });
});

describe("filterMockupCatalog", () => {
  it("filters by name, relative path, ticket ref, and ticket title", () => {
    const entries = buildProjectMockupCatalog({
      rootPaths: ["/work/repo"],
      files: ["/work/repo/mockups/notify.html", "/work/repo/auth-mockups/login.html"],
      tickets: [
        ticket({
          id: "t-1",
          ref: "T-420",
          title: "Quiet hours settings",
          metadata: { mockup_path: "/work/repo/mockups/notify.html" },
        }),
      ],
    });

    expect(filterMockupCatalog(entries, "")).toHaveLength(2);
    expect(filterMockupCatalog(entries, "t-420").map((e) => e.name)).toEqual(["notify"]);
    expect(filterMockupCatalog(entries, "quiet").map((e) => e.name)).toEqual(["notify"]);
    expect(filterMockupCatalog(entries, "auth-mockups").map((e) => e.name)).toEqual(["login"]);
  });
});

it("binds discovery to active, versioned Board links and never resurrects a removed approval from metadata", () => {
  const path = "/work/repo/mockups/notify.html";
  const link = { id:"l", fromId:"uuid-1", kind:"documented_by", toType:"document", toRef:path,
    toVersion:"v2", state:"active", metadata:{docType:"mockup", approved:true, sourceHash:"source"}, createdAt:1, updatedAt:1 };
  const catalog = (boardLinks: typeof link[]) => buildProjectMockupCatalog({ files:[], tickets:[ticket({
    boardLinks, metadata:{mockup_approved_path:path, mockup_approved_version:"v2"},
  })] });
  expect(catalog([link])[0]).toMatchObject({ state:"approved", approval:{path, version:"v2", hash:"source"} });
  expect(catalog([link, {...link, updatedAt:2, metadata:{...link.metadata, approved:false}}])[0]?.state).toBe("in-review");
  expect(catalog([])).toEqual([]);
  expect(catalog([{...link, state:"pruned"}, {...link, fromId:"other"}])).toEqual([]);
});
