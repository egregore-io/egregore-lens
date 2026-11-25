/**
 * Bounded in-memory channel history cache for instant channel switching (T-200).
 *
 * Keyed by `(gatewayUrl, channelName)` so another Gateway never sees cached
 * rows. Cleared when the active Gateway or operator identity changes.
 */

export type CachedReplyInfo =
  | {
      count: number;
      repliers: readonly string[];
      lastAt: number | null;
    }
  | readonly unknown[];

export type CachedHistoryRow = {
  key: string;
  messageId?: string | null;
  author: string;
  authorKind?: string;
  sessionId?: string | null;
  mine: boolean;
  when: number;
  summary?: string | null;
  body: string;
  presence?: string | null;
  currentWork?: string | null;
  model?: string | null;
  replies?: CachedReplyInfo | null;
};

const DEFAULT_CAPACITY = 64;

function repliesEqual(
  a: CachedReplyInfo | null | undefined,
  b: CachedReplyInfo | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length;
  }
  const left = a as { count: number; repliers: readonly string[]; lastAt: number | null };
  const right = b as { count: number; repliers: readonly string[]; lastAt: number | null };
  return (
    left.count === right.count &&
    left.lastAt === right.lastAt &&
    left.repliers.length === right.repliers.length
  );
}

export function channelRowsEqual<T extends CachedHistoryRow>(
  a: readonly T[] | null | undefined,
  b: readonly T[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key ||
      (left.messageId ?? null) !== (right.messageId ?? null) ||
      left.author !== right.author ||
      left.when !== right.when ||
      (left.summary ?? null) !== (right.summary ?? null) ||
      left.body !== right.body ||
      left.mine !== right.mine ||
      !repliesEqual(left.replies, right.replies)
    ) {
      return false;
    }
  }
  return true;
}

export class ChannelRowsCache<T extends CachedHistoryRow = CachedHistoryRow> {
  private readonly capacity: number;
  private readonly entries = new Map<string, readonly T[]>();

  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = Math.max(1, capacity);
  }

  private cacheKey(gatewayUrl: string, channel: string): string {
    return `${gatewayUrl}\0${channel}`;
  }

  get(gatewayUrl: string | null | undefined, channel: string): readonly T[] | null {
    if (!gatewayUrl || !channel) return null;
    const key = this.cacheKey(gatewayUrl, channel);
    const existing = this.entries.get(key);
    if (!existing) return null;
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(gatewayUrl: string | null | undefined, channel: string, rows: readonly T[]): readonly T[] {
    if (!gatewayUrl || !channel) return rows;
    const key = this.cacheKey(gatewayUrl, channel);
    const existing = this.entries.get(key);
    if (existing && channelRowsEqual(existing, rows)) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }
    this.entries.delete(key);
    this.entries.set(key, rows);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return rows;
  }

  clear(): void {
    this.entries.clear();
  }
}
