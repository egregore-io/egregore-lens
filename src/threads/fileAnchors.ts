import { opcodes, ratio } from "./sequence";

type Lines = readonly string[];
type Span = [number, number];
export type Placement = {
  start_line: number;
  end_line: number;
  state: "placed" | "edited" | "drifted";
  drift_line: number | null;
};
export type Relocation = {
  anchor: string; start_line: number; end_line: number;
  old_lines: Lines | null; new_lines: Lines;
  quote?: string | null; block?: string | null; page?: boolean;
  capture_hash?: string | null; current_hash?: string | null;
  current_state?: string; placed_start_line?: number | null; drift_line?: number | null;
};

export function splitLines(text: string) {
  return text.split(/\r\n?|\n/);
}

const ordinal = /^(\s*(?:>\s?)*)([0-9]{1,9})([.)])(?=\s|$)/;
const fence = /^\s*(?:>\s?)*\s*(\x60{3,}|~{3,})/;
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const ticked = /^((?:>\s?)*(?:(?:[-+*]|[0-9]{1,9}[.)])\s)+\[)[xX](?=\]\s)/;
const normal = (line: string) => line.replace(/[\p{White_Space}\u001c-\u001f]+/gu, " ").replace(/^ | $/g, "").replace(ticked, "$1 ");
const renumber = (line: string) => line.replace(ordinal, "$1#$3");
const comparable = (text: string) => text.replace(/==|[[\]*_\x60~|\\\p{White_Space}\u001c-\u001f]/gu, "").toLowerCase();

function fencedText(lines: Lines) {
  let marker = "";
  return (i: number) => {
    const opening = fence.exec(lines[i]);
    if (marker) {
      if (opening && opening[1][0] === marker[0] && opening[1].length >= marker.length) {
        marker = "";
        return "";
      }
      return lines[i];
    }
    if (!opening) return null;
    marker = opening[1];
    return lines[i].slice(opening[0].length);
  };
}

function comparableLines(lines: Lines, tags = false) {
  const code = fencedText(lines);
  return lines.map((line, i) => {
    const literal = code(i);
    if (literal !== null) return comparable(literal);
    if (/^\s*(?:(?:[-*_=]\s*){3,}|\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?)\s*$/.test(line)) return "";
    const body = line.replace(/^\s*(?:>\s?)+/, "")
      .replace(/^\s*(?:#{1,6}(?=\s|$)|[-+*](?=\s)(?:\s+\[[ xX]\](?=\s))?|\p{Nd}+[.)](?=\s))/u, "")
      .replace(/\]\([^)]*\)/g, "")
      .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, key: string) => entities[key]);
    return comparable(tags ? body.replace(/<\/?[A-Za-z][^>]*>/g, "") : body);
  });
}

// Return one-based, inclusive spans. Count overlapping occurrences even on a single line.
function quoteSpans(quote: string, lines: Lines, keepNumber: boolean, limit = Infinity): Span[] {
  const shown = comparable(quote);
  const literal = keepNumber && !!shown;
  const needles = literal ? [shown] : new Set([shown, comparableLines(splitLines(quote)).join("")]);
  for (const tags of [false, true]) {
    const texts = literal ? lines.map(comparable) : comparableLines(lines, tags);
    const haystack = texts.join("");
    for (const needle of needles) {
      if (!needle) continue;
      const spans: Span[] = [];
      let first = 0, last = 0, firstEnd = texts[0]?.length, lastEnd = firstEnd;
      for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
        while (at >= firstEnd) firstEnd += texts[++first].length;
        while (at + needle.length > lastEnd) lastEnd += texts[++last].length;
        spans.push([first + 1, last + 1]);
        if (spans.length >= limit) break;
      }
      if (spans.length) return spans;
    }
    if (literal) break;
  }
  return [];
}

function mappedLine(codes: ReturnType<typeof opcodes>, oldSize: number, size: number, line: number) {
  if (!size) return 1;
  const index = line - 1;
  if (index >= oldSize) {
    for (let i = codes.length - 1; i >= 0; --i) {
      const [, a, b, , end] = codes[i];
      if (b > a) return end + 1;
    }
  }
  for (const [tag, a, b, start, end] of codes) {
    if (a <= index && index < b) {
      return start + 1 + (tag === "equal" ? index - a : Math.min(index - a, Math.max(end - start - 1, 0)));
    }
  }
  return size + 1;
}

type Heading = { title: string; line: number; number: number };
function headings(lines: Lines) {
  const code = fencedText(lines);
  const counts = new Map<string, number>();
  const above: (Heading | undefined)[] = [undefined];
  let heading: Heading | undefined;
  for (let i = 0; i < lines.length; ++i) {
    const match = code(i) === null && /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(lines[i]);
    if (match) {
      const title = normal(match[1]);
      const number = counts.get(title) ?? 0;
      counts.set(title, number + 1);
      heading = { title, number, line: i };
    }
    above.push(heading);
  }
  return above;
}

function neighbors(lines: Lines, start: number, end: number) {
  return [lines[start - 1] || lines[start - 2] || "", lines[end] || lines[end + 1] || ""];
}

function candidates(size: number, test: (i: number) => boolean, limit = Infinity) {
  const found: number[] = [];
  for (let i = 0; i < size; ++i) {
    if (test(i)) found.push(i);
    if (found.length === limit) break;
  }
  return found;
}

function matches(lines: Lines, start: number, target: Lines) {
  return start >= 0 && start + target.length <= lines.length && target.every((text, i) => lines[start + i] === text);
}

function mostSimilar(target: Lines, lines: Lines, hint: number, low = 0, high = lines.length,
  free: (start: number, end: number) => boolean = () => true): Span | null {
  const text = target.join("\n");
  const first = lines.length > 4000 ? Math.max(low, hint - 1000) : low;
  const after = lines.length > 4000 ? Math.min(high, hint + 1000) : high;
  let best: Span | null = null;
  let score = 0;
  for (let size = Math.max(1, target.length - 1); size <= target.length + 1; ++size) {
    for (let i = first; i < after && i + size <= high; ++i) {
      if (!free(i, i + size)) continue;
      const window = lines.slice(i, i + size).join("\n");
      if (!normal(window)) continue;
      const weight = ratio(window, text, 0.6);
      if (weight < 0.6 || weight < score) continue;
      if (best && weight === score && Math.abs(i - hint) >= Math.abs(best[0] - hint)) continue;
      score = weight;
      best = [i, size];
    }
  }
  return best;
}

function placed([start_line, end_line]: Span): Placement {
  return { start_line, end_line, state: "placed", drift_line: null };
}

/** The saved anchor identifies text. A mapped line is only a hint when copies compete. */
export function relocate({ anchor, start_line, end_line, old_lines: old, new_lines: lines,
  quote, block, capture_hash, current_hash, current_state: state = "placed", placed_start_line, drift_line, page,
}: Relocation): Placement {
  const target = splitLines(anchor);
  while (target.length > 1 && target[target.length - 1] === "") target.pop();
  const height = target.length;
  const total = lines.length;
  const last = Math.max(1, total);
  // It is about the file, whatever its text becomes.
  if (block === "file") return { start_line: 1, end_line: last, state: "placed", drift_line: null };
  const words = quote && normal(quote) ? quote : "";
  const current = Math.max(1, end_line - start_line + 1);
  const narrow = words && (state === "placed" || state === "edited") && current < height;
  const span = narrow ? current : height;
  const extent = narrow ? current : Math.max(height, current);
  const effective = state === "drifted" ? drift_line ?? start_line : start_line;
  const original = (placed_start_line ?? start_line) - 1;
  const captured = capture_hash != null && capture_hash === current_hash;
  const item = block === "list_item";
  let hint = effective;
  function at(index: number, status: Placement["state"] = "placed", size = extent): Placement {
    return { start_line: index + 1, end_line: Math.min(index + size, last), state: status, drift_line: null };
  }
  function drift(boundary = true) {
    return { ...at(Math.max(0, Math.min(hint, last) - 1), "drifted"), drift_line: boundary && hint > last ? hint : null };
  }
  function nearest(indices: number[]) {
    return indices.reduce((a, b) => Math.abs(a + 1 - hint) <= Math.abs(b + 1 - hint) ? a : b);
  }
  const marker = ordinal.exec(target[0]);
  const offset = quote ? anchor.indexOf(quote) : -1;
  const quotedNumber = !!(marker && quote && offset >= 0 && offset < marker[1].length + marker[2].length
    && offset + quote.length > marker[1].length);
  const keepNumber = quotedNumber || (block === "code" && !!quote && splitLines(quote).some(line => ordinal.test(line)));
  const quotes = (input: Lines, limit?: number) => quoteSpans(words, input, keepNumber, limit);
  const normalized = lines.map(normal);
  const wanted = target.map(normal);
  function matchesItem(i: number) {
    if (i < 0 || i + height > total) return false;
    return matches(normalized, i, wanted) || !!(item && marker && !quotedNumber
      && renumber(normalized[i]) === renumber(wanted[0]) && matches(normalized, i + 1, wanted.slice(1)));
  }
  function classify(i: number) {
    const found = (!narrow && matchesItem(i)) || (words && quotes(lines.slice(i, i + span), 1).length);
    return at(i, found ? "placed" : "edited");
  }

  // Page reviews require a single proved block or passage. Fuzzy text never suffices.
  if (page && !item) {
    if (captured && capture_hash && matchesItem(original)) return at(original);
    if (old) hint = mappedLine(opcodes(old, lines), old.length, total, effective);
    const hits = candidates(total - height + 1, matchesItem, 2);
    if (hits.length > 1) return drift();
    function unique(input: Lines) {
      const found = quotes(input, 2);
      if (found.length !== 1) return null;
      const [first, end] = found[0];
      return input.slice(first - 1, end).every(line => normal(line)) ? found[0] : null;
    }
    if (state === "drifted") {
      if (!old || !hits.length) return drift();
    } else {
      if (old) {
        const previous = old.map(normal);
        const prior = candidates(old.length - height + 1, i => matches(previous, i, wanted), 2);
        if (prior.length > 1) return drift();
        if (prior[0] !== start_line - 1 || (!hits.length && words)) {
          const range = words && unique(old);
          if (!range || range[0] < start_line || range[1] > end_line) return drift();
        }
      }
      if (hits.length) {
        const index = hits[0];
        if (words && !unique(lines.slice(index, index + height))) return drift();
        return at(index, "placed", height);
      }
      const found = words && unique(lines);
      return found ? placed(found) : drift();
    }
  }

  if (captured && (old || state === "drifted") && matchesItem(original)) {
    return at(original, "placed", Math.max(height, current));
  }
  if (!old) {
    if (state === "drifted") return drift();
    if (item) {
      if (capture_hash != null && current_hash != null && !captured) return drift(false);
      const hits = candidates(total - height + 1, matchesItem);
      if (hits.length === 1) return at(hits[0]);
      if (hits.length && captured && hits.includes(start_line - 1)) return at(start_line - 1);
      const found = !hits.length && words && quotes(lines, 2);
      return found && found.length === 1 ? placed(found[0]) : drift(false);
    }
    for (const [input, pattern] of [[lines, target], [normalized, wanted]]) {
      const hits = candidates(total - height + 1, i => matches(input, i, pattern));
      if (hits.length) return at(nearest(hits));
    }
    const found = words && quotes(lines);
    if (found && found.length) {
      return placed(found.reduce((a, b) => Math.abs(a[0] - hint) <= Math.abs(b[0] - hint) ? a : b));
    }
    const similar = mostSimilar(target, lines, hint - 1);
    return similar ? at(similar[0], "edited", Math.max(similar[1], extent)) : drift(false);
  }

  const canonical = (line: string) => item && !quotedNumber ? renumber(line) : line;
  const before = old.map(line => canonical(normal(line)));
  const after = normalized.map(canonical);
  const codes = opcodes(before, after);
  hint = mappedLine(codes, old.length, total, effective);
  const index = Math.max(0, Math.min(effective - 1, old.length));
  const end = Math.min(old.length, index + span);
  const occurrence = before.slice(index, end);
  const complete = occurrence.length === span;
  const forward = new Map<number, number>();
  const backward = new Map<number, number>();
  const claimed = new Set<number>();
  let left = total, right = 0;
  let direct: number | undefined;
  for (const [tag, a, b, c, d] of codes) {
    if (tag === "equal") {
      for (let i = a; i < b; ++i) {
        const next = c + i - a;
        forward.set(i, next);
        backward.set(next, i);
        if (i < index || i >= end) claimed.add(next);
      }
      if (a <= index && end <= b && complete) direct = c + index - a;
    }
    if (a < end && b > index) {
      left = Math.min(left, tag === "equal" ? c + Math.max(a, index) - a : c);
      right = Math.max(right, tag === "equal" ? c + Math.min(b, end) - a : d);
    }
  }
  function free(start: number, stop: number) {
    for (let i = start; i < stop; ++i) if (claimed.has(i)) return false;
    return true;
  }
  function unclaimed(start: number, count: number) {
    for (let i = start; i < start + count; ++i) if (!claimed.has(i)) return true;
    return false;
  }

  // Identical headings are distinguished by their mapped occurrence, then by ordinal.
  const prior = headings(old)[index];
  const sections = headings(lines);
  function sameSection(i: number) {
    const next = sections[i];
    if (!prior || !next) return prior === next;
    if (prior.title !== next.title) return false;
    if (forward.has(prior.line)) return forward.get(prior.line) === next.line;
    if (backward.has(next.line)) return backward.get(next.line) === prior.line;
    return prior.number === next.number;
  }
  if (state === "drifted") {
    const restored = candidates(total - height + 1, i => Math.abs(i + 1 - hint) <= 1 && matchesItem(i)
      && unclaimed(i, height) && sameSection(i), 2);
    return restored.length === 1 ? at(restored[0]) : drift();
  }
  function choose(hits: number[]) {
    if (hits.length === 1) return classify(hits[0]);
    const [prev, next] = neighbors(before, index, end);
    let best = -1, score = -1, tie = false;
    for (const i of hits) {
      const [a, b] = neighbors(after, i, i + span);
      const value = 3 * Number(sameSection(i)) + Number(prev === a) + Number(next === b);
      if (value === score) tie = true;
      if (value <= score) continue;
      best = i;
      score = value;
      tie = false;
    }
    return tie || hits.some(i => Math.abs(i - best) === span) ? drift() : classify(best);
  }
  const copies = complete ? candidates(total - span + 1, i => matches(after, i, occurrence) && unclaimed(i, span)) : [];
  if (direct !== undefined) return copies.length > 1 ? choose(copies) : classify(direct);

  if (right > left) {
    const local = copies.filter(i => i >= left && i + span <= right);
    if (local.length) return choose(local);
    const available = (i: number) => i + height <= right && matchesItem(i) && free(i, i + height);
    const localMatch = () => candidates(right - left - span + 1, n => available(left + n)).map(n => n + left);
    const similar = () => complete ? mostSimilar(occurrence, after, hint - 1, left, right, free) : null;
    if (state === "edited") {
      const match = similar();
      if (match) {
        const [i, size] = match;
        if (available(i)) return at(i);
        if (words) {
          const spans = quotes(lines.slice(i, i + size), 2);
          if (spans.length === 1) return placed([i + spans[0][0], i + spans[0][1]]);
        }
        return at(i, "edited", Math.max(size, extent));
      }
      const hits = localMatch();
      if (hits.length) return at(nearest(hits));
    } else {
      const hits = narrow ? [] : localMatch();
      if (hits.length) return at(nearest(hits));
      if (words) {
        const spans = quotes(lines).filter(([a, b]) => left < a && b <= right && free(a - 1, b));
        if (spans.length === 1) return placed(spans[0]);
      }
      const match = similar();
      if (match) return at(match[0], "edited", Math.max(match[1], extent));
    }
  }
  // A moved block can use an unclaimed copy only. Its original text may have changed.
  if (copies.length) {
    const chosen = choose(copies);
    if (chosen.state !== "drifted") return chosen;
  }
  if (state === "placed" && words) {
    const hits = quotes(lines).filter(([a, b]) => free(a - 1, b));
    if (hits.length === 1) return placed(hits[0]);
  }
  return drift();
}
