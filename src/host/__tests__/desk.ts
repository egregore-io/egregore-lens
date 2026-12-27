// Lens's comments on this computer: the host as the main process starts it, over a whole local Nexus.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import manifest from "../../../plugins/lens.action-board/lens-plugin.json";
import { localDiscussionsHost } from "../main";
import { agentId, localNexus } from "./localNexus";

export const IGOR = agentId("a");
export const KATE = agentId("b");
const open = new Set<() => unknown>();
export async function closeDesks() { for (const close of [...open].reverse()) await close(); open.clear(); }
/** Runs when the test is over, before Nexus goes away. */
export const later = (close: () => unknown) => { open.add(close); };

export async function desk(options: Parameters<typeof localNexus>[0] = {}) {
  const nexus = await localNexus(options);
  open.add(nexus.close);
  const work = join(nexus.home, "work");
  const dataHome = join(nexus.home, "lens");
  for (const folder of [work, dataHome]) mkdirSync(folder);
  const file = join(work, "notes.md");
  writeFileSync(file, Array.from({ length: 60 }, (_, line) => "Line " + (line + 1)).join("\n") + "\n");
  const ticket = { id: "ticket", ref: "T-1", egregoreProjectId: "p", title: "Paint the pier", status: "todo", updatedAt: 1 };
  const python = { calls: [] as string[], stopped: false, tickets: [ticket], outcomes: [] as object[], links: [] as object[], projects: ["p"] };
  const hearing = new Set<(event: { channel: string; payload: unknown } | null) => void>();
  const lanes = new Map<string, string>();
  const unanswered: ((error: Error) => void)[] = [];
  /** A change as Python tells it on its lane. Null: Python starts anew. */
  function tell(key: string | null, type = "item.updated") {
    if (key === null) {
      python.stopped = false;
      unanswered.splice(0).forEach(fail => fail(new Error("Python bridge exited")));
      hearing.forEach(hear => hear(null));
      return;
    }
    const channel = "lanes:" + lanes.get(type.startsWith("project.") ? "lens.core/projects" : "lens.action-board/items");
    const event = { key, type, seq: 1, payload: { id: key.replace(/^[a-z]+:/, "") } };
    hearing.forEach(hear => hear({ channel, payload: "data: " + JSON.stringify({ type: "CUSTOM", name: "lane", value: { t: "event", event } }) + "\n\n" }));
  }
  const invoke = (command: string, args: any): Promise<any> => {
    python.calls.push(command);
    // A process that stands still answers nobody, and refuses nobody either.
    if (python.stopped) return new Promise((_, fail) => { unanswered.push(fail); });
    if (command === "lanes.subscribe") lanes.set(args.lane, args.channel_id);
    return Promise.resolve().then(() => structuredClone(
      command === "lanes.subscribe" ? { ok: true }
      : command === "projects.list_projects" ? { projects: python.projects.map(id => ({ id })) }
      : command === "projects.get_project" ? { project: { id: args.project_id }, runtime_links: python.links,
        resources: [{ project_id: "p", kind: "folder", path: work, role: null, metadata: {} }] }
      : command === "board.item_get" ? python.tickets.find(({ id }) => id === args.id) ?? (() => { throw new Error("Unknown board item"); })()
      : command === "board.items_list" ? { items: python.tickets }
      : command === "projects.action_columns_list" ? { project_scope: args.project_scope, columns: [
        { id: "todo", name: "To do", project_scope: args.project_scope, kind: "not_started" }, { id: "done", project_scope: args.project_scope, kind: "done" }] }
      : command === "projects.action_decisions_list" ? { decisions: [], has_more: false, next_cursor: null }
      : command === "board.discussion_outcomes" ? python.outcomes
      : []));
  };
  const warned: string[] = [];
  function start() {
    const host = localDiscussionsHost({ nexusHome: nexus.home, pythonEvents: hear => { hearing.add(hear); return () => { hearing.delete(hear); }; }, dataHome, boardManifest: manifest, invoke,
      warn: event => { warned.push(event); } });
    host.start();
    open.add(host.stop);
    return host;
  }
  type Host = ReturnType<typeof start>;
  const connected = (host: Host) => vi.waitFor(() => { if (!host.visit()) throw new Error("Not connected"); }, { timeout: 8000 });
  /** Whom a comment goes to, as the windows name an agent of this Nexus. */
  const to = (agent: string, label = nexus.agents.get(agent)!) => ({ agent_id: agent, label,
    recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: nexus.url, target_id: JSON.stringify([agent, null]) } });
  const onFile = (line = 1) => ({ kind: "file", v: 1, path: file, startLine: line, endLine: line, block: "paragraph", anchor: "Line " + line }) as never;
  const onTicket = (id = "ticket") => ({ kind: "task", v: 1, taskId: id }) as never;
  const said = async (host: Host, threadId: string) => {
    // As a window does: it shows the discussion before anybody reads on in it.
    const { ref, subject_kind: kind, subject_key: key } = nexus.rows("comment_threads").map(row => ({ ...row, ref: "TH-" + row.ref_number } as Record<string, unknown>)).find(row => row.id === threadId)!;
    await host.comments.lookup!((kind === "task" ? python.tickets.find(({ id }) => id === key)!.ref + "/" : "") + ref);
    return (await host.comments.listEntries(threadId)).entries.map(({ address, author, body }) => [address, author.label, body]);
  };
  /** What Nexus holds for this agent, as the agent reads it. */
  const inbox = (agent: string) => nexus.messages.filter(({ toAgentId }) => toAgentId === agent).map(message => {
    const { payload } = JSON.parse(message.body);
    return { id: message.messageId, payload, header: String(payload.reply).split("\n").find(line => line.startsWith("{"))! };
  });
  return { nexus, python, tell, ticket, work, file, dataHome, warned, start, connected, to, onFile, onTicket, said, inbox };
}
