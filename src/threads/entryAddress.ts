const MAX_DEPTH = 32;
const MAX_ADDRESS = 256;
// A display reference adds at most "T-" or "D-", 16 digits, and "/".
const MAX_PREFIX = 19;

function invalid(): never {
  throw new Error("Invalid thread entry address");
}

/** The ticket or decision prefix is for display. The caller checks it against the actual owner. */
export function parseEntryAddress(input: string) {
  if (typeof input !== "string" || input.length > MAX_ADDRESS + MAX_PREFIX) invalid();
  const match = /^(?:([TD]-[1-9]\d*)\/)?(TH-[1-9]\d*(?::[0-9a-f]{3})*)$/.exec(input);
  if (!match) invalid();
  const [, subjectRef, address] = match;
  const [threadRef, ...ordinals] = address.split(":");
  const parts = ordinals.map(value => Number.parseInt(value, 16));
  if (address.length > MAX_ADDRESS || parts.length > MAX_DEPTH ||
      (subjectRef && !Number.isSafeInteger(Number(subjectRef.slice(2)))) ||
      !Number.isSafeInteger(Number(threadRef.slice(3))) || parts.includes(0)) invalid();
  return {
    address, threadRef, subjectRef: subjectRef ?? null, parts,
    parent: parts.length ? address.slice(0, address.lastIndexOf(":")) : null,
  };
}

export function childAddress(parent: string, ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1) invalid();
  const { address, parts } = parseEntryAddress(parent);
  if (ordinal > 0xfff || parts.length >= MAX_DEPTH) throw new Error("This discussion is full, start a new one.");
  const child = address + ":" + ordinal.toString(16).padStart(3, "0");
  if (child.length > MAX_ADDRESS) invalid();
  return child;
}

/** Numeric preorder, with a parent before all of its descendants. */
export function compareEntryAddresses(a: string, b: string): number {
  const left = parseEntryAddress(a);
  const right = parseEntryAddress(b);
  const thread = Number(left.threadRef.slice(3)) - Number(right.threadRef.slice(3));
  if (thread) return thread;
  for (let i = 0; i < Math.min(left.parts.length, right.parts.length); i++) {
    const diff = left.parts[i] - right.parts[i];
    if (diff) return diff;
  }
  return left.parts.length - right.parts.length;
}
