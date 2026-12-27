export type Answer<T> = { value: T } | { error: unknown };
/** One place that shows what is read. It asks again every `everyMs`, or with null only when told of a change. */
type Place<T> = {
  everyMs: number | null;
  /** It shows the thing itself, so it also reads at the `moments` when that may be another one. */
  looks?: boolean;
  got(answer: Answer<T>): void;
};
export type SharedRead<T> = {
  /** Reads now, whatever runs, and answers when every place has it. After `leave` it and `put` do nothing. */
  fresh(): Promise<void>;
  /** What a place got by its own change. A read that is out is older and says nothing any more. */
  put(value: T): void;
  leave(): void;
};
type Source<T> = {
  read(): Promise<T>;
  /** Tells of a change, until stopped. */
  changes?(changed: () => void, latest: () => T | undefined): () => void;
  /** Tells when the thing itself may be another one, until stopped. Only asked for by a place that `looks`. */
  moments?(look: () => void): () => void;
};

type Shared<T> = { join(place: Place<T>): SharedRead<T> };
const kept = new WeakMap<object, Map<string, Shared<unknown>>>();

/**
 * One read for all the places that show the same thing: they share the request, its repeat and the change
 * events. With the last place gone, nothing is asked any more; the next one asks at once.
 */
export function joinRead<T>(owner: object, key: string, source: Source<T>, place: Place<T>): SharedRead<T> {
  let reads = kept.get(owner);
  if (!reads) kept.set(owner, reads = new Map());
  let shared = reads.get(key) as Shared<T> | undefined;
  if (!shared) {
    const all = reads;
    shared = sharedRead(source, () => { all.delete(key); });
    reads.set(key, shared as Shared<unknown>);
  }
  return shared.join(place);
}

function sharedRead<T>(source: Source<T>, ended: () => void): Shared<T> {
  const places = new Set<Place<T>>();
  let turn = 0;
  let out = 0;
  let again = false;
  let latest: { at: number; answer: Answer<T> } | undefined;
  let timer: { id: ReturnType<typeof setInterval>; everyMs: number } | undefined;
  let stop: (() => void) | undefined;
  let stopLooking: (() => void) | undefined;

  function tell(answer: Answer<T>, but?: Place<T>) {
    for (const place of [...places]) if (place !== but) place.got(answer);
  }
  async function start(): Promise<void> {
    const mine = ++turn;
    const at = Date.now();
    out++;
    let answer: Answer<T>;
    try { answer = { value: await source.read() }; } catch (error) { answer = { error }; }
    out--;
    if (mine === turn && places.size) {
      latest = { at, answer };
      tell(answer);
    }
    if (again && !out && places.size) {
      again = false;
      void start();
    }
  }
  function changed() {
    // A read that is out may have been too early for this change.
    if (out) again = true;
    else void start();
  }
  function repeat() {
    const everyMs = Math.min(...[...places].map((place) => place.everyMs ?? Infinity));
    if (timer?.everyMs === everyMs) return;
    if (timer) clearInterval(timer.id);
    timer = everyMs === Infinity ? undefined : { everyMs, id: setInterval(() => { if (!out) void start(); }, everyMs) };
  }
  function looking() {
    const wanted = [...places].some((place) => place.looks);
    if (wanted && !stopLooking) stopLooking = source.moments?.(changed);
    if (!wanted) {
      stopLooking?.();
      stopLooking = undefined;
    }
  }
  return {
    join(place) {
      places.add(place);
      if (places.size === 1) {
        stop = source.changes?.(changed, () => (latest && "value" in latest.answer ? latest.answer.value : undefined));
      }
      if (latest && "value" in latest.answer && (!place.everyMs || Date.now() - latest.at < place.everyMs)) place.got(latest.answer);
      else if (!out) void start();
      repeat();
      looking();
      return {
        async fresh() { if (places.has(place)) await start(); },
        put(value) {
          if (!places.has(place)) return;
          turn++;
          latest = { at: Date.now(), answer: { value } };
          tell(latest.answer, place);
        },
        leave() {
          if (!places.delete(place)) return;
          looking();
          if (places.size) return repeat();
          if (timer) clearInterval(timer.id);
          stop?.();
          turn++;
          ended();
        },
      };
    },
  };
}
