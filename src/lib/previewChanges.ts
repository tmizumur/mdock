import { diffArrays } from "diff";
import { splitLines } from "./diffRows";

/** 行番号は 0 始まり、終端は範囲に含めない。 */
export type LineChange = { beforeStart: number; beforeEnd: number; start: number; end: number };
export const CHANGE_HIGHLIGHT_MS = 4000;
type LineHighlight = { start: number; end: number; expiresAt: number };
export type PreviewUpdate = { highlights: LineHighlight[] };

function trimMatchingEdges(before: string[], after: string[], { beforeStart, beforeEnd, start, end }: LineChange): LineChange {
  while (beforeStart < beforeEnd && start < end && before[beforeStart] === after[start]) {
    beforeStart++;
    start++;
  }
  while (beforeEnd > beforeStart && end > start && before[beforeEnd - 1] === after[end - 1]) {
    beforeEnd--;
    end--;
  }
  return { beforeStart, beforeEnd, start, end };
}

function uniqueLines(lines: string[], start: number, end: number) {
  const indices = new Map<string, number>();
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (line) indices.set(line, indices.has(line) ? -1 : i);
  }
  return indices;
}

/** 通常の差分が時間切れになっても、両方に一度だけ現れる行を順に対応付ける。 */
function changesBetweenMatches(before: string[], after: string[]): LineChange[] {
  const middle = trimMatchingEdges(before, after, { beforeStart: 0, beforeEnd: before.length, start: 0, end: after.length });
  const oldLines = uniqueLines(before, middle.beforeStart, middle.beforeEnd);
  const newLines = uniqueLines(after, middle.start, middle.end);
  type Match = { before: number; after: number; previous?: Match };
  // 移動した行で並び順が逆転しないよう、最長の増加部分列を選ぶ。
  const tails: Match[] = [];
  for (const [line, oldIndex] of oldLines) {
    const newIndex = newLines.get(line);
    if (oldIndex < 0 || newIndex === undefined || newIndex < 0) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (tails[mid].after < newIndex) low = mid + 1;
      else high = mid;
    }
    tails[low] = { before: oldIndex, after: newIndex, previous: tails[low - 1] };
  }
  const matches: Match[] = [{ before: middle.beforeEnd, after: middle.end }];
  for (let match: Match | undefined = tails[tails.length - 1]; match; match = match.previous) matches.push(match);

  const changes: LineChange[] = [];
  let { beforeStart, start } = middle;
  for (const match of matches.reverse()) {
    const change = trimMatchingEdges(before, after, { beforeStart, start, beforeEnd: match.before, end: match.after });
    if (change.beforeStart !== change.beforeEnd || change.start !== change.end) changes.push(change);
    beforeStart = match.before + 1;
    start = match.after + 1;
  }
  return changes;
}

export function previewLineChanges(before: string, after: string): LineChange[] {
  const a = before.replace(/\r\n?/g, "\n");
  const b = after.replace(/\r\n?/g, "\n");
  if (a === b) return [];
  const previousLines = splitLines(a);
  const currentLines = splitLines(b);
  const parts = diffArrays(previousLines, currentLines, { timeout: 30 });
  if (!parts) return changesBetweenMatches(previousLines, currentLines);
  const changes: LineChange[] = [];
  let previous = 0;
  let current = 0;
  let change: LineChange | undefined;
  for (const part of parts) {
    const count = part.count;
    if (!part.added && !part.removed) {
      previous += count;
      current += count;
      change = undefined;
      continue;
    }
    if (!change) {
      change = { beforeStart: previous, beforeEnd: previous, start: current, end: current };
      changes.push(change);
    }
    if (part.removed) change.beforeEnd = previous += count;
    else change.end = current += count;
  }
  return changes;
}

export function lineAfterChanges(line: number, changes: LineChange[]): number {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (changes[mid].beforeStart <= line) low = mid + 1;
    else high = mid;
  }
  const change = changes[low - 1];
  if (!change) return line;
  if (line < change.beforeEnd) {
    return change.start + Math.min(line - change.beforeStart, Math.max(0, change.end - change.start - 1));
  }
  return line + change.end - change.beforeEnd;
}

export function nextPreviewUpdate(before: string, after: string, previous?: PreviewUpdate): PreviewUpdate {
  const changes = previewLineChanges(before, after);
  const now = Date.now();
  const highlights = (previous?.highlights ?? []).filter((range) => range.expiresAt > now).map((range) => {
    const start = lineAfterChanges(range.start, changes);
    const end = range.start === range.end ? start : lineAfterChanges(range.end - 1, changes) + 1;
    return { ...range, start, end };
  });
  for (const { start, end } of changes) highlights.push({ start, end, expiresAt: now + CHANGE_HIGHLIGHT_MS });
  highlights.sort((a, b) => a.start - b.start);
  return { highlights };
}

type PreviewBlock = { element: HTMLElement; start: number; end: number; firstChild?: HTMLElement };

function blocksIn(root: HTMLElement): PreviewBlock[] {
  const blocks: PreviewBlock[] = [];
  const collect = (parent: Element) => {
    for (const el of parent.children) {
      if (!(el instanceof HTMLElement) || !el.hasAttribute("data-line") || !el.hasAttribute("data-line-end")) continue;
      const block = { element: el, start: Number(el.dataset.line), end: Number(el.dataset.lineEnd) };
      const index = blocks.length;
      if (el.matches("blockquote, .markdown-alert, ul, ol, li")) collect(el);
      const firstChild = blocks[index];
      if (!firstChild) blocks.push(block);
      // 子を優先し、箇条書きの先頭行など親自身に対応する範囲だけを残す。
      else if (block.start < firstChild.start) {
        blocks.splice(index, 0, { ...block, end: firstChild.start, firstChild: firstChild.element });
      }
    }
  };
  for (const chunk of root.children) if (chunk.classList.contains("md-chunk")) collect(chunk);
  return blocks;
}

export function changedPreviewBlocks(root: HTMLElement, highlights: LineHighlight[], complete: boolean): Map<HTMLElement, number> {
  const blocks = blocksIn(root);
  const marked = new Map<HTMLElement, number>();
  const mark = (block: HTMLElement, until: number) => marked.set(block, Math.max(marked.get(block) ?? 0, until));
  let index = 0;
  for (const { start, end, expiresAt } of highlights) {
    while (index < blocks.length && blocks[index].end <= start) index++;
    if (start === end) {
      // 削除だけの場合は、削除箇所の次に見えるブロックを示す。
      const nearest = blocks[index] ?? (complete ? blocks[blocks.length - 1] : undefined);
      if (nearest) mark(nearest.element, expiresAt);
    } else {
      for (let i = index; i < blocks.length && blocks[i].start < end; i++) mark(blocks[i].element, expiresAt);
    }
  }
  return marked;
}

export type PreviewAnchor = { line: number; offset: number };

export function capturePreviewAnchor(root: HTMLElement, scroller: HTMLElement): PreviewAnchor | undefined {
  if (scroller.clientHeight <= 0) return;
  const top = scroller.getBoundingClientRect().top;
  const blocks = blocksIn(root);
  // 上端より下に見えている最初のブロックを探す。
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const block = blocks[mid];
    const bottom = block.firstChild?.getBoundingClientRect().top ?? block.element.getBoundingClientRect().bottom;
    if (bottom <= top) low = mid + 1;
    else high = mid;
  }
  const block = blocks[low];
  if (!block) return;
  const offset = block.element.getBoundingClientRect().top - top;
  if (offset < scroller.clientHeight) return { line: block.start, offset };
}

export function restorePreviewAnchor(root: HTMLElement, scroller: HTMLElement, anchor: PreviewAnchor, complete: boolean): boolean {
  const blocks = blocksIn(root);
  const block = blocks.find((block) => block.end > anchor.line) ?? (complete ? blocks[blocks.length - 1] : undefined);
  if (!block) return false;
  scroller.scrollTop += block.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
  return true;
}
