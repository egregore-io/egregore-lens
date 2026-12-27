// Match the existing file reader's longest contiguous block rule. In a tie,
// keep the earliest old position and then the earliest new position.
type Lines = readonly string[];
export type Opcode = ["equal" | "replace" | "insert" | "delete", number, number, number, number];

export function opcodes(a: Lines, b: Lines, skipPopular = false): Opcode[] {
  const positions = new Map<string, number[]>();
  b.forEach((value, j) => {
    const indices = positions.get(value);
    if (indices) indices.push(j);
    else positions.set(value, [j]);
  });
  // Python unified_diff omits popular seeds. Anchor matching and exact
  // counts always include them.
  if (skipPopular && b.length >= 200) {
    for (const [value, indices] of positions) if (indices.length > Math.floor(b.length / 100) + 1) positions.delete(value);
  }
  const ranges = [[0, a.length, 0, b.length]];
  const blocks: number[][] = [];
  while (ranges.length) {
    const [lo, hi, start, end] = ranges.pop()!;
    let x = lo, y = start, length = 0;
    let previous = new Map<number, number>();
    for (let i = lo; i < hi; i++) {
      const next = new Map<number, number>();
      for (const j of positions.get(a[i]) ?? []) {
        if (j < start) continue;
        if (j >= end) break;
        const n = (previous.get(j - 1) ?? 0) + 1;
        next.set(j, n);
        if (n > length) {
          x = i - n + 1;
          y = j - n + 1;
          length = n;
        }
      }
      previous = next;
    }
    while (x > lo && y > start && a[x - 1] === b[y - 1]) { x--; y--; length++; }
    while (x + length < hi && y + length < end && a[x + length] === b[y + length]) length++;
    if (!length) continue;
    blocks.push([x, y, length]);
    if (lo < x && start < y) ranges.push([lo, x, start, y]);
    if (x + length < hi && y + length < end) ranges.push([x + length, hi, y + length, end]);
  }
  blocks.sort((left, right) => left[0] - right[0]);
  blocks.push([a.length, b.length, 0]);
  const result: Opcode[] = [];
  let i = 0, j = 0;
  for (const [x, y, length] of blocks) {
    if (i < x || j < y) result.push([i === x ? "insert" : j === y ? "delete" : "replace", i, x, j, y]);
    const last = result.at(-1);
    if (length && last?.[0] === "equal") {
      last[2] += length;
      last[4] += length;
    } else if (length) result.push(["equal", x, x + length, y, y + length]);
    i = x + length;
    j = y + length;
  }
  return result;
}

export function ratio(left: string, right: string, minimum = 0) {
  if (left === right) return 1;
  const a = Array.from(left), b = Array.from(right);
  const size = a.length + b.length;
  if (minimum > 0) {
    if (2 * Math.min(a.length, b.length) / size < minimum) return 0;
    const available = new Map<string, number>();
    for (const c of b) available.set(c, (available.get(c) ?? 0) + 1);
    let common = 0;
    for (const c of a) {
      const count = available.get(c) ?? 0;
      if (count) { common++; available.set(c, count - 1); }
    }
    if (2 * common / size < minimum) return 0;
  }
  let matches = 0;
  for (const [tag, start, end] of opcodes(a, b)) if (tag === "equal") matches += end - start;
  return 2 * matches / size;
}

function span(start: number, end: number) {
  const n = end - start;
  return n === 1 ? String(start + 1) : (n ? start + 1 : start) + "," + n;
}

function* hunks(codes: Opcode[], context: number) {
  let group: Opcode[] = [];
  for (const code of codes) {
    const [tag, i, ii, j, jj] = code;
    if (tag !== "equal") { group.push(code); continue; }
    if (group.length && ii - i > context * 2) {
      if (context) group.push(["equal", i, i + context, j, j + context]);
      yield group;
      group = [];
    }
    if (!group.length) {
      if (context) group.push(["equal", Math.max(i, ii - context), ii, Math.max(j, jj - context), jj]);
    } else group.push(code);
  }
  if (group.some(code => code[0] !== "equal")) {
    const last = group[group.length - 1];
    if (last[0] === "equal") {
      last[2] = Math.min(last[2], last[1] + context);
      last[4] = Math.min(last[4], last[3] + context);
    }
    yield group;
  }
}

export function shortDiff(a: Lines, b: Lines, context = 1, maxLines = 120, maxChars = 8000) {
  const exact = opcodes(a, b);
  let added = 0, removed = 0, omitted = 0, size = 0;
  const lines: string[] = [];
  for (const [tag, i, ii, j, jj] of exact) {
    if (tag === "equal") continue;
    added += jj - j;
    removed += ii - i;
  }
  function emit(line: string) {
    if (omitted || lines.length >= maxLines || (size += Array.from(line).length + 1) > maxChars) omitted++;
    else lines.push(line);
  }
  for (const group of hunks(b.length >= 200 ? opcodes(a, b, true) : exact, context)) {
    const first = group[0], last = group[group.length - 1];
    emit("@@ -" + span(first[1], last[2]) + " +" + span(first[3], last[4]) + " @@");
    for (const [tag, i, ii, j, jj] of group) {
      for (let old = i; old < ii; old++) emit((tag === "equal" ? " " : "-") + a[old]);
      if (tag !== "equal") for (let next = j; next < jj; next++) emit("+" + b[next]);
    }
  }
  if (omitted) lines.push("… " + omitted + " more diff lines");
  return { text: lines.join("\n"), added, removed, truncated: omitted > 0 };
}
