// T-1758: Silence for repeating conversation status banners.
//
// Dismiss hides one banner in one chat (Conversation.tsx keeps it in the
// pane's own state). Silence hides a KIND of status banner in every chat:
// all panes, tiles and the phone layout read this one Lens-wide record.
//
// A silence is "until it changes" (bound to the state signature it was set
// on: it ends when that chat's state moves away from the signature or the
// condition clears) or timed ("for 1 hour", "for today").
//
// Persistence follows the T-1724 pattern: localStorage carries the record
// across launches, and once this session has written a value the in-memory
// copy wins, so a denied read, a quota-failed write or a stale stored value
// never brings a silenced banner back within the session.
import { createContext, useContext, useEffect, useSyncExternalStore } from "react";

export type SilenceableBannerKind = "recording-paused" | "history-outage" | "live-queue";
export type BannerSilenceMode = "until-change" | "hour" | "today";

export const SILENCEABLE_BANNER_KINDS: readonly SilenceableBannerKind[] = [
  "recording-paused",
  "history-outage",
  "live-queue",
];

export const BANNER_KIND_LABELS: Record<SilenceableBannerKind, string> = {
  "recording-paused": "Recording paused",
  "history-outage": "History unavailable",
  "live-queue": "Live queue unavailable",
};

export type BannerSilence = Readonly<{
  kind: SilenceableBannerKind;
  mode: BannerSilenceMode;
  /** The state signature the silence was set on (used by "until-change"). */
  signature: string;
  /** Epoch ms the silence ends; null for "until-change". */
  until: number | null;
  silencedAt: number;
}>;

export type BannerSilences = Readonly<Partial<Record<SilenceableBannerKind, BannerSilence>>>;

export const BANNER_SILENCE_STORAGE_KEY = "lens.nexus.bannerSilence.v2";
const HOUR_MS = 60 * 60 * 1000;

function isKind(value: unknown): value is SilenceableBannerKind {
  return typeof value === "string" && (SILENCEABLE_BANNER_KINDS as readonly string[]).includes(value);
}

function isMode(value: unknown): value is BannerSilenceMode {
  return value === "until-change" || value === "hour" || value === "today";
}

export function normalizeBannerSilences(input: unknown): BannerSilences {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {};
  const out: Partial<Record<SilenceableBannerKind, BannerSilence>> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!isKind(key) || typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    if (!isMode(entry.mode) || typeof entry.signature !== "string") continue;
    const until = typeof entry.until === "number" && Number.isFinite(entry.until) ? entry.until : null;
    if (entry.mode !== "until-change" && until === null) continue;
    out[key] = {
      kind: key,
      mode: entry.mode,
      signature: entry.signature,
      until: entry.mode === "until-change" ? null : until,
      silencedAt: typeof entry.silencedAt === "number" ? entry.silencedAt : 0,
    };
  }
  return out;
}

/** Start of the next local day: "For today" ends at local midnight. */
export function endOfLocalDay(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

export function silenceUntil(mode: BannerSilenceMode, now: number): number | null {
  if (mode === "hour") return now + HOUR_MS;
  if (mode === "today") return endOfLocalDay(now);
  return null;
}

/** Whether a banner of `kind` in state `signature` is silenced at `now`. */
export function isBannerSilenced(
  silences: BannerSilences,
  kind: SilenceableBannerKind,
  signature: string,
  now: number,
): boolean {
  const silence = silences[kind];
  if (!silence) return false;
  if (silence.mode === "until-change") return silence.signature === signature;
  return silence.until !== null && silence.until > now;
}

// --- The Lens-wide store ----------------------------------------------------
//
// The authority is the Nexus plugin backend (`banner_silence_get/_set`, a JSON
// record in the plugin's storage dir on the Lens host): every desktop window
// and the phone (through the mobile peer) read and write that one record.
// Each client keeps a local copy as cache and fallback: localStorage across
// launches, and the in-memory copy wins once written this session (T-1724).
// While the backend is unreachable silence still works locally; unsent
// changes are pushed when it is back. Per kind, the newer `updatedAt` wins;
// an Unsilence is a tombstone (`silence: null`) so it propagates too.

export type BannerSilenceEntry = Readonly<{ silence: BannerSilence | null; updatedAt: number }>;
export type BannerSilenceRecord = Readonly<Partial<Record<SilenceableBannerKind, BannerSilenceEntry>>>;

export type BannerSilenceBackend = Readonly<{
  invoke<T = unknown>(verb: string, args?: Record<string, unknown>, options?: { read?: boolean }): Promise<T>;
}>;

export type BannerSilenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const SYNC_INTERVAL_MS = 30_000;

export function normalizeBannerSilenceRecord(input: unknown): BannerSilenceRecord {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return {};
  const out: Partial<Record<SilenceableBannerKind, BannerSilenceEntry>> = {};
  for (const kind of SILENCEABLE_BANNER_KINDS) {
    const raw = (input as Record<string, unknown>)[kind];
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const updatedAt = entry.updatedAt;
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0) continue;
    if (entry.silence === null || entry.silence === undefined) {
      out[kind] = { silence: null, updatedAt };
      continue;
    }
    const silence = normalizeBannerSilences({ [kind]: entry.silence })[kind];
    if (silence) out[kind] = { silence, updatedAt };
  }
  return out;
}

/** Per kind, the entry with the newer `updatedAt` wins (ties keep `current`). */
export function mergeBannerSilenceRecords(
  current: BannerSilenceRecord,
  incoming: BannerSilenceRecord,
): BannerSilenceRecord {
  let changed = false;
  const next: Partial<Record<SilenceableBannerKind, BannerSilenceEntry>> = { ...current };
  for (const kind of SILENCEABLE_BANNER_KINDS) {
    const entry = incoming[kind];
    if (!entry) continue;
    const held = next[kind];
    if (!held || entry.updatedAt > held.updatedAt) {
      next[kind] = entry;
      changed = true;
    }
  }
  return changed ? next : current;
}

function silencesOf(record: BannerSilenceRecord, now: number): BannerSilences {
  const out: Partial<Record<SilenceableBannerKind, BannerSilence>> = {};
  for (const kind of SILENCEABLE_BANNER_KINDS) {
    const silence = record[kind]?.silence;
    if (!silence) continue;
    if (silence.mode !== "until-change" && (silence.until ?? 0) <= now) continue;
    out[kind] = silence;
  }
  return out;
}

export class BannerSilenceStore {
  private record: BannerSilenceRecord | undefined;
  private view: BannerSilences = {};
  /** Kinds changed here and not yet acknowledged by the backend. */
  private readonly unsent = new Set<SilenceableBannerKind>();
  private readonly listeners = new Set<() => void>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private backend: BannerSilenceBackend | null = null;
  private syncing: Promise<void> | null = null;
  private resync = false;
  private lastStamp = 0;

  constructor(private readonly storage: () => BannerSilenceStorage | null = defaultStorage) {}

  // -- local cache ----------------------------------------------------------

  private readLocal(): BannerSilenceRecord {
    try {
      const raw = this.storage()?.getItem(BANNER_SILENCE_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as { record?: unknown; unsent?: unknown };
      const record = normalizeBannerSilenceRecord(parsed.record);
      if (Array.isArray(parsed.unsent)) {
        for (const kind of parsed.unsent) if (isKind(kind) && record[kind]) this.unsent.add(kind);
      }
      return record;
    } catch {
      return {};
    }
  }

  private persist(): void {
    const record = this.record ?? {};
    try {
      const storage = this.storage();
      if (!storage) return;
      if (Object.keys(record).length === 0) storage.removeItem(BANNER_SILENCE_STORAGE_KEY);
      else storage.setItem(BANNER_SILENCE_STORAGE_KEY, JSON.stringify({ record, unsent: [...this.unsent] }));
    } catch {
      // Persistence is best-effort; this session keeps `record`.
    }
  }

  private ensureLoaded(): BannerSilenceRecord {
    if (this.record === undefined) {
      this.record = this.readLocal();
      this.observe(this.record);
      this.refreshView();
    }
    return this.record;
  }

  private refreshView(): void {
    const next = silencesOf(this.record ?? {}, Date.now());
    const same = SILENCEABLE_BANNER_KINDS.every((kind) => this.view[kind] === next[kind]);
    if (!same) this.view = next;
    this.scheduleExpiry();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private scheduleExpiry(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    let nearest: number | null = null;
    for (const kind of SILENCEABLE_BANNER_KINDS) {
      const until = this.view[kind]?.until;
      if (typeof until === "number" && (nearest === null || until < nearest)) nearest = until;
    }
    if (nearest === null) return;
    const delay = Math.max(0, Math.min(nearest - Date.now(), 2 ** 31 - 1));
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      const before = this.view;
      this.refreshView();
      if (this.view !== before) this.notify();
    }, delay);
  }

  private apply(record: BannerSilenceRecord): void {
    if (record === this.record) return;
    this.observe(record);
    this.record = record;
    this.persist();
    const before = this.view;
    this.refreshView();
    if (this.view !== before) this.notify();
  }

  /** Raise the stamp floor to every updatedAt seen (local or synced). */
  private observe(record: BannerSilenceRecord): void {
    for (const kind of SILENCEABLE_BANNER_KINDS) {
      const seen = record[kind]?.updatedAt;
      if (typeof seen === "number" && seen > this.lastStamp) this.lastStamp = seen;
    }
  }

  /**
   * A Lamport-style stamp: above this device's clock when it is ahead, and
   * always above every updatedAt seen and the entry it replaces, so a local
   * write (Unsilence, an "until it changes" clear) wins over what it saw even
   * when this device's clock runs behind the one that wrote it.
   */
  private stamp(now: number, replaces: number): number {
    this.lastStamp = Math.max(now, this.lastStamp + 1, replaces + 1);
    return this.lastStamp;
  }

  private writeLocal(kind: SilenceableBannerKind, silence: BannerSilence | null, now: number): void {
    const current = this.ensureLoaded();
    this.unsent.add(kind);
    const updatedAt = this.stamp(now, current[kind]?.updatedAt ?? 0);
    this.apply({ ...current, [kind]: { silence, updatedAt } });
    void this.sync();
  }

  // -- public API -----------------------------------------------------------

  read = (): BannerSilences => {
    this.ensureLoaded();
    return this.view;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.ensureLoaded();
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  silence(kind: SilenceableBannerKind, mode: BannerSilenceMode, signature: string, now: number = Date.now()): void {
    this.writeLocal(kind, { kind, mode, signature, until: silenceUntil(mode, now), silencedAt: now }, now);
  }

  unsilence(kind: SilenceableBannerKind, now: number = Date.now()): void {
    if (!this.ensureLoaded()[kind]?.silence) return;
    this.writeLocal(kind, null, now);
  }

  /** A chat saw its `kind` state move from `previous` to `next` (null: cleared). */
  noteStateChange(kind: SilenceableBannerKind, previous: string, next: string | null): void {
    if (previous === next) return;
    const silence = this.ensureLoaded()[kind]?.silence;
    if (!silence || silence.mode !== "until-change" || silence.signature !== previous) return;
    this.unsilence(kind);
  }

  /** Another window wrote the local cache (storage event). */
  reloadLocal(): void {
    this.unsent.clear();
    this.record = undefined;
    const before = this.view;
    this.ensureLoaded();
    if (this.view !== before) this.notify();
  }

  /** Use this plugin backend as the shared authority (null: local only). */
  connect(backend: BannerSilenceBackend | null): void {
    this.backend = backend;
    if (backend) void this.sync();
  }

  /**
   * Push unsent local changes, then read the shared record and merge it.
   * Failures leave the local copy in charge; the next sync retries.
   */
  sync(): Promise<void> {
    if (!this.backend) return Promise.resolve();
    if (this.syncing) {
      this.resync = true;
      return this.syncing;
    }
    const run = async () => {
      do {
        this.resync = false;
        const backend = this.backend;
        if (!backend) return;
        this.ensureLoaded();
        try {
          let shared: unknown;
          const pending = [...this.unsent];
          if (pending.length) {
            const entries: Record<string, BannerSilenceEntry> = {};
            for (const kind of pending) {
              const entry = this.record?.[kind];
              if (entry) entries[kind] = entry;
            }
            const result = await backend.invoke<{ entries?: unknown }>("banner_silence_set", { entries });
            for (const kind of pending) {
              // Acknowledged unless changed again while the write was in flight.
              if (this.record?.[kind] === entries[kind]) this.unsent.delete(kind);
            }
            shared = result?.entries;
          } else {
            const result = await backend.invoke<{ entries?: unknown }>("banner_silence_get", {}, { read: true });
            shared = result?.entries;
          }
          this.apply(mergeBannerSilenceRecords(this.ensureLoaded(), normalizeBannerSilenceRecord(shared)));
          this.persist();
        } catch {
          // Backend unreachable: keep working locally; retry on the next sync.
          return;
        }
      } while (this.resync);
    };
    this.syncing = run().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  /** Tests only: forget the session copy (the next read goes to storage). */
  resetForTest(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.record = undefined;
    this.view = {};
    this.unsent.clear();
    this.backend = null;
    this.lastStamp = 0;
    this.notify();
  }
}

function defaultStorage(): BannerSilenceStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The Lens-wide store this client uses. */
export const bannerSilenceStore = new BannerSilenceStore();

let storageListenerInstalled = false;
let syncTriggersInstalled = false;

function installLocalTriggers(): void {
  if (typeof window === "undefined") return;
  if (!storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.key === null || event.key === BANNER_SILENCE_STORAGE_KEY) bannerSilenceStore.reloadLocal();
    });
  }
}

/**
 * Bind the Lens-wide store to this plugin's backend. Re-reads the shared
 * record on focus, on reconnect and every 30 s while visible, so a silence
 * set on another device arrives without a reload. Returns the disconnect.
 */
export function connectBannerSilenceBackend(backend: BannerSilenceBackend): () => void {
  installLocalTriggers();
  bannerSilenceStore.connect(backend);
  if (typeof window === "undefined" || syncTriggersInstalled) {
    return () => bannerSilenceStore.connect(null);
  }
  syncTriggersInstalled = true;
  const sync = () => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") void bannerSilenceStore.sync();
  };
  window.addEventListener("focus", sync);
  window.addEventListener("online", sync);
  document.addEventListener("visibilitychange", sync);
  const timer = setInterval(sync, SYNC_INTERVAL_MS);
  return () => {
    bannerSilenceStore.connect(null);
    window.removeEventListener("focus", sync);
    window.removeEventListener("online", sync);
    document.removeEventListener("visibilitychange", sync);
    clearInterval(timer);
    syncTriggersInstalled = false;
  };
}

const BannerSilenceContext = createContext<BannerSilenceStore>(bannerSilenceStore);
export const BannerSilenceProvider = BannerSilenceContext.Provider;

export function useBannerSilenceStore(): BannerSilenceStore {
  return useContext(BannerSilenceContext);
}

export function readBannerSilences(): BannerSilences {
  installLocalTriggers();
  return bannerSilenceStore.read();
}

export function silenceBannerKind(
  kind: SilenceableBannerKind,
  mode: BannerSilenceMode,
  signature: string,
  now: number = Date.now(),
): void {
  bannerSilenceStore.silence(kind, mode, signature, now);
}

export function unsilenceBannerKind(kind: SilenceableBannerKind): void {
  bannerSilenceStore.unsilence(kind);
}

/** The live silences of this client's store; re-renders on change and expiry. */
export function useBannerSilences(): BannerSilences {
  installLocalTriggers();
  const store = useBannerSilenceStore();
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

/** Tests only: forget the session copy of the Lens-wide store. */
export function resetBannerSilencesForTest(): void {
  bannerSilenceStore.resetForTest();
}

// --- Silenced banners present in a frame (for its header dot) ----------------

export type SilencedBannerEntry = Readonly<{
  kind: SilenceableBannerKind;
  /** The banner's full message, shown when the dot is opened. */
  message: string;
}>;

const frameEntries = new Map<string, readonly SilencedBannerEntry[]>();
const frameListeners = new Set<() => void>();
let frameVersion = 0;

function notifyFrames(): void {
  frameVersion += 1;
  for (const listener of [...frameListeners]) listener();
}

function sameEntries(a: readonly SilencedBannerEntry[] | undefined, b: readonly SilencedBannerEntry[]): boolean {
  if (!a) return b.length === 0;
  return a.length === b.length && a.every((entry, index) =>
    entry.kind === b[index]!.kind && entry.message === b[index]!.message);
}

/**
 * Publish the silenced banners a conversation would otherwise show, under its
 * frame key, so the frame's header (desktop row and phone head) draws the dot.
 */
export function usePublishSilencedBanners(
  frameKey: string | null,
  entries: readonly SilencedBannerEntry[],
): void {
  const serialized = JSON.stringify(entries);
  useEffect(() => {
    if (!frameKey) return undefined;
    const next = JSON.parse(serialized) as SilencedBannerEntry[];
    if (!sameEntries(frameEntries.get(frameKey), next)) {
      if (next.length) frameEntries.set(frameKey, next);
      else frameEntries.delete(frameKey);
      notifyFrames();
    }
    return () => {
      if (frameEntries.delete(frameKey)) notifyFrames();
    };
  }, [frameKey, serialized]);
}

const EMPTY: readonly SilencedBannerEntry[] = [];

function subscribeFrames(listener: () => void): () => void {
  frameListeners.add(listener);
  return () => void frameListeners.delete(listener);
}

export function useSilencedBannersFor(frameKey: string | null): readonly SilencedBannerEntry[] {
  useSyncExternalStore(subscribeFrames, () => frameVersion, () => frameVersion);
  return (frameKey && frameEntries.get(frameKey)) || EMPTY;
}

/** Tests only. */
export function resetSilencedBannerFramesForTest(): void {
  frameEntries.clear();
  notifyFrames();
}
