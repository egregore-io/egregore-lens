const onPhone = () => typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone");
const AT_THE_DESK: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };

/** The time as the phone itself writes it, "9:12" or "9:12 AM". At the desk each place keeps its own form. */
export function timeOfDay(at: number | Date, desk = AT_THE_DESK, deskLocale?: string): string {
  return new Date(at).toLocaleTimeString(onPhone() ? [] : deskLocale, timeParts(desk));
}
/** The same inside a longer date. */
export const timeParts = (desk = AT_THE_DESK): Intl.DateTimeFormatOptions => onPhone() ? { hour: "numeric", minute: "2-digit" } : desk;

/** "00:53" today, "Yesterday, 23:20", "3 Dec, 14:20". */
export function dayClock(when: number, now = Date.now()): string {
  const at = new Date(when);
  const time = timeOfDay(at);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (when >= midnight.getTime()) return time;
  midnight.setDate(midnight.getDate() - 1);
  if (when >= midnight.getTime()) return `Yesterday, ${time}`;
  const year = at.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" as const };
  return `${at.toLocaleDateString([], { day: "numeric", month: "short", ...year })}, ${time}`;
}
