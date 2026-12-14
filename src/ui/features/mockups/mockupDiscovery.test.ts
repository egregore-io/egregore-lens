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

    expect(collectMockupFilesFromTree(root)).toEqual([
      "/work/repo/mockups/home.html",
      "/work/repo/auth-mockups/login.htm",
      "/work/repo/custom/owned.html",
    ]);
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
