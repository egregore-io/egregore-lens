// A real host over the stand-in store, for the windows: files on disk, one project, no agent.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gatewayFixture } from "./gatewayFixture";
import { quietMessages } from "./quietMessages";
import manifest from "../../../plugins/lens.action-board/lens-plugin.json";
import { INCOMING_SCHEMA } from "./incomingMessages";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { sharedDiscussionsHost } from "../sharedDiscussionsHost";

const ticket = { id: "ticket", ref: "T-1", egregoreProjectId: "p", status: "todo", updatedAt: 1 };
const decision = { id: "decision", ref: "D-1", project_id: "p", state: "open", revision: 1, title: "Which one?" };
export const NOTES = "# Notes\n\nCheck the totals\n";
const GATEWAY = "http://127.0.0.1:47000";
/** What a test has started. Its afterEach ends it. */
export const running = new Set<() => void>();
export const stopAll = () => { running.forEach(stop => stop()); running.clear(); };
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Real host over the counting store, which answers after `delay`. `writeAnswer`: how long the answer to a write is on its way after the write is done. */
export function hostWorld({ delay = 15, writeAnswer = 0, text = NOTES, messages = quietMessages } = {}) {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "lens-reads-")));
  running.add(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(path.join(folder, "work"));
  const file = path.join(folder, "work", "notes.md");
  writeFileSync(file, text);
  const other = path.join(folder, "work", "other.md");
  writeFileSync(other, text);
  const nexus = guardedStore(["threads.sql", "reviews.sql"].map(name => readFileSync(path.resolve(__dirname, "../../../storage/sqlite", name), "utf8")).join("\n") + INCOMING_SCHEMA);
  const client = nexus.client("human:operator");
  let open = 0, most = 0, silent = false;
  // Nexus still does what it is told, but no word of it arrives.
  const unanswered = (route: string) => silent && route !== "read" && route !== "changes";
  const host = sharedDiscussionsHost({ storage: gatewayFixture, dataHome: path.join(folder, "lens"), boardManifest: manifest, warn() {}, platform: "linux", person: async () => ({ id: "h_" + "1".repeat(32), name: null }), messages,
    gateway: async () => ({ url: GATEWAY, token: "made-up" }),
    fetch: (async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const route = url.pathname.split("/api/v1/lens/store/")[1];
      if (route === undefined) return Response.json({ peers: [] });
      most = Math.max(most, ++open);
      try {
        await sleep(delay);
        const query = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, /^\d+$/.test(value) ? Number(value) : value]));
        if (route === "changes") { open--; try { return Response.json(await client.changes(query as never)); } finally { open++; } }
        const answer = await (route === "read" ? client.read(JSON.parse(String(init.body))) : route === "batch" ? client.batch(JSON.parse(String(init.body)))
          : client.receipt(decodeURIComponent(route.split("/")[1])));
        if (route === "batch") await sleep(writeAnswer);
        if (unanswered(route)) throw new TypeError("fetch failed");
        return Response.json(answer);
      } catch (error) {
        if (unanswered(route)) throw error;
        const { message, kind, data } = error as { message: string; kind: string; data: object };
        return Response.json({ error: { ...data, code: kind, message } }, { status: 409 });
      } finally { open--; }
    }) as typeof fetch,
    invoke: async (command: string, args: Record<string, unknown>) => command === "projects.list_projects" ? { projects: [{ id: "p" }] }
      : command === "projects.get_project" ? { project: { id: args.project_id }, runtime_links: [],
        resources: [{ project_id: "p", kind: "folder", path: path.join(folder, "work"), role: null, metadata: {} }] }
      : command === "board.item_get" ? ticket : command === "board.items_list" ? { items: [ticket] }
      : command === "projects.action_columns_list" ? { project_scope: "p", columns: [{ id: "todo", project_scope: "p", kind: "not_started" }] }
      : command === "projects.action_decision_get" ? decision : command === "projects.action_decisions_list" ? { decisions: [decision] }
      : command.startsWith("board.discussion_") ? [] : {} });
  host.start();
  running.add(host.stop);
  const reads = () => nexus.calls.filter(({ method }) => method === "read");
  const silence = (on: boolean) => { silent = on; };
  return { host, nexus, file, other, reads, silence, most: () => most, reset() { nexus.calls.length = 0; most = 0; } };
}
