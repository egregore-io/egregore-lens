import { expect, it, vi } from "vitest";
import { invokeBackend } from "../transports/nativeBackend";
import { readProjectCommit, resolveProjectCommits } from "./projectDocs";

vi.mock("../transports/nativeBackend", () => ({ invokeBackend: vi.fn() }));
const call = vi.mocked(invokeBackend);
const row = {
  oid: "ad1efdbc" + "a".repeat(32), prefix: "ad1efdbc", date: "2026-11-24", subject: "Story",
  resource_id: "r", repo: "project",
};
const preview = { ...row, project_id: "p", diff: "text", files: [], truncated: false };

it("batches unique project prefixes, then requests a preview for the full commit only", async () => {
  call.mockResolvedValueOnce({ project_id: "p", commits: [row] }).mockResolvedValueOnce(preview);
  expect(await resolveProjectCommits("p", [row.prefix, row.prefix.toUpperCase()])).toEqual([row]);
  expect(call).toHaveBeenCalledWith("projects.resolve_commits", { project_id: "p", prefixes: [row.prefix] });
  expect(await readProjectCommit("p", "r", row.oid)).toEqual(preview);
  expect(call).toHaveBeenCalledWith("projects.read_commit", { project_id: "p", resource_id: "r", oid: row.oid });
});

it("refuses unrelated, duplicate and mismatched references", async () => {
  for (const commits of [[row, row], [{ ...row, prefix: "ad1efdb" }], [{ ...row, oid: "b".repeat(40) }]]) {
    call.mockResolvedValueOnce({ project_id: "p", commits });
    await expect(resolveProjectCommits("p", [row.prefix])).rejects.toThrow();
  }
  call.mockResolvedValueOnce({ project_id: "elsewhere", commits: [row] });
  await expect(resolveProjectCommits("p", [row.prefix])).rejects.toThrow();
});

it("refuses a diff for another project, resource or revision and malformed file records", async () => {
  for (const change of [{ project_id: "other" }, { resource_id: "other" }, { oid: row.prefix + "0".repeat(32) }, { files: [{}] }]) {
    call.mockResolvedValueOnce({ ...preview, ...change });
    await expect(readProjectCommit("p", "r", row.oid)).rejects.toThrow();
  }
});
