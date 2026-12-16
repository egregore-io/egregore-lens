import { useEffect, useState } from "react";
import { Check, Clock } from "lucide-react";
import { FormField } from "@/ui/design/patterns/forms";
import { Button, Input, Select } from "@/ui/design/primitives/controls";
import { DetailPage, ListRow, PageHeader, Panel } from "./components/kit";
import { BackLink, dayStamp, machineTimeZone, zoneOption } from "./JobParts";

const days = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const choices = ["Daily", "Weekdays", ...days];
const short = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** The weekday codes nexus_sdk_jobs accepts (T-1528). */
export const WEEKDAY_CODES = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** True for an IANA zone this runtime knows. */
export function knownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function zoneChoices(...keep: string[]): string[] {
  const all = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  return [...new Set([...keep.filter(Boolean), "UTC", ...all])].sort((a, b) => a.localeCompare(b));
}

// "Mon, Wed, Fri at 09:00": several chosen days at one time.
function manyDays(value: string) {
  const match = /^([a-z]{3}(?:\s*,\s*[a-z]{3})+) at (\d{1,2}):(\d{2})$/i.exec(value.trim());
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59) return;
  const picked = match[1]!.split(",").map(d => short.findIndex(s => s.toLowerCase() === d.trim().toLowerCase()));
  if (picked.some(i => i < 0)) return;
  return { days: days.map((_, i) => picked.includes(i)), time: match[2]!.padStart(2, "0") + ":" + match[3] };
}

// Match the clock schedules accepted by nexus_sdk_jobs. Other expressions stay editable verbatim.
function clock(value: string) {
  const match = /^([a-z]+) at (\d{1,2}):(\d{2})(?: (AM|PM))?$/i.exec(value.trim());
  if (!match) return;
  const cadence = choices.find(option => option.toLowerCase() === match[1].toLowerCase());
  const hour = Number(match[2]), suffix = match[4]?.toUpperCase();
  if (!cadence || Number(match[3]) > 59 || (suffix ? hour < 1 || hour > 12 : hour > 23)) return;
  const h = suffix ? hour % 12 + (suffix === "PM" ? 12 : 0) : hour;
  return { cadence, time: String(h).padStart(2, "0") + ":" + match[3] };
}

export function nextJobClock(value: string, now: Date) {
  const parsed = clock(value);
  if (!parsed) return;
  const [hour, minute] = parsed.time.split(":").map(Number);
  for (let offset = 0; offset <= 7; offset++) {
    const next = new Date(now);
    next.setDate(now.getDate() + offset);
    next.setHours(hour, minute, 0, 0);
    const weekday = (next.getDay() + 6) % 7;
    if (next > now && (parsed.cadence === "Daily" || (parsed.cadence === "Weekdays" && weekday < 5) || days[weekday] === parsed.cadence)) return next;
  }
}

type Repeat = "Weekly" | "Daily" | "Every hour" | "Custom";
type Plan = { repeat: Repeat; days: boolean[]; time: string; custom: string };

function planOf(value: string, weekdays?: readonly string[] | null): Plan {
  const parsed = clock(value);
  const none = days.map(() => false);
  const many = manyDays(value);
  if (many) return { repeat: "Weekly", days: many.days, time: many.time, custom: value };
  if (weekdays?.length && parsed) return { repeat: "Weekly", days: WEEKDAY_CODES.map(c => weekdays.includes(c)), time: parsed.time, custom: value };
  if (parsed?.cadence === "Daily") return { repeat: "Daily", days: none, time: parsed.time, custom: value };
  if (parsed?.cadence === "Weekdays") return { repeat: "Weekly", days: days.map((_, i) => i < 5), time: parsed.time, custom: value };
  if (parsed) return { repeat: "Weekly", days: days.map(day => day === parsed.cadence), time: parsed.time, custom: value };
  if (/^(?:every hour|hourly)$/i.test(value.trim())) return { repeat: "Every hour", days: none, time: "09:00", custom: value };
  return { repeat: "Custom", days: days.map((_, i) => i < 5), time: "09:00", custom: value };
}

/** The schedule string the job grammar accepts, or null when it has none yet. */
export function planSchedule(plan: Plan): string | null {
  if (plan.repeat === "Every hour") return "Every hour";
  if (plan.repeat === "Custom") return plan.custom.trim() || null;
  if (!plan.time) return null;
  if (plan.repeat === "Daily") return `Daily at ${plan.time}`;
  const picked = plan.days.flatMap((on, i) => on ? [i] : []);
  if (picked.length === 7) return `Daily at ${plan.time}`;
  if (picked.length === 5 && picked.every(i => i < 5)) return `Weekdays at ${plan.time}`;
  if (picked.length === 1) return `${days[picked[0]!]} at ${plan.time}`;
  if (picked.length > 1) return `${picked.map(i => short[i]).join(", ")} at ${plan.time}`;
  return null;
}

/** The next run of a daily or weekly plan in this machine's zone. */
function nextPlanRun(plan: Plan, now: Date) {
  if ((plan.repeat !== "Weekly" && plan.repeat !== "Daily") || !/^\d{2}:\d{2}$/.test(plan.time)) return;
  const [hour, minute] = plan.time.split(":").map(Number);
  for (let offset = 0; offset <= 7; offset++) {
    const next = new Date(now);
    next.setDate(now.getDate() + offset);
    next.setHours(hour!, minute!, 0, 0);
    if (next > now && (plan.repeat === "Daily" || plan.days[(next.getDay() + 6) % 7])) return next;
  }
}

/** What the schedule page hands back: the schedule text and, for daily and
 * weekly plans, the time zone and the chosen days (T-1528). */
export type ScheduleChoice = { timeZone?: string; weekdays?: string[] };

/** v5 Custom schedule page: repeat, days, local time and time zone, with a
 * preview of the next run and who it reaches. */
export function LoopSchedule({ value, timeZone, weekdays, change, back, backLabel, reach }: {
  value: string; timeZone?: string | null; weekdays?: readonly string[] | null;
  change(value: string, choice: ScheduleChoice): void; back(): void; backLabel: string; reach: string;
}) {
  const [now, setNow] = useState(() => new Date());
  const [plan, setPlan] = useState<Plan>(() => planOf(value, weekdays));
  const machine = machineTimeZone().id;
  const [zone, setZone] = useState(() => timeZone?.trim() || machine);
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(id);
  }, []);
  const timed = plan.repeat === "Weekly" || plan.repeat === "Daily";
  const schedule = planSchedule(plan);
  const picked = plan.days.filter(Boolean).length;
  const noDays = plan.repeat === "Weekly" && picked === 0;
  const badZone = timed && !knownTimeZone(zone);
  const error = noDays ? "Choose at least one day" : badZone ? "Unknown time zone" : null;
  // Next-run times are worked out on this machine's clock, so another zone shows its schedule.
  const next = timed && zone === machine && !error ? nextPlanRun(plan, now) : undefined;
  const patch = (values: Partial<Plan>) => setPlan(old => ({ ...old, ...values }));
  const headline = error ?? (next ? `Next run · ${dayStamp(next.toISOString(), " at ")}`
    : schedule ? (timed && zone !== machine ? `${schedule} · ${zoneOption(zone)}` : schedule) : "Enter a schedule");
  const choice = (): ScheduleChoice => timed
    ? { timeZone: zone, ...(plan.repeat === "Weekly" ? { weekdays: WEEKDAY_CODES.filter((_, i) => plan.days[i]) } : {}) }
    : {};
  return <DetailPage width="narrow" className="nxj-page" role="region" aria-label="Custom schedule">
    <PageHeader before={<BackLink label={backLabel} onClick={back} />} title="Custom schedule" subtitle="Choose when a recurring job should run." />
    <div className="nx-stack">
      <Panel title={plan.repeat}>
        <div className="nxj-form">
          <FormField label="Repeat">
            <Select value={plan.repeat} onChange={event => patch({ repeat: event.currentTarget.value as Repeat })}>
              <option>Weekly</option><option>Daily</option><option>Every hour</option><option>Custom</option>
            </Select>
          </FormField>
          {plan.repeat === "Weekly" && <fieldset className="nxj-days" aria-label="Days" aria-invalid={noDays || undefined} aria-describedby={noDays ? "nxj-schedule-error" : undefined}>
            {short.map((day, index) => <label key={day}>
              <input type="checkbox" checked={plan.days[index]} onChange={event => patch({ days: plan.days.map((on, i) => i === index ? event.currentTarget.checked : on) })} /> {day}
            </label>)}
          </fieldset>}
          {(plan.repeat === "Weekly" || plan.repeat === "Daily") && <>
            <FormField label="Local time"><Input type="time" value={plan.time} onChange={event => patch({ time: event.currentTarget.value })} /></FormField>
            <FormField label="Time zone">
              <Select value={zone} aria-invalid={badZone || undefined} aria-describedby={badZone ? "nxj-schedule-error" : undefined}
                onChange={event => setZone(event.currentTarget.value)}>
                {zoneChoices(machine, zone).map(id => <option key={id} value={id}>{zoneOption(id)}</option>)}
              </Select>
            </FormField>
          </>}
          {plan.repeat === "Custom" && <FormField label="Schedule">
            <Input value={plan.custom} placeholder="Every 15 minutes" onChange={event => patch({ custom: event.currentTarget.value })} />
          </FormField>}
          {error && <p id="nxj-schedule-error" role="alert" className="nxl-error">{error}</p>}
        </div>
      </Panel>
      <Panel title="Preview">
        <ListRow leading={<Clock size={17} aria-hidden="true" />} title={headline} subtitle={reach} />
        <div className="nxj-actions">
          <Button variant="primary" disabled={!schedule || !!error} onClick={() => { if (schedule && !error) { change(schedule, choice()); back(); } }}>
            <Check size={15} aria-hidden="true" />Use schedule
          </Button>
        </div>
      </Panel>
    </div>
  </DetailPage>;
}
