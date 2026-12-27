import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { localFileLocation } from "../files/localLocation";
import { fileRecipientProject, fileThreadOwner } from "./fileOwner";
import type { ProjectResource } from "../runtime/types/projects";

const link = (project_id: string, path: string, extra: Partial<ProjectResource> = {}) =>
  ({ project_id, path, kind: "repo", role: "workspace", metadata: {}, ...extra });
function fixture() {
  const alias = "/a-much-longer-spelling-than-the-nested-root";
  const links = [link("outer", alias), link("inner", "/w/packages", { kind: "folder" })];
  const projects = {
    list: vi.fn(async () => ({ projects: ["outer", "inner", "docs"].map(id => ({ id })) })),
    get: vi.fn(async (id: string) => ({ project: { id }, resources: links.filter(link => link.project_id === id) })),
  };
  const realpath = vi.fn(async (path: string) => {
    const target = path.replace(alias, "/w");
    if (target === "/w/packages/escape.md") return "/loose.md";
    if (target === "/w/to-page.md") return "/data/projects/docs/notes/page.md";
    return target;
  });
  const source = { projects, realpath, generation: vi.fn(() => 7), dataHome: "/data" };
  return { source, projects, realpath, alias, links };
}

describe("file discussion ownership", () => {
  it.each(["Nerve Center", "linked project"])("retains ownership of a deleted %s file", async kind => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-owner-")));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { source, links } = fixture();
    const page = kind === "Nerve Center";
    const folder = page ? join(root, "projects", "docs") : join(root, "workspace");
    const alias = join(root, "link");
    await mkdir(join(folder, "notes"), { recursive: true });
    await symlink(folder, alias, "junction");
    links.splice(0, links.length, link("inner", folder));
    const host = { ...source, dataHome: root, realpath };
    const path = join(folder, "notes", "Plan.md");
    const shown = join(alias, "notes", "Plan.md");
    await writeFile(path, "Plan");
    const before = await fileThreadOwner(host, shown);
    await rm(page ? path : join(folder, "notes"), { recursive: true });
    const after = await fileThreadOwner(host, shown, "outer");
    expect(after).toMatchObject({ path, projectId: page ? "docs" : "inner" });
    await expect(before.assertCurrent()).resolves.toBeUndefined();
  });

  it("keeps a dangling file link bound to its deleted target and detects retargeting", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lens-owner-")));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { source, links } = fixture();
    const folder = join(root, "workspace");
    const path = join(folder, "Plan.md");
    const shown = join(root, "shown.md");
    const alias = join(root, "aliases", "relative.md");
    await mkdir(folder);
    await mkdir(join(root, "aliases"));
    await writeFile(path, "Plan");
    await symlink(join("..", "workspace", "Plan.md"), alias, "file");
    await symlink(alias, shown, "file");
    links.splice(0, links.length, link("inner", folder));
    const host = { ...source, dataHome: root, realpath: localFileLocation };
    const before = await fileThreadOwner(host, shown);
    await rm(folder, { recursive: true });
    expect(await fileThreadOwner(host, shown, "outer")).toMatchObject({ path, projectId: "inner" });
    await expect(before.assertCurrent()).resolves.toBeUndefined();
    await rm(alias);
    await symlink(join(root, "Other.md"), alias, "file");
    await expect(before.assertCurrent()).rejects.toThrow(/changed/);
  });

  it("uses the deepest physical workspace and uses the resolved location for aliases", async () => {
    const { source, alias } = fixture();
    for (const root of [alias, "/w"]) {
      const path = root + "/packages/inner.md";
      expect(await fileThreadOwner(source, path, "outer")).toMatchObject({
        path: "/w/packages/inner.md", projectId: "inner", physicalProjectId: "inner",
      });
      expect((await fileThreadOwner(source, root + "/outer.md")).projectId).toBe("outer");
      expect((await fileThreadOwner(source, root + "/packages/escape.md")).projectId).toBeNull();
    }
    expect((await fileThreadOwner(source, "/workspace/doc.md")).projectId).toBeNull();
  });

  it("compares Windows drive and share roots using host spelling rules", async () => {
    const { source, links } = fixture();
    links.splice(0, links.length, link("outer", "C:\\"), link("inner", "c:\\Work\\"),
      link("docs", "\\\\Share\\Dept"), link("outer", "/"));
    const file = "C:/WORK/Notes.md";
    const owner = await fileThreadOwner(source, file);
    expect(owner).toMatchObject({ projectId: "inner", path: file });
    expect(owner).not.toHaveProperty("key");
    source.realpath.mockResolvedValueOnce("c:\\work\\NOTES.md");
    await expect(owner.assertCurrent()).resolves.toBeUndefined();
    expect((await fileThreadOwner(source, "c:/worker/index")).projectId).toBe("outer");
    expect((await fileThreadOwner(source, "D:/Work/File")).projectId).toBeNull();
    expect((await fileThreadOwner(source, "//SHARE/dept/a")).projectId).toBe("docs");
    expect((await fileThreadOwner(source, "//SHARE/deptX/a")).projectId).toBeNull();
  });

  it("keeps canonical project IDs for Windows Nerve Center folders and rejects ambiguity", async () => {
    const { source, projects } = fixture();
    source.dataHome = "C:\\Data";
    const file = "c:/DATA/Projects/DOCS/notes/test.md";
    expect((await fileThreadOwner(source, file)).projectId).toBe("docs");
    projects.list.mockResolvedValueOnce({ projects: [{ id: "docs" }, { id: "Docs" }] });
    await expect(fileThreadOwner(source, file)).rejects.toThrow(/changed/);
  });

  it("gives a resolved Nerve Center path priority over workspace links", async () => {
    const { source, realpath, projects } = fixture();
    const page = "/data/projects/docs/notes/test.md";
    expect((await fileThreadOwner(source, page)).projectId).toBe("docs");
    expect(realpath).toHaveBeenCalledWith(page);
    expect((await fileThreadOwner(source, "/w/to-page.md")).projectId).toBe("docs");
    expect(projects.get).not.toHaveBeenCalled();
    expect((await fileThreadOwner(source, "/data/projects/absent/x")).projectId).toBeNull();
    expect((await fileThreadOwner(source, "/data/projects/docs")).projectId).toBeNull();
  });

  it("ignores internal, relative and non-folder resources before resolving roots", async () => {
    const { source, links, realpath } = fixture();
    links.splice(0, links.length, link("outer", "/w/one", { role: "internal" }),
      link("outer", "/w/two", { role: "session_internal" }),
      link("outer", "/w/three", { metadata: { lens_internal: true } }),
      link("outer", "/w/four", { kind: "file" }), link("outer", "w/five"));
    expect((await fileThreadOwner(source, "/w/one/file")).projectId).toBeNull();
    expect(realpath.mock.calls).toEqual([["/w/one/file"]]);
    links.push(link("docs", "/"));
    expect((await fileThreadOwner(source, "/note")).projectId).toBe("docs");
  });

  it("allows an existing reader project only as fallback and rechecks before adoption", async () => {
    const { source, links } = fixture();
    expect(await fileThreadOwner(source, "/loose.md", "docs")).toMatchObject({
      projectId: "docs", physicalProjectId: null,
    });
    await expect(fileThreadOwner(source, "/loose.md", "missing")).rejects.toThrow(/project/i);
    await expect(fileRecipientProject(source, "/w/packages/a", "outer")).rejects.toThrow(/another project/);
    const adoption = await fileRecipientProject(source, "/new/file", "outer");
    expect(adoption.projectId).toBe("outer");
    await expect(adoption.assertCurrent()).resolves.toBeUndefined();
    links.push(link("docs", "/new"));
    await expect(adoption.assertCurrent()).rejects.toThrow(/changed/);
  });

  it("refuses a changed runtime, retargeted file, or foreign project response", async () => {
    const { source, projects, realpath } = fixture();
    const owner = await fileThreadOwner(source, "/w/a");
    realpath.mockResolvedValueOnce("/w/b");
    await expect(owner.assertCurrent()).rejects.toThrow(/changed/);
    source.generation.mockReturnValue(8);
    await expect(owner.assertCurrent()).rejects.toThrow(/changed/);
    projects.get.mockResolvedValueOnce({ project: { id: "foreign" }, resources: [] });
    await expect(fileThreadOwner(source, "/w/a")).rejects.toThrow(/project/i);
  });

  it("never falls back to lexical workspace matching when resolution fails", async () => {
    const { source, projects, realpath } = fixture();
    await expect(fileThreadOwner(source, "/w/../escape")).rejects.toThrow();
    expect(projects.list).not.toHaveBeenCalled();
    realpath.mockResolvedValueOnce("/w/file").mockResolvedValueOnce("");
    await expect(fileThreadOwner(source, "/w/file")).rejects.toThrow();
    realpath.mockRejectedValueOnce(new Error("resolution failed"));
    await expect(fileThreadOwner(source, "/w/file", "docs")).rejects.toThrow("resolution failed");
  });
});
