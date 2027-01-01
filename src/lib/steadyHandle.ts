import { useRef } from "react";

/**
 * One object that never changes and always answers from the newest `value`. For parts that only act on a press: a
 * context that hands down the value itself draws every one of them again on each change, a chat full of chips too.
 * Never read from it while drawing.
 */
export function useSteadyHandle<T extends object>(value: T): T {
  const newest = useRef(value);
  newest.current = value;
  const handle = useRef<T | null>(null);
  handle.current ??= Object.defineProperties({}, Object.fromEntries(
    (Object.keys(value) as (keyof T & string)[]).map((key) => [key, { enumerable: true, get: () => newest.current[key] }]),
  )) as T;
  return handle.current;
}
