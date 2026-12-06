/// <reference lib="es2022.intl" />

import { diffArrays, diffLines, type Change } from "diff";

export type Cell = { n: number; text: string };
export type Row = { left: Cell | null; right: Cell | null; kind: "same" | "change" | "del" | "add" };

export type WordPart = { text: string; changed: boolean };

const wordSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : undefined;
const wordPattern = /[\p{Script=Latin}\p{N}\p{M}_]+|\s+|\S/gu;
const MAX_WORD_DIFF_LENGTH = 16_384;

function wordTokens(text: string): string[] {
  if (wordSegmenter) return Array.from(wordSegmenter.segment(text), ({ segment }) => segment);
  return text.match(wordPattern) ?? [];
}

function wordLookup(text: string): (index: number) => { index: number; segment: string } | undefined {
  const segments = wordSegmenter?.segment(text);
  if (segments) return (index) => segments.containing(index);
  return (index) => {
    for (const match of text.matchAll(wordPattern)) {
      if (index < match.index! + match[0].length) return { index: match.index!, segment: match[0] };
    }
  };
}

function sharedWordEdges(before: string, after: string) {
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  while (prefix + suffix < limit && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;

  const needed = (before.length + after.length - MAX_WORD_DIFF_LENGTH) / 2;
  if (prefix + suffix < needed) return;

  // 長い共通部分は語に分割せず、切り口にある語だけを調べる。
  const beforeWordAt = wordLookup(before);
  const afterWordAt = wordLookup(after);
  while (prefix > 0) {
    const boundary = Math.min(beforeWordAt(prefix)?.index ?? prefix, afterWordAt(prefix)?.index ?? prefix);
    if (boundary === prefix) break;
    prefix = boundary;
    if (prefix + suffix < needed) return;
  }
  const skipToBoundary = (word: ReturnType<typeof beforeWordAt>, index: number) =>
    word && word.index < index ? word.index + word.segment.length - index : 0;
  while (suffix > 0) {
    const left = before.length - suffix;
    const right = after.length - suffix;
    const skip = Math.max(skipToBoundary(beforeWordAt(left), left), skipToBoundary(afterWordAt(right), right));
    if (!skip) break;
    suffix -= skip;
    if (prefix + suffix < needed) return;
  }
  return { prefix, suffix };
}

export function diffLineWords(before: string, after: string): { left: WordPart[]; right: WordPart[] } | undefined {
  if (before === after) return;
  const edges = before.length + after.length > MAX_WORD_DIFF_LENGTH
    ? sharedWordEdges(before, after) : { prefix: 0, suffix: 0 };
  if (!edges) return;
  const { prefix, suffix } = edges;
  const changes = diffArrays(
    wordTokens(before.slice(prefix, before.length - suffix)),
    wordTokens(after.slice(prefix, after.length - suffix)),
    { maxEditLength: 128 },
  );
  if (!changes) return;

  const left: WordPart[] = prefix ? [{ text: before.slice(0, prefix), changed: false }] : [];
  const right = [...left];
  for (const { added, removed, value } of changes) {
    const text = value.join("");
    if (!added) left.push({ text, changed: removed });
    if (!removed) right.push({ text, changed: added });
  }
  if (suffix) {
    const tail = { text: before.slice(-suffix), changed: false };
    left.push(tail);
    right.push(tail);
  }
  return { left, right };
}

export const splitLines = (s: string) => {
  const lines = s.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

function lineBigrams(text: string): Set<string> {
  const trimmed = text.trim();
  const sample = trimmed.length <= 128 ? trimmed : `${trimmed.slice(0, 64)} ${trimmed.slice(-64)}`;
  const chars = Array.from(sample);
  const pairs = new Set<string>();
  for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1] + chars[i]);
  return pairs;
}

function lineSimilarity(a: Set<string>, b: Set<string>): number {
  const smaller = a.size < b.size ? a : b;
  const larger = smaller === a ? b : a;
  let shared = 0;
  for (const pair of smaller) if (larger.has(pair)) shared++;
  return shared ? (2 * shared) / (a.size + b.size) : 0;
}

function alignChangedLines(before: string[], after: string[], append: (left?: string, right?: string) => void) {
  const leftBigrams = after.length ? before.map(lineBigrams) : [];
  const rightBigrams = before.length ? after.map(lineBigrams) : [];
  const windowSize = 32;
  let left = 0;
  let right = 0;
  while (left < before.length && right < after.length) {
    // 大きなブロックは 32 行ずつ比較し、後半を次の比較にも含める。
    const all = (before.length - left) * (after.length - right) <= 32_768;
    const leftCount = all ? before.length - left : Math.min(windowSize, before.length - left);
    const rightCount = all ? after.length - right : Math.min(windowSize, after.length - right);
    const stride = rightCount + 1;
    const scores = new Float64Array((leftCount + 1) * stride);
    const similarity = (i: number, j: number) => lineSimilarity(leftBigrams[left + i], rightBigrams[right + j]);
    for (let i = leftCount - 1; i >= 0; i--) {
      for (let j = rightCount - 1; j >= 0; j--) {
        const index = i * stride + j;
        scores[index] = Math.max(scores[index + stride + 1] + similarity(i, j), scores[index + stride], scores[index + 1]);
      }
    }

    let i = 0;
    let j = 0;
    const stepLimit = all ? Infinity : windowSize / 2;
    for (let step = 0; i < leftCount && j < rightCount && step < stepLimit; step++) {
      const index = i * stride + j;
      if (scores[index] === scores[index + stride + 1] + similarity(i, j)) {
        // 類似度が同じなら、先頭から順に左右を並べる。
        append(before[left + i++], after[right + j++]);
      } else if (scores[index] === scores[index + stride]) {
        append(before[left + i++]);
      } else {
        append(undefined, after[right + j++]);
      }
    }
    left += i;
    right += j;
  }
  for (; left < before.length; left++) append(before[left]);
  for (; right < after.length; right++) append(undefined, after[right]);
}

/** 行単位の差分を、左右に並べる行の一覧にする */
export function rowsFromChanges(changes: readonly Change[]): { rows: Row[]; added: number; removed: number } {
  const rows: Row[] = [];
  let ln = 1;
  let rn = 1;
  let added = 0;
  let removed = 0;
  let before: string[] = [];
  let after: string[] = [];
  const flush = () => {
    alignChangedLines(before, after, (l, r) => {
      const left = l === undefined ? null : { n: ln++, text: l };
      const right = r === undefined ? null : { n: rn++, text: r };
      rows.push({ left, right, kind: left && right ? "change" : left ? "del" : "add" });
    });
    before = [];
    after = [];
  };
  for (const part of changes) {
    const lines = splitLines(part.value);
    if (part.removed) {
      for (const line of lines) before.push(line);
      removed += lines.length;
    } else if (part.added) {
      for (const line of lines) after.push(line);
      added += lines.length;
    } else {
      flush();
      for (const text of lines) rows.push({ left: { n: ln++, text }, right: { n: rn++, text }, kind: "same" });
    }
  }
  flush();
  return { rows, added, removed };
}

export function buildRows(a: string, b: string) {
  return rowsFromChanges(diffLines(a, b));
}

export function countLines(text: string): number {
  let count = text.length > 0 && !text.endsWith("\n") ? 1 : 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    count++;
  }
  return count;
}

export function isTooLarge(a: string, b: string): boolean {
  return a.length + b.length >= 4_000_000 || countLines(a) + countLines(b) >= 20_000;
}

export type Result = ReturnType<typeof rowsFromChanges> | { tooLarge: true } | { error: string };

export function computeRows(a: string, b: string): Result {
  try {
    if (isTooLarge(a, b)) return { tooLarge: true };
    const changes = diffLines(a, b, { timeout: 10_000 });
    return changes ? rowsFromChanges(changes) : { tooLarge: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export type Item =
  | { type: "row"; row: Row }
  | { type: "fold"; id: number; start: number; end: number; count: number };

export function foldRows(rows: readonly Row[], context = 3, expanded?: ReadonlySet<number>): Item[] {
  const items: Item[] = [];
  const appendRows = (start: number, end: number) => {
    for (let i = start; i < end; i++) items.push({ type: "row", row: rows[i] });
  };

  let index = 0;
  while (index < rows.length) {
    if (rows[index].kind !== "same") {
      appendRows(index, index + 1);
      index++;
      continue;
    }

    const start = index;
    while (index < rows.length && rows[index].kind === "same") index++;
    const foldStart = start === 0 ? start : start + context;
    const foldEnd = index === rows.length ? index : index - context;
    const count = foldEnd - foldStart;

    if ((start === 0 && index === rows.length) || count <= 1 || expanded?.has(foldStart)) {
      appendRows(start, index);
    } else {
      appendRows(start, foldStart);
      items.push({ type: "fold", id: foldStart, start: foldStart, end: foldEnd, count });
      appendRows(foldEnd, index);
    }
  }
  return items;
}
