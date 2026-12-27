// The agents the person wrote to from Lens, by Gateway, with the time of the
// last message. Nexus tells when two last spoke, not who spoke, so the window
// keeps this itself. What this session knows wins over a storage that fails.
const KEY = "lens.nexus.written-to";
const KEPT = 20;

type ByGateway = Record<string, Record<string, number>>;

let known: ByGateway | null = null;
const listeners = new Set<() => void>();
const NONE: Readonly<Record<string, number>> = Object.freeze({});
const place = (gateway: string) => gateway.trim().replace(/\/+$/, "").toLowerCase();

function read(): ByGateway {
  if (known) return known;
  known = {};
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (kept && typeof kept === "object") for (const [gateway, times] of Object.entries(kept)) {
      if (times && typeof times === "object") known[gateway] = Object.fromEntries(Object.entries(times).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
    }
  } catch {
    // Nothing is known from before.
  }
  return known;
}

/** Stable between changes. */
export function readWrittenTo(gateway: string | null | undefined): Readonly<Record<string, number>> {
  return gateway ? read()[place(gateway)] ?? NONE : NONE;
}

export function noteWrittenTo(gateway: string | null | undefined, agent: string, at: number) {
  if (!gateway) return;
  const all = read();
  const newest = Object.entries({ ...all[place(gateway)], [agent]: at }).sort((a, b) => b[1] - a[1]).slice(0, KEPT);
  known = { ...all, [place(gateway)]: Object.fromEntries(newest) };
  try {
    localStorage.setItem(KEY, JSON.stringify(known));
  } catch {
    // Known for as long as this window is open.
  }
  for (const listener of [...listeners]) listener();
}

export function subscribeWrittenTo(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function forgetWrittenToForTest() {
  known = null;
}
