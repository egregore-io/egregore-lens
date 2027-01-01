// Pure calendar-day and wording helpers for Settings > Nexus > Records.

/**
 * Format an archive run timestamp relative to `nowMs` using local calendar days
 * (never elapsed 24h windows):
 * - Today before 06:00: "Last night, HH:MM"
 * - Today 06:00 or later: "Today, HH:MM"
 * - Yesterday: "Yesterday, HH:MM"
 * - Earlier: "<N> nights ago"
 */
export function formatArchiveWhen(atMs, nowMs = Date.now()) {
  const runDate = new Date(atMs);
  const refDate = new Date(nowMs);
  const runDay = new Date(runDate.getFullYear(), runDate.getMonth(), runDate.getDate());
  const refDay = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
  const dayDiff = Math.round((refDay.getTime() - runDay.getTime()) / 86_400_000);
  const hh = String(runDate.getHours()).padStart(2, "0");
  const mm = String(runDate.getMinutes()).padStart(2, "0");
  if (dayDiff <= 0) {
    return runDate.getHours() < 6 ? `Last night, ${hh}:${mm}` : `Today, ${hh}:${mm}`;
  }
  if (dayDiff === 1) {
    return `Yesterday, ${hh}:${mm}`;
  }
  return `${dayDiff} nights ago`;
}

/**
 * Build honest copy for the "Last archived" row and its right-hand timestamp.
 * On failure, the right-hand value shows the last run that succeeded (or null
 * when Nexus does not report it), never the failed run's timestamp.
 */
export function describeLastArchiveRun(lastRun, lastOkAtMs = null, nowMs = Date.now()) {
  if (!lastRun) {
    return {
      text: "The first time is tonight. If the computer is off, it happens at the next start.",
      value: "Not yet",
      failed: false,
    };
  }
  if (!lastRun.ok) {
    const failWhen = formatArchiveWhen(lastRun.atMs, nowMs);
    const reason = (lastRun.error && String(lastRun.error).trim()) || "the archive could not finish";
    return {
      text: `${failWhen} it failed: ${reason}. Nothing was lost, the entries are still in the log.`,
      value: typeof lastOkAtMs === "number" && Number.isFinite(lastOkAtMs)
        ? formatArchiveWhen(lastOkAtMs, nowMs)
        : null,
      failed: true,
    };
  }
  const rows = typeof lastRun.archivedRows === "number" && Number.isFinite(lastRun.archivedRows)
    ? lastRun.archivedRows
    : null;
  let text = "";
  if (rows === 0) {
    text = "No older entries needed archiving.";
  } else if (rows === 1) {
    text = "1 entry went into the archive.";
  } else if (rows !== null) {
    text = `${rows.toLocaleString()} entries went into the archive.`;
  }
  return {
    text,
    value: formatArchiveWhen(lastRun.atMs, nowMs),
    failed: false,
  };
}
