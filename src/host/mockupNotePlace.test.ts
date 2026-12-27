// @vitest-environment node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { closeDesks, desk } from "./__tests__/desk";

afterEach(closeDesks);

it("closes, answers and reopens a note on a mock-up after a list has shown it, also in a window that never opened the mock-up", async () => {
  const { work, start, connected } = await desk();
  const page = join(work, "pier.html");
  writeFileSync(page, "<h1>Pier</h1>");
  const host = start();
  await connected(host);
  const { file_id: fileId, project_id: projectId } = await host.reviews.open!({ path: page });
  const { marks: [{ thread }] } = await host.reviews.note!({ fileId, projectId }, { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], body: "Wider" });
  const list = async (from: typeof host) => (await from.comments.listThreads({ project_id: "p" })).threads.map(row => row.thread.id);
  expect(await list(host)).toEqual([thread.id]);
  expect((await host.comments.closeThread(thread.id)).state).toBe("closed");
  expect((await host.comments.reopenThread(thread.id)).state).toBe("open");
  host.stop();
  const other = start();
  await connected(other);
  expect(await list(other)).toEqual([thread.id]);
  expect((await other.comments.append(thread.id, { kind: "note", body: "And lower" })).body).toBe("And lower");
}, 20_000);
