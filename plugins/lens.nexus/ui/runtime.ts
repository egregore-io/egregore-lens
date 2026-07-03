// NexusUi — the plugin's shared runtime: store + navigation + identity +
// conversation data. Everything reaches the kernel exclusively through the
// frozen ctx.
import type { PluginContext } from "./plugin-api";
import { NexusStore } from "./store";

export type ConversationMode = "thread" | "session";

type HistoryRow = {
  key: string;
  author: string;
  authorKind: string;
  sessionId: string | null;
  mine: boolean;
  when: number;
  body: string;
};

const IDENTITY_KEY = "identity";

export class NexusUi {
  readonly store: NexusStore;
  private identityListeners = new Set<() => void>();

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
  openConversation(mode: ConversationMode, target: string | undefined): void {
    if (!target) return;
    this.ctx.nav.openSurface(
      "nexus-conversation",
      // ownsHeader: THREAD renders its own channel header → the tile frame
      // suppresses its redundant title. SESSION lanes are bare → keep the
      // tile title (agent name), like a regular chat.
      { mode, target, ownsHeader: mode === "thread" },
      { title: mode === "thread" ? `# ${target}` : target },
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
  ): Promise<readonly HistoryRow[]> {
    const me = this.identityName();
    if (mode === "thread") {
      const entries = await this.store.threadHistory(target);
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
      events: { role: string; from: string | null; when: number; text: string }[];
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
    }));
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

  async send(
    mode: ConversationMode,
    target: string,
    body: string,
  ): Promise<void> {
    if (mode === "thread") {
      await this.ctx.backend.invoke("post", { thread: target, message: body });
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
