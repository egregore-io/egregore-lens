// Allowance readings for the Manager: one account's two windows as a
// "72% · 54%" line, a two-layer meter (week, then the short window) and the
// time left before each window resets.
import { BarFill } from "@/ui/design/motion/Rolls";
import type { ReactNode } from "react";
import type { AccountView, AllowanceWindowView } from "../nexusManagerApi";

export type WindowReading = {
  label: string;
  /** Percent left, or null when unreported, elapsed or unreadable. */
  value: number | null;
  /** Seconds until reset, or null when unknown. */
  resetIn: number | null;
};

function readWindow(w: AllowanceWindowView, now: number): WindowReading {
  const reset = w.resetsAt ? Date.parse(w.resetsAt) / 1000 : NaN;
  const elapsed = Number.isFinite(reset) && reset <= now;
  const value =
    !elapsed && typeof w.percentLeft === "number" && Number.isFinite(w.percentLeft)
      ? Math.min(100, Math.max(0, w.percentLeft))
      : null;
  return {
    label: shortWindowLabel(w),
    value,
    resetIn: Number.isFinite(reset) && !elapsed ? reset - now : null,
  };
}

/** "Weekly" → "Week", "5-hour" → "5h". */
export function shortWindowLabel(w: Pick<AllowanceWindowView, "label" | "weekly">) {
  if (w.weekly) return "Week";
  const hours = /(\d+)\s*-?\s*h(?:ou)?r?s?\b/i.exec(w.label);
  return hours ? `${hours[1]}h` : w.label;
}

/** The weekly window first, then the first shorter window. */
export function accountWindows(account: AccountView, now: number) {
  const windows = account.usage.windows;
  const week = windows.find((w) => w.weekly) ?? null;
  const short = windows.find((w) => !w.weekly) ?? null;
  return {
    week: week ? readWindow(week, now) : null,
    short: short ? readWindow(short, now) : null,
  };
}

/** Lowest percent left across an account's readable windows. */
export function lowestReading(account: AccountView, now: number) {
  const { week, short } = accountWindows(account, now);
  const rows = [week, short].filter(
    (r): r is WindowReading => r !== null && r.value !== null,
  );
  if (!rows.length) return null;
  return rows.reduce((low, r) => (r.value! < low.value! ? r : low));
}

export function hasReading(account: AccountView, now: number) {
  return lowestReading(account, now) !== null;
}

/** "3d 12h", "2h 14m", "42m". */
export function resetIn(seconds: number) {
  const n = Math.max(0, Math.floor(seconds));
  const d = Math.floor(n / 86400);
  const h = Math.floor((n % 86400) / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${Math.max(1, m)}m`;
}

/** "42 min", "2 h 14 min", "1 d 7 h" for eyebrows. */
export function resetInWords(seconds: number) {
  return resetIn(seconds)
    .replace(/(\d+)d/, "$1 d")
    .replace(/(\d+)h/, "$1 h")
    .replace(/(\d+)m$/, "$1 min");
}

/** "2 minutes ago", "Just now". */
export function agoWords(iso: string | null | undefined, nowMs = Date.now()) {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.floor(Math.max(0, nowMs - at) / 60000);
  if (minutes < 1) return "Just now";
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  return unit(Math.floor(hours / 24), "day");
}

function percent(r: WindowReading | null) {
  return r && r.value !== null ? `${Math.round(r.value)}%` : "–";
}

function windowLine(r: WindowReading | null) {
  if (!r) return null;
  return `${r.label} · ${r.resetIn === null ? "Reset unknown" : resetIn(r.resetIn)}`;
}

/** Two-layer meter: the weekly window, with the short window under it. */
export function AllowanceMeter({
  account,
  now,
}: {
  account: AccountView;
  now: number;
}) {
  const { week, short } = accountWindows(account, now);
  const stale = account.usage.stale || undefined;
  return (
    <span className="nx-meter" data-stale={stale} aria-hidden="true">
      {week?.value != null ? (
        <BarFill data-window="week" percent={week.value} />
      ) : null}
      {short?.value != null ? (
        <BarFill data-window="five-hours" percent={short.value} />
      ) : null}
    </span>
  );
}

/** One account's reading: name and both percents, the meter, reset times. */
export function AllowanceReading({
  account,
  now,
  title,
}: {
  account: AccountView;
  now: number;
  title?: ReactNode;
}) {
  const { week, short } = accountWindows(account, now);
  const first = week ?? short;
  const second = week ? short : null;
  const summary = [first, second]
    .filter(Boolean)
    .map((r) => `${r!.label} ${percent(r)} left`)
    .join(", ");
  return (
    <div
      className="nx-reading"
      data-account-ref={account.id}
      role="group"
      aria-label={`${account.label}: ${summary || "no reading"}`}
    >
      <div className="nx-reading-line">
        <b>{title ?? account.label}</b>
        <span>
          {account.usage.stale ? "Last known " : ""}
          {[first, second].filter(Boolean).map(percent).join(" · ") || "–"}
        </span>
      </div>
      <AllowanceMeter account={account} now={now} />
      <div className="nx-reading-line nx-reading-muted">
        <span>{windowLine(first)}</span>
        <span>{windowLine(second)}</span>
      </div>
    </div>
  );
}
