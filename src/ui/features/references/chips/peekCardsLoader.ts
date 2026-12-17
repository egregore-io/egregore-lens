// One shared load of the peek cards chunk. A held chip warms it and the
// visit's React.lazy then asks again; separate import() calls racing for the
// same chunk can hand back peekCards before its own imports have finished
// evaluating under Vitest's module runner ("Cannot access … before
// initialization"). Sharing one promise means every caller waits for the one
// fully evaluated module. A failed load is forgotten so the next visit retries.
type PeekCardsModule = typeof import("./peekCards");

let load: Promise<PeekCardsModule> | undefined;

export function loadPeekCardsModule(): Promise<PeekCardsModule> {
  load ??= import("./peekCards").catch((error: unknown) => {
    load = undefined;
    throw error;
  });
  return load;
}
