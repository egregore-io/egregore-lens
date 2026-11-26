import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ViteDevServer } from "vite";
import { expect, it, vi } from "vitest";
import { inspectorPlugin } from "./inspector-plugin";

it("serves bounded previews only from this project's linked visible files", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lens-dev-peek-"));
  vi.stubEnv("LENS_DATA_HOME", home);
  try {
    const linked = path.join(home, "repo");
    const source = path.join(linked, "src/ui/design/tokens/designTokenRegistry.ts");
    const hidden = path.join(linked, ".secrets", "production.json");
    const pgpass = path.join(linked, ".pgpass");
    const link = path.join(linked, "alias.ts");
    for (const file of [source, hidden, pgpass]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "fixture");
    }
    fs.symlinkSync(hidden, link);
    fs.mkdirSync(path.join(home, "cache"));
    const db = new DatabaseSync(path.join(home, "cache/ui-cache.sqlite3"));
    try {
      db.exec("CREATE TABLE project_resources (project_id, kind, role, path, metadata_json)");
      db.prepare("INSERT INTO project_resources VALUES (?, 'folder', 'supporting', ?, '{}')").run("p1", linked);
    } finally { db.close(); }

    const use = vi.fn();
    const configure = inspectorPlugin().configureServer;
    if (typeof configure !== "function") throw Error("Missing dev middleware");
    configure({ middlewares: { use } } as unknown as ViteDevServer);
    const handler = use.mock.calls.find(([route]) => route === "/__lens/workspace-file")![1];
    function read(file: string, projectId?: string, expected?: string) {
      const params = new URLSearchParams({ path: file, max_bytes: "8192" });
      if (projectId) params.set("preview_project_id", projectId);
      if (expected) params.set("expected_path", expected);
      const end = vi.fn();
      handler({ method: "GET", url: "/?" + params }, { setHeader() {}, end });
      return JSON.parse(end.mock.calls[0][0]);
    }
    expect(read(source, "p1")).toMatchObject({ automatic_preview: true, contents: "fixture" });
    for (const file of [hidden, pgpass, link, linked + "/src/../.pgpass"]) {
      expect(read(file, "p1")).toMatchObject({ automatic_preview: false, contents: "" });
    }
    expect(read(source, "other")).toMatchObject({ automatic_preview: false, contents: "" });
    expect(read(link, "p1", source).error).toMatch(/changed/);
    expect(read(hidden)).toMatchObject({ contents: "fixture" });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
