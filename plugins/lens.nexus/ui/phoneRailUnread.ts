import { phoneCacheActive, phoneRead, phoneWrite, subscribePhoneCacheReset } from "@/lib/phoneCache";
import type { RailConversation, RailSeenAnchor, RailUnreadMark } from "./railUnread";
import type { NexusSessionStreamMutation, NexusStreamRow } from "./sessionStreamStore";
import { isRosterCurrentForAuthority, isThreadsCurrentForAuthority, type NexusSnapshot } from "./store";

type Notice = {
  kind?: string; gatewayUrl?: string; thread?: string; from?: string;
  messageId?: string; id?: string; ts?: number; at?: number; threadId?: string;
};
type Head = {
  at: number;
  id: string | null;
  unread: boolean;
};
type Evidence = {
  lane: RailConversation;
  threadId?: string;
  at: number;
  id: string;
  own: boolean;
  looking: boolean;
};
const LIMIT = 256;
const DOT: RailUnreadMark = { kind: "dot", atLeast: null };
const validTime = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;

export function newestPhoneOutput(rows: Iterable<NexusStreamRow>) {
  let newest: NexusStreamRow | undefined;
  for (const row of rows) {
    if (row.role !== "agent" || row.tool || row.channel || !row.text || !row.id || !validTime(row.when)) continue;
    if (!newest || newest.when <= row.when) newest = row;
  }
  return newest?.id ? { id: newest.id, when: newest.when } : null;
}

/** The phone keeps inactive pages mounted. Observe the pane's containers
 * and the navigation overlay, not transcript DOM changes on each token. */
export function watchPhoneRailVisibility(pane: HTMLElement, notify: (visible: boolean) => void) {
  let rafId = 0;
  let lastDrawn = false;
  const isCovered = () =>
    Boolean(pane.closest("[hidden], [inert], [aria-hidden=true]")) ||
    Boolean(pane.ownerDocument.querySelector('[data-region="left"][data-narrow-overlay="true"]'));
  const update = () => {
    rafId = 0;
    if (!pane.isConnected) {
      lastDrawn = false;
      notify(false);
      return;
    }
    if (isCovered()) {
      notify(false);
      return;
    }
    lastDrawn = pane.getClientRects().length > 0;
    notify(lastDrawn);
  };
  const schedule = () => {
    if (rafId) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(update);
    } else {
      update();
    }
  };
  const changes = new MutationObserver((records) => {
    // Visibility-toggling attributes (hidden/inert/aria-hidden/data-narrow-overlay)
    // update immediately without forcing layout when covered; when uncovered
    // and previously drawn, reuse lastDrawn and re-verify geometry on the next
    // rAF so chat-switch mutations never trigger synchronous mid-click
    // getClientRects() reflows (T-1909).
    let hasImmediate = false;
    for (const record of records) {
      if (record.type === "attributes") {
        const attr = record.attributeName;
        if (attr === "hidden" || attr === "inert" || attr === "aria-hidden" || attr === "data-narrow-overlay") {
          hasImmediate = true;
          break;
        }
      }
    }
    if (hasImmediate) {
      if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (!pane.isConnected) {
        lastDrawn = false;
        notify(false);
        return;
      }
      if (isCovered()) {
        notify(false);
        return;
      }
      if (lastDrawn) {
        notify(true);
        schedule();
        return;
      }
      schedule();
    } else {
      schedule();
    }
  });
  const docEl = pane.ownerDocument.documentElement;
  for (let node = pane.parentElement; node; node = node.parentElement) {
    // Skip style/class on <html> (CSS custom property writes on :root never hide the pane).
    const attrs =
      node === docEl
        ? ["hidden", "inert", "aria-hidden"]
        : ["hidden", "inert", "aria-hidden", "style", "class"];
    changes.observe(node, { childList: node !== docEl, attributeFilter: attrs });
  }
  const rail = pane.ownerDocument.querySelector('[data-region="left"]');
  if (rail) changes.observe(rail, { attributeFilter: ["data-narrow-overlay"] });
  update();
  return () => {
    if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    changes.disconnect();
  };
}

function binding(snapshot: NexusSnapshot, c: RailConversation, threadId?: string) {
  if (snapshot.hydratedFromCache) return null;
  if (c.kind === "thread") {
    if (!isThreadsCurrentForAuthority(snapshot) || c.name === "ticket-updates") return null;
    const rows = snapshot.threads.filter((row) => row.name === c.name);
    if (rows.length !== 1 || !rows[0].threadId?.trim() || (threadId && rows[0].threadId !== threadId)) return null;
    return JSON.stringify(["thread", c.name, rows[0].threadId]);
  }
  // Project agent links resolve local lanes only. Never join by display name.
  if (!isRosterCurrentForAuthority(snapshot) || !snapshot.members.some((member) =>
    !member.node && !member.remote && member.agentId === c.agentId && member.sessionId === c.sessionId)) return null;
  return JSON.stringify(["agent", c.agentId, c.sessionId]);
}

/** Phone-only, scoped, best-effort projection. No invoke or history dependency:
 * a missing push cannot become an exact count. Persist watermarks, not rows. */
export class PhoneRailUnread {
  private readonly heads = new Map<string, Head>();
  private readonly textRows = new Map<string, number>();
  private pending: Evidence[] = [];
  private generation = 0;
  private cacheKey: string | null = null;
  private loading = false;
  private dirty = false;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly unsubscribe: () => void;
  private readonly flush = () => this.save();

  constructor(private readonly snapshot: () => NexusSnapshot, private readonly changed: () => void) {
    window.addEventListener("pagehide", this.flush);
    document.addEventListener("visibilitychange", this.flush);
    this.unsubscribe = subscribePhoneCacheReset(() => {
      this.clear();
      this.changed();
    });
  }

  private clear() {
    this.generation++;
    this.heads.clear();
    this.textRows.clear();
    this.pending = [];
    this.cacheKey = null;
    this.loading = this.dirty = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  dispose() {
    window.removeEventListener("pagehide", this.flush);
    document.removeEventListener("visibilitychange", this.flush);
    this.unsubscribe();
    this.save();
    this.clear();
  }

  source(connected: boolean) {
    this.save();
    this.clear();
    if (!connected || !phoneCacheActive()) return;
    const status = this.snapshot().status!;
    const key = this.cacheKey = JSON.stringify(["rail-v1", window.location.origin, status.gatewayUrl,
      status.localOperatorName, status.localOperatorProject]);
    const generation = this.generation;
    this.loading = true;
    void phoneRead<[string, Head][]>(key).catch(() => undefined).then((saved) => {
      if (generation !== this.generation || !phoneCacheActive()) return;
      if (Array.isArray(saved)) {
        for (const pair of saved.slice(-LIMIT)) {
          if (!Array.isArray(pair)) continue;
          const [lane, head] = pair;
          if (typeof lane !== "string" || !head || !Number.isSafeInteger(head.at) || head.at < 0 ||
              !(head.id === null || typeof head.id === "string") ||
              typeof head.unread !== "boolean" || (head.unread && !head.id)) continue;
          const pending = this.heads.get(lane);
          if (!pending || (pending.at !== 0 && pending.at < head.at) ||
              (pending.id === head.id && pending.at === head.at && pending.unread)) {
            this.heads.set(lane, head);
          } else if (pending.at === 0) {
            // An attended agent view was seen while its cached head was loading.
            this.heads.set(lane, { ...head, unread: false });
          }
        }
        while (this.heads.size > LIMIT) this.heads.delete(this.heads.keys().next().value!);
      }
      this.loading = false;
      this.changed();
      this.save();
    });
  }

  private save() {
    if (this.loading || !this.dirty || !this.cacheKey || !phoneCacheActive()) return;
    this.dirty = false;
    void phoneWrite(this.cacheKey, [...this.heads]).catch(() => {});
  }

  private set(key: string, head: Head) {
    const old = this.heads.get(key);
    this.heads.delete(key);
    this.heads.set(key, head);
    while (this.heads.size > LIMIT) this.heads.delete(this.heads.keys().next().value!);
    if (this.cacheKey) {
      this.dirty = true;
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.save();
      }, 100);
    }
    if ((old?.unread ?? false) !== head.unread) this.changed();
  }

  // Status proves the viewer first. Keep bounded, body-free notices only
  // within that epoch until the roster can prove their exact destinations.
  // Neither a thread timestamp nor a transcript sequence identifies a sender.
  roster() {
    if (!this.pending.length) return;
    for (const event of this.pending.splice(0)) this.accept(event);
  }

  private accept(event: Evidence) {
    const snapshot = this.snapshot();
    if (snapshot.gatewayOffline) return;
    if (snapshot.hydratedFromCache || !(event.lane.kind === "thread"
        ? isThreadsCurrentForAuthority(snapshot) : isRosterCurrentForAuthority(snapshot))) {
      this.pending.push(event);
      if (this.pending.length > LIMIT) this.pending.shift();
      return;
    }
    const bound = binding(snapshot, event.lane, event.threadId);
    if (!bound) return;
    const prior = this.heads.get(bound);
    const { at, id, own, looking } = event;
    if (prior && (prior.at > at || prior.id === id)) return;
    this.set(bound, { at, id, unread: !looking && (!own || !!prior?.unread) });
  }

  mark(c: RailConversation) {
    const bound = binding(this.snapshot(), c);
    return bound && this.heads.get(bound)?.unread ? DOT : null;
  }

  seen(c: RailConversation, anchor?: RailSeenAnchor, shown?: { id: string; when: number }) {
    const bound = binding(this.snapshot(), c);
    if (!bound) return;
    const prior = this.heads.get(bound);
    if (anchor?.kind === "thread") {
      if (!validTime(anchor.when) || (prior && prior.at > anchor.when)) return;
      this.set(bound, { at: anchor.when, id: anchor.messageId, unread: false });
    } else if (shown) {
      if (!validTime(shown.when) || !shown.id ||
          (prior && (prior.at > shown.when || (prior.at === shown.when && prior.id !== shown.id)))) return;
      this.set(bound, { at: shown.when, id: shown.id, unread: false });
    } else if (prior?.unread || this.loading) {
      this.set(bound, { at: prior?.at ?? 0, id: prior?.id ?? null, unread: false });
    }
  }

  pushMessage(event: Notice, looking: boolean) {
    const snapshot = this.snapshot();
    if (event.kind !== "message" || !event.thread || event.gatewayUrl !== snapshot.status?.gatewayUrl) return;
    const at = event.ts ?? event.at;
    const id = event.messageId ?? event.id;
    if (!validTime(at) || typeof id !== "string" || !id || typeof event.from !== "string" || !event.from.trim()) return;
    const threadId = event.threadId ?? snapshot.threads.find(row => row.name === event.thread)?.threadId ?? undefined;
    const own = event.from === snapshot.status?.localOperatorName;
    this.accept({ lane: { kind: "thread", name: event.thread }, threadId, at, id, own, looking });
  }

  pushSession(event: NexusSessionStreamMutation, looking: boolean) {
    if (event.node || !event.agentId || !event.runtimeSessionId ||
        event.gateway !== this.snapshot().status?.gatewayUrl) return;
    const row = event.row;
    const id = row?.id ?? event.rowId;
    if (!id) return;
    const rowKey = JSON.stringify([event.agentId, event.runtimeSessionId, id]);
    let at: number;
    if (event.op === "upsert" && row) {
      if (row.role !== "agent" || row.channel || row.tool || !validTime(row.when)) return;
      at = row.when;
      if (!row.text) { // Streaming starts with an empty row. Admit its first text delta only.
        this.textRows.set(rowKey, at);
        if (this.textRows.size > LIMIT) this.textRows.delete(this.textRows.keys().next().value!);
        return;
      }
    } else if (event.op === "append_text" && event.delta) {
      const start = this.textRows.get(rowKey);
      if (!start) return;
      at = start;
    } else return;
    this.textRows.delete(rowKey);
    this.accept({ lane: { kind: "agent", agentId: event.agentId, sessionId: event.runtimeSessionId },
      at, id, own: false, looking });
  }
}
