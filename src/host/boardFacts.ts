// What the comments need to know of tickets, decisions and projects. Python still has these. Lens asks for each once, and
// again only when Python says that it changed. While Python does not answer, what was known last still counts.
import type { DiscussionHost } from "@/stores/threads/sharedDiscussions";
import type { OwnerBoard } from "@/stores/threads/boardOwner";
import { LensStoreError } from "@/threads/storage/transport";

type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;
type Projects = DiscussionHost["projects"];
type Ticket = Awaited<ReturnType<OwnerBoard["get"]>>;
/** Tells every event that Python sends, and null when Python started again and what it said before is lost. */
export type PythonEvents = (listener: (event: { channel: string; payload: unknown } | null) => void) => () => void;

const BOARD = "lens.action-board/items";
const PROJECTS = "lens.core/projects";
/** So long a change is waited for. Then the last known answer counts until Python speaks again. */
const PATIENCE_MS = 1500;
const FIRST_MS = 10_000;
const silent = () => new LensStoreError("unavailable", "Lens cannot look this up right now. Try again in a moment.");
const GONE = /\bUnknown board item\b|\baction decision not found\b|\bproject not found\b/i;

function within<T>(asked: Promise<T>, ms: number, otherwise: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { resolve(otherwise()); } catch (error) { reject(error); } }, Math.max(0, ms));
    (timer as { unref?(): void }).unref?.();
    asked.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function fact<T>(ask: () => Promise<T>) {
  let last: { value: T } | undefined;
  let asking: Promise<T> | undefined;
  let since = 0;
  let again = false;
  function refresh(): Promise<T> {
    if (asking) { again = true; return asking; }
    since = Date.now();
    const mine = asking = ask().then(value => { last = { value }; return value; }, error => {
      if (error instanceof Error && GONE.test(error.message)) last = undefined;
      else if (last) return last.value;
      throw error;
    }).finally(() => {
      asking = undefined;
      if (again) { again = false; refresh().catch(() => {}); }
    });
    mine.catch(() => {});
    return mine;
  }
  return {
    refresh,
    set(value: T) { if (!asking) last = { value }; },
    get(): Promise<T> {
      if (last && !asking) return Promise.resolve(last.value);
      const asked = asking ?? refresh();
      return last ? within(asked, since + PATIENCE_MS - Date.now(), () => last!.value) : within(asked, FIRST_MS, () => { throw silent(); });
    },
  };
}

function facts<T>(ask: (key: string) => Promise<T>) {
  const all = new Map<string, ReturnType<typeof fact<T>>>();
  const of = (key: string) => {
    let one = all.get(key);
    if (!one) all.set(key, one = fact(() => ask(key)));
    return one;
  };
  return {
    of,
    get: (key: string) => of(key).get().catch(error => { if (error instanceof Error && GONE.test(error.message)) all.delete(key); throw error; }),
    known: (key: string) => all.has(key),
    /** All that there are now. One that is not among them is asked for by itself when it is needed. */
    replace(values: Map<string, T>) {
      for (const key of [...all.keys()]) if (!values.has(key)) all.delete(key);
      for (const [key, value] of values) of(key).set(value);
    },
    refresh: (key?: string) => { for (const [name, one] of [...all]) if (key === undefined || name === key) one.refresh().catch(() => {}); },
  };
}

export function boardFacts(invoke: Invoke, events?: PythonEvents) {
  const ask = <T>(command: string, args: Record<string, unknown>) => invoke(command, args) as Promise<T>;
  const tickets = facts(id => ask<Ticket>("board.item_get", { projection: "lens", id }));
  const columns = facts(project_scope => ask<Awaited<ReturnType<OwnerBoard["listColumns"]>>>("projects.action_columns_list", { project_scope }));
  const decisions = facts(id => ask<Awaited<ReturnType<OwnerBoard["getDecision"]>>>("projects.action_decision_get", { id }));
  const projects = facts(project_id => ask<Awaited<ReturnType<Projects["get"]>>>("projects.get_project", { project_id }));
  const projectList = fact(() => ask<Awaited<ReturnType<Projects["list"]>>>("projects.list_projects", {}));
  const projectListeners = new Set<() => void>();
  const boardListeners = new Set<(id: string | null) => void>();
  let listening = false;
  let begun = false;

  /** All tickets at once, so that a comment on one that nobody opened yet needs no answer of Python. */
  const everyTicket = fact(async () => {
    const { items } = await ask<{ items: Ticket[] }>("board.items_list", { projection: "lens" });
    tickets.replace(new Map(items.map(({ id, ref, title, egregoreProjectId, status, updatedAt }) => [id, { id, ref, title, egregoreProjectId, status, updatedAt }])));
    return new Set(items.map(({ egregoreProjectId }) => egregoreProjectId));
  });
  async function begin() {
    begun = true;
    for (const scope of await everyTicket.get()) await columns.get(scope);
    for (const { id } of (await projectList.get()).projects) await projects.get(id);
  }

  function boardChanged(id: string | null) {
    for (const listener of [...boardListeners]) listener(id);
  }
  function everything() {
    columns.refresh(); decisions.refresh(); projects.refresh();
    projectList.refresh().catch(() => {});
    everyTicket.refresh().catch(() => {}).then(() => boardChanged(null));
    for (const listener of [...projectListeners]) listener();
  }

  /** One change on the Board: `item:<id>`, `decision:<id>`, `column:<project>|<id>`. The rest says nothing about who owns a comment. */
  function onBoard(key: string | undefined) {
    if (key === undefined) return everything();
    const [, kind, id] = /^([a-z]+):([^]*)$/.exec(key) ?? [];
    if (kind === "item") tickets.of(id).refresh().catch(() => {}).then(() => boardChanged(id));
    else if (kind === "decision") { decisions.refresh(id); boardChanged(id); }
    else if (kind === "column") { columns.refresh(); boardChanged(null); }
  }
  function onProjects(type: unknown, id: unknown) {
    if (type !== "project.changed") return;
    if (typeof id === "string" && projects.known(id)) projects.refresh(id); else projects.refresh();
    projectList.refresh().catch(() => {});
    for (const listener of [...projectListeners]) listener();
  }

  const channels = new Map([[BOARD, "comments-board"], [PROJECTS, "comments-projects"]]);
  async function subscribe() {
    listening = false;
    const answers = await Promise.all([...channels].map(([lane, channel_id]) =>
      ask<{ ok?: boolean } | null>("lanes.subscribe", { channel_id, lane, plugin_id: "lens.core", after_seq: null, epoch: null }).catch(() => null)));
    listening = answers.every(answer => answer?.ok === true);
  }
  function hear(event: { channel: string; payload: unknown } | null) {
    if (event === null) {
      if (begun) { void subscribe(); everything(); }
      return;
    }
    const lane = [...channels].find(([, channel]) => event.channel === "lanes:" + channel)?.[0];
    if (!lane) return;
    let frame;
    try {
      const data = typeof event.payload === "string" ? JSON.parse(event.payload.slice(event.payload.indexOf("data:") + 5)) : event.payload;
      frame = data?.name === "lane" ? data.value : undefined;
    } catch { /* A frame that nobody can read is as good as a missed one. */ }
    if (frame?.t !== "event") return everything();
    const { key, type, payload } = frame.event;
    if (lane === BOARD) onBoard(typeof key === "string" ? key : undefined); else onProjects(type, payload?.id);
  }
  const leave = events?.(hear);

  return {
    board: {
      async get(id) {
        if (begun) await everyTicket.get().catch(() => {});
        return tickets.get(id);
      },
      list: () => ask("board.items_list", { projection: "lens" }),
      listColumns: columns.get,
      getDecision: decisions.get,
      listDecisions: input => ask("projects.action_decisions_list", input),
    } as OwnerBoard,
    projects: { list: () => projectList.get(), get: projects.get } as Projects,
    /** Once per start of Lens. What it cannot learn now is asked for when it is needed. */
    async start() {
      await subscribe();
      await begin().catch(() => {});
    },
    /** A window says that something on the Board changed. Python's own word comes first, where it is heard. */
    told(id: string | null) {
      if (listening) return;
      if (id === null) everything();
      else if (decisions.known(id)) onBoard("decision:" + id);
      else onBoard("item:" + id);
    },
    onBoardChange(listener: (id: string | null) => void) { boardListeners.add(listener); return () => { boardListeners.delete(listener); }; },
    onProjectsChange(listener: () => void) { projectListeners.add(listener); return () => { projectListeners.delete(listener); }; },
    stop() { leave?.(); },
  };
}
