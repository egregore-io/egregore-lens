// NexusUi — the plugin's shared runtime: store + navigation + identity +
// conversation data. Everything reaches the kernel exclusively through the
// frozen ctx.
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";

/** "dm" is the SYNTHETIC DM THREAD: the full two-way DM lane with one peer,
 * rendered like a channel (Earl, 2026-07-05). */
export type ConversationMode = "thread" | "session" | "dm";

/** One bus message resolved by id (read_message verb) — the data behind the
 * opened nexus tool chip's envelope. */
export type NexusResolvedMessage = {
  id: string;
  from: string | null;
  scope: string | null;
  thread: string | null;
  body: string;
  createdAt: number | null;
};

/** Tool-call payload on a session row (AG-UI TOOL_CALL_* via observe_tail). */
export type NexusObserveToolCall = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
};

type HistoryRow = {
  key: string;
  author: string;
  authorKind: string;
  sessionId: string | null;
  mine: boolean;
  when: number;
  body: string;
  tool?: NexusObserveToolCall | null;
};

const IDENTITY_KEY = "identity";

export class NexusUi {
  readonly store: NexusStore;
  private identityListeners = new Set<() => void>();
  private messageCache = new Map<string, NexusResolvedMessage>();
  private messageInFlight = new Set<string>();
  private messageFailed = new Set<string>();

  constructor(readonly ctx: PluginContext) {
    this.store = new NexusStore(ctx);
  }

  /** React glue: surfaces re-render when the operator identity changes
   * (wizard completes). needsFirstBoot() reads storage, which is not
   * otherwise reactive. */
  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => this.identityListeners.delete(listener);
  }

  private notifyIdentity(): void {
    for (const listener of this.identityListeners) listener();
  }

  // -- navigation (canonical only) ----------------------------------------
  // -- active lane (feeds the thread inspector's TI-2 thread scoping) -------
  private lane: { mode: ConversationMode; target: string } | null = null;
  private laneListeners = new Set<() => void>();

  activeLane(): { mode: ConversationMode; target: string } | null {
    return this.lane;
  }

  onLaneChange(listener: () => void): () => void {
    this.laneListeners.add(listener);
    return () => this.laneListeners.delete(listener);
  }

  private setLane(mode: ConversationMode, target: string): void {
    this.lane = { mode, target };
    for (const listener of this.laneListeners) listener();
  }

  openConversation(mode: ConversationMode, target: string | undefined): void {
    if (!target) return;
    this.setLane(mode, target);
    // BOTH modes render bare (one header layer = the app-header). The title
    // shows in the app-header via placement.title — # for channels, plain for
    // agent lanes. No ownsHeader: the surface owns no header.
    this.ctx.nav.openSurface(
      "nexus-conversation",
      { mode, target },
      { title: conversationTitle(mode, target) },
    );
  }

  // -- identity (first-boot wizard seam) ------------------------------------
  identityName(): string {
    return (
      this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null)?.name ??
      "operator"
    );
  }

  needsFirstBoot(): boolean {
    return this.ctx.storage.get<{ name: string } | null>(IDENTITY_KEY, null) === null;
  }

  /** Local-mode gateways have no caller->human mapping (whoami resolves the
   * literal "operator"). When EXACTLY ONE registered human is on the bus,
   * adopt that identity instead of asking — fixes operator rows rendering as
   * foreign because the wizard name ("Earl") differed from the bus name
   * ("Earl Tan"). Multiple humans -> the wizard still asks. */
  /** The single registered human's name, if exactly one is on the bus —
   * used to PREFILL the wizard name so it matches the bus identity. Does NOT
   * skip the wizard: login (name+password) is required to mint the session
   * cookie that attributed posts + session prompt-inject depend on. */
  suggestedIdentityName(): string | null {
    const humans = this.store
      .getSnapshot()
      .members.filter((member) => member.kind === "human" || member.agent === "human");
    const unique = new Set(humans.map((member) => member.name));
    return unique.size === 1 ? [...unique][0] : null;
  }

  /** First boot LOGS IN (register-or-login): the returned session cookie is
   * the HUMAN Principal — required for attributed thread posts AND session
   * prompt-inject (POST /api/conversation/prompt is 401 without it). Returns
   * the error message on failure so the wizard can keep the user in place. */
  async completeFirstBoot(
    name: string,
    password: string,
  ): Promise<string | null> {
    try {
      await this.ctx.backend.invoke("login", { name, password });
      await this.ctx.storage.set(IDENTITY_KEY, { name, registered: true });
      this.notifyIdentity();
      return null;
    } catch (error) {
      this.ctx.fail("nexus.login", error);
      return error instanceof Error ? error.message : String(error);
    }
  }

  // -- conversations ----------------------------------------------------------
  async conversationRows(
    mode: ConversationMode,
    target: string,
    viewAs?: string,
  ): Promise<readonly HistoryRow[]> {
    const me = mode === "dm" && viewAs ? viewAs : this.identityName();
    if (mode === "thread" || mode === "dm") {
      const entries =
        mode === "thread"
          ? await this.store.threadHistory(target)
          : (
              await this.ctx.backend.invoke<{
                entries: { from: string; when: number; body: string }[];
              }>("dm_history", {
                name: target,
                ...(viewAs ? { me: viewAs } : {}),
              })
            ).entries;
      return entries.map((entry, index) => ({
        key: `${entry.when}-${index}`,
        author: entry.from,
        authorKind: this.kindForAgent(entry.from),
        sessionId: this.sessionForAgent(entry.from),
        mine: entry.from === me,
        when: entry.when,
        body: entry.body,
      }));
    }
    // Session mode: rows come from the observe buffer the backend maintains
    // (the AG-UI observe stream is the session's source of truth).
    const result = await this.ctx.backend.invoke<{
      events: {
        role: string;
        from: string | null;
        when: number;
        text: string;
        tool?: NexusObserveToolCall | null;
      }[];
    }>("observe_tail", { name: target });
    return result.events.map((event, index) => ({
      key: `${event.when}-${index}`,
      author: event.role === "operator" ? me : target,
      authorKind:
        event.role === "operator" ? "human" : this.kindForAgent(target),
      sessionId: this.sessionForAgent(target),
      mine: event.role === "operator",
      when: event.when,
      body: event.text,
      tool: event.tool ?? null,
    }));
  }

  /** Open a conversation as a SIDE CHAT in the right rail (Earl's "side
   * chat" — inspect a thread/lane without leaving the current view). The
   * nexus-side-chat surface is slot:right, so the kernel places it in the
   * right region. */
  openSideChat(
    mode: ConversationMode,
    target: string | undefined,
    me?: string,
  ): void {
    if (!target) return;
    const params = { mode, target, ...(me ? { me } : {}) };
    this.ctx.nav.openSurface("nexus-side-chat", params, {
      title: conversationTitle(mode, target),
    });
    // Retarget an already-open side chat (kernel dedupes by surface and
    // keeps the original params — the wrapper listens for this).
    window.dispatchEvent(
      new CustomEvent("lens:nexus-side-chat-params", { detail: params }),
    );
  }

  /** Sync cache lookup for a bus message; a miss kicks off the async fetch
   * so the conversation's 2s live-follow tick picks it up next rebuild. */
  resolvedMessage(id: string): NexusResolvedMessage | null {
    const hit = this.messageCache.get(id);
    if (hit) return hit;
    if (!this.messageInFlight.has(id) && !this.messageFailed.has(id)) {
      this.messageInFlight.add(id);
      void this.ctx.backend
        .invoke<NexusResolvedMessage>("read_message", { id })
        .then((message) => {
          if (message) this.messageCache.set(id, message);
        })
        .catch(() => {
          // Routine, not an error: ids outside the operator's read scope
          // won't resolve — the chip keeps its raw payload. Remember the
          // failure so the 2s live-follow tick doesn't retry forever.
          this.messageFailed.add(id);
        })
        .finally(() => this.messageInFlight.delete(id));
    }
    return null;
  }

  /** Create a channel then refresh + open it. */
  async createThread(name: string, members: string[] = []): Promise<void> {
    const clean = name.trim().replace(/^#+\s*/, "");
    if (!clean) return;
    try {
      await this.ctx.backend.invoke("create_thread", {
        name: clean,
        ...(members.length ? { members } : {}),
      });
      await this.store.refresh();
      this.openConversation("thread", clean);
    } catch (error) {
      this.ctx.fail("nexus.create_thread", error);
    }
  }

  async renameThread(name: string, nextName: string): Promise<string | null> {
    const oldName = name.trim().replace(/^#+\s*/, "");
    const clean = nextName.trim().replace(/^#+\s*/, "");
    if (!oldName || !clean) return null;
    if (oldName === clean) return clean;
    try {
      await this.ctx.backend.invoke("rename_thread", {
        name: oldName,
        newName: clean,
      });
      await this.store.refresh();
      this.openConversation("thread", clean);
      return clean;
    } catch (error) {
      this.ctx.fail(`nexus.rename_thread(${oldName})`, error);
      throw error;
    }
  }

  async threadDescription(name: string): Promise<string> {
    try {
      const result = await this.ctx.backend.invoke<{
        metadata?: { description?: unknown };
      }>("thread_metadata", { name });
      const description = result.metadata?.description;
      return typeof description === "string" ? description : "";
    } catch (error) {
      this.ctx.fail(`nexus.thread_metadata(${name})`, error);
      return "";
    }
  }

  async setThreadDescription(
    name: string,
    description: string,
  ): Promise<void> {
    try {
      await this.ctx.backend.invoke("set_thread_description", {
        name,
        description,
      });
    } catch (error) {
      this.ctx.fail(`nexus.set_thread_description(${name})`, error);
      throw error;
    }
  }

  async send(
    mode: ConversationMode,
    target: string,
    body: string,
  ): Promise<void> {
    if (mode === "thread") {
      await this.ctx.backend.invoke("post", { thread: target, message: body });
    } else if (mode === "dm") {
      await this.ctx.backend.invoke("dm", { name: target, message: body });
    } else {
      await this.ctx.backend.invoke("prompt", { name: target, message: body });
    }
  }

  // -- lookups -------------------------------------------------------------------
  sessionForAgent(name: string): string | null {
    return (
      this.store.getSnapshot().members.find((m) => m.name === name)
        ?.sessionId ?? null
    );
  }

  kindForAgent(name: string): string {
    const member = this.store
      .getSnapshot()
      .members.find((m) => m.name === name);
    if (!member) return "other";
    // Live member rows carry kind ("human"/"agent") separate from the
    // harness field — humans are humans regardless of transport.
    if (member.kind === "human") return "human";
    return member.agent ?? "other";
  }

  /** nexus project ↔ Lens project mapping: lands with the projects-store
   * read on the platform ctx; until then everything is "global"/untagged. */
  projectForThread(_name: string): string | null {
    return null;
  }

  projectForAgent(_name: string): string | null {
    return null;
  }
}

function conversationTitle(mode: ConversationMode, target: string): string {
  if (mode === "thread") return `# ${target}`;
  if (mode === "dm") return `\u2709 ${target}`;
  return target;
}
