// One comparison for both the rendered blocks and Markdown. Line numbers are
// one-based, matching the page parser. Bound the work even for a full rewrite.
export function historyComparison(previous: string, current: string) {
  const before = previous.split("\n");
  const after = current.split("\n");
  const removed = new Set<number>();
  const added = new Set<number>();
  let start = 0, endA = before.length, endB = after.length;
  while (start < endA && start < endB && before[start] === after[start]) start++;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) { endA--; endB--; }

  const rows = endA - start, cols = endB - start;
  const width = cols + 1;
  const size = (rows + 1) * width;
  // Very large edits become one replacement between the common boundaries.
  const common = size <= 500_000 ? new Uint32Array(size) : null;
  if (common) {
    for (let a = rows - 1; a >= 0; a--) {
      for (let b = cols - 1; b >= 0; b--) {
        const i = a * width + b;
        common[i] = before[start + a] === after[start + b]
          ? common[i + width + 1] + 1
          : Math.max(common[i + 1], common[i + width]);
      }
    }
  }
  const lines: string[] = [];
  let a = 0, b = 0, omitted = 0;
  while (a < rows || b < cols) {
    const index = a * width + b;
    let line: string;
    if (common && a < rows && b < cols && before[start + a] === after[start + b]) {
      line = " " + before[start + a++];
      b++;
    } else if (a < rows && (!common || b === cols || common[index + width] >= common[index + 1])) {
      removed.add(start + a + 1);
      line = "-" + before[start + a++];
    } else {
      added.add(start + b + 1);
      line = "+" + after[start + b++];
    }
    if (lines.length < 1000) lines.push(line);
    else omitted++;
  }
  return { lines, omitted, removed, added, startLine: start + 1, grouped: !common };
}
