// @vitest-environment node
// Python's process stands still: it answers nobody. What Lens knows of tickets and projects it was told before.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { closeDesks, desk } from "./__tests__/desk";

afterEach(closeDesks);
const first = (body: string) => ({ requestId: crypto.randomUUID(), body });
const settled = (python: { calls: string[] }) => vi.waitFor(() => { if (!python.calls.includes("projects.get_project")) throw new Error("Not asked yet"); });

it("writes and shows comments on a file, a page, a mock-up and a ticket that nobody opened before", async () => {
  const { python, start, connected, onTicket, onFile, said, dataHome, work } = await desk();
  python.tickets.push({ ...python.tickets[0]!, id: "second", ref: "T-2" });
  const host = start();
  await connected(host);
  await settled(python);
  python.stopped = true;
  const began = Date.now();
  for (const subject of [onFile(3), onTicket(), onTicket("second"), { ...onFile() as object, path: join(work, "page.md"), anchor: "Page" } as never]) {
    writeFileSync(join(work, "page.md"), "Page\n");
    const { thread } = await host.comments.openWithEntry!(subject, {}, first("Look"));
    await host.comments.append(thread.id, { kind: "note", body: "Again" });
    expect((await said(host, thread.id)).map(([, , body]) => body)).toEqual(["Look", "Again"]);
  }
  const page = join(work, "pier.html");
  writeFileSync(page, "<h1>Pier</h1>");
  const { file_id: fileId, project_id: projectId } = await host.reviews.open!({ path: page });
  expect((await host.reviews.note!({ fileId, projectId }, { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], body: "Wider" })).marks).toHaveLength(1);
  expect(Date.now() - began).toBeLessThan(4000);
  expect(dataHome).toBeTruthy();
}, 20_000);

it("asks for a ticket once however many comments there are, and again when the Board says that it changed", async () => {
  const { python, tell, start, connected, onTicket } = await desk();
  const host = start();
  await connected(host);
  await settled(python);
  python.calls.length = 0;
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, first("One"));
  for (let count = 0; count < 5; count++) await host.comments.append(thread.id, { kind: "note", body: "More" });
  expect(python.calls.filter(name => !name.startsWith("logs."))).toEqual([]);
  python.tickets[0] = { ...python.tickets[0]!, status: "done", updatedAt: 2 };
  tell("item:ticket", "item.status_changed");
  await expect(host.comments.append(thread.id, { kind: "note", body: "Too late" })).rejects.toThrow("ticket done");
  tell("link:1", "link.added");
  expect(python.calls.filter(name => name === "board.item_get")).toHaveLength(1);
}, 20_000);

it("goes on with what it knew when a change was told and Python stopped before it said which, and asks anew when Python is back", async () => {
  const { python, tell, start, connected, onTicket } = await desk();
  const host = start();
  await connected(host);
  await settled(python);
  python.stopped = true;
  tell("item:ticket");
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, first("Python stands still"));
  python.tickets[0] = { ...python.tickets[0]!, status: "done", updatedAt: 2 };
  tell(null);
  await vi.waitFor(async () => expect((await host.comments.listThreads({ subject: { kind: "task", taskId: "ticket" } })).subject_closed).toContain("T-1 is done"), { timeout: 5000 });
  await expect(host.comments.append(thread.id, { kind: "note", body: "Too late" })).rejects.toThrow("ticket done");
}, 20_000);

it("says in plain words that it cannot look up a ticket it never heard of, and refuses one that is gone", async () => {
  const { python, tell, start, connected, onTicket } = await desk();
  const host = start();
  await connected(host);
  await settled(python);
  await expect(host.comments.openWithEntry!(onTicket("none"), {}, first("Where?"))).rejects.toMatchObject({ kind: "not_found" });
  python.tickets.length = 0;
  tell("item:ticket", "item.deleted");
  await expect(host.comments.openWithEntry!(onTicket(), {}, first("Where?"))).rejects.toMatchObject({ kind: "not_found" });
}, 20_000);
