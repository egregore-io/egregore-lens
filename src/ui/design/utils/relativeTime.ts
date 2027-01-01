export type RelativeTimeInput = Date | number | string | null | undefined;

export interface FormatRelativeTimeOptions {
  now?: Date | number;
  dateFallbackAfterDays?: number;
  /** Compact M/D fallback (rail style); two-digit year only if not current. */
  shortDateFallback?: boolean;
  invalidFallback?: string | ((input: RelativeTimeInput) => string);
  missingFallback?: string;
  treatZeroAsMissing?: boolean;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;


export function formatRelativeTime(
  input: RelativeTimeInput,
  options: FormatRelativeTimeOptions = {},
): string {
  if (input == null || input === "") {
    return options.missingFallback ?? invalidFallback(input, options);
  }
  if (options.treatZeroAsMissing && input === 0) {
    return options.missingFallback ?? invalidFallback(input, options);
  }

  const timestamp = toTime(input);
  if (!Number.isFinite(timestamp)) {
    return invalidFallback(input, options);
  }

  const now = toTime(options.now ?? Date.now());
  const diff = now - timestamp;
  if (diff < MINUTE_MS) return "now";
  if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h`;

  const days = Math.floor(diff / DAY_MS);
  if (
    options.dateFallbackAfterDays != null &&
    days >= options.dateFallbackAfterDays
  ) {
    const date = new Date(timestamp);
    if (options.shortDateFallback) {
      // Compact rail-style date: M/D within the current year; the year is
      // only shown (two digits) when it differs.
      const sameYear = date.getFullYear() === new Date(now).getFullYear();
      return sameYear
        ? `${date.getMonth() + 1}/${date.getDate()}`
        : `${date.getMonth() + 1}/${date.getDate()}/${String(date.getFullYear()).slice(-2)}`;
    }
    return date.toLocaleDateString();
  }
  return `${days}d`;
}

/** As the lists say it: "Now", "4 min ago", "3 h ago", "Yesterday", a weekday
 * within the week, then the date. Takes seconds as well as milliseconds. */
export function relativeTimeWords(at: number, now = Date.now()): string {
  const timestamp = at < 1e11 ? at * 1000 : at;
  const deltaSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (deltaSec < 45) return "Now";
  const mins = Math.max(1, Math.round(deltaSec / 60));
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24 && new Date(timestamp).getDate() === new Date(now).getDate()) return `${hours} h ago`;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const days = Math.ceil((startOfToday.getTime() - timestamp) / 86_400_000);
  if (days <= 1) return "Yesterday";
  if (days < 7) return new Date(timestamp).toLocaleDateString(undefined, { weekday: "long" });
  return new Date(timestamp).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function toTime(input: Date | number | string): number {
  if (input instanceof Date) return input.getTime();
  if (typeof input === "number") return input;
  return new Date(input).getTime();
}

function invalidFallback(
  input: RelativeTimeInput,
  options: FormatRelativeTimeOptions,
): string {
  if (typeof options.invalidFallback === "function") {
    return options.invalidFallback(input);
  }
  if (options.invalidFallback != null) return options.invalidFallback;
  return "";
}
