/** "00:53" today, "Yesterday, 23:20", "3 Dec, 14:20". */
export function dayClock(when: number, now = Date.now()): string {
  const at = new Date(when);
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (when >= midnight.getTime()) return time;
  midnight.setDate(midnight.getDate() - 1);
  if (when >= midnight.getTime()) return `Yesterday, ${time}`;
  const year = at.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return `${at.toLocaleDateString([], { day: "numeric", month: "short", ...year })}, ${time}`;
}
