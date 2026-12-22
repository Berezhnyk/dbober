export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  /** Line numbers in the old and new text, 1-based. */
  a?: number;
  b?: number;
}

/** The largest changed block compared line by line; bigger ones are first cut at lines both sides have once. */
const MAX_CELLS = 1_000_000;

/** A line diff (longest common subsequence). Large texts are split at common lines, so memory stays small. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const out: DiffLine[] = [];
  diffRange(a, b, 0, a.length, 0, b.length, out);
  return out;
}

function diffRange(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number, out: DiffLine[]) {
  const same = (i: number, j: number) => out.push({ kind: "same", text: a[i]!, a: i + 1, b: j + 1 });
  const del = (i: number) => out.push({ kind: "del", text: a[i]!, a: i + 1 });
  const add = (j: number) => out.push({ kind: "add", text: b[j]!, b: j + 1 });
  while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) same(a0++, b0++);
  let tail = 0;
  while (a1 > a0 && b1 > b0 && a[a1 - 1] === b[b1 - 1]) {
    a1--;
    b1--;
    tail++;
  }
  const n = a1 - a0;
  const m = b1 - b0;
  if (n * m > MAX_CELLS) {
    let i = a0;
    let j = b0;
    for (const [ai, bj] of anchors(a, b, a0, a1, b0, b1)) {
      diffRange(a, b, i, ai, j, bj, out);
      same(ai, bj);
      i = ai + 1;
      j = bj + 1;
    }
    if (i > a0 || j > b0) diffRange(a, b, i, a1, j, b1, out);
    else {
      // Nothing in common to cut at: a rewrite.
      while (i < a1) del(i++);
      while (j < b1) add(j++);
    }
  } else {
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] = a[a0 + i] === b[b0 + j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[a0 + i] === b[b0 + j]) same(a0 + i++, b0 + j++);
      else if (j < m && (i >= n || lcs[i]![j + 1]! > lcs[i + 1]![j]!)) add(b0 + j++);
      else del(a0 + i++);
    }
  }
  for (let k = 0; k < tail; k++) same(a1 + k, b1 + k);
}

/** Lines that appear once on each side, in an order both sides share (patience diff). */
function anchors(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number): [number, number][] {
  const once = (lines: string[], from: number, to: number) => {
    const at = new Map<string, number>();
    for (let i = from; i < to; i++) at.set(lines[i]!, at.has(lines[i]!) ? -1 : i);
    return at;
  };
  const inB = once(b, b0, b1);
  const pairs: [number, number][] = [];
  for (const [line, i] of once(a, a0, a1)) {
    const j = inB.get(line);
    if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]);
  }
  // Longest increasing run of positions in b.
  const tops: number[] = [];
  const prev = new Array<number>(pairs.length).fill(-1);
  pairs.forEach(([, j], k) => {
    let lo = 0;
    let hi = tops.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tops[mid]!]![1] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo) prev[k] = tops[lo - 1]!;
    tops[lo] = k;
  });
  const out: [number, number][] = [];
  for (let k = tops.at(-1) ?? -1; k >= 0; k = prev[k]!) out.push(pairs[k]!);
  return out.reverse();
}

/** Collapses long unchanged runs, keeping `context` lines around each change. */
export function withContext(lines: DiffLine[], context = 3): (DiffLine | { kind: "gap"; count: number })[] {
  const keep = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.kind !== "same") for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: (DiffLine | { kind: "gap"; count: number })[] = [];
  let gap = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (gap) out.push({ kind: "gap", count: gap });
      gap = 0;
      out.push(l);
    } else gap++;
  });
  if (gap) out.push({ kind: "gap", count: gap });
  return out;
}
