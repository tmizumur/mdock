import { invoke } from "@tauri-apps/api/core";

export const MAX_SEARCH_RESULTS = 5000;

export type FolderMatch = {
  line: number;
  text: string;
  start: number;
  end: number;
  column: number;
  length: number;
};

type FileMatches = {
  path: string;
  relativePath: string;
  matches: FolderMatch[];
};

export type FolderSearchResults = {
  files: FileMatches[];
  count: number;
  truncated: boolean;
};

export type SearchLocation = {
  line: number;
  nonce: number;
  column: number;
  length: number;
  query: string;
  matchText: string;
  regex?: boolean;
};

export function searchFolder(root: string, query: string, caseSensitive: boolean, regex: boolean, paths?: string[]) {
  return invoke<FolderSearchResults>("search_folder", { root, query, caseSensitive, regex, maxResults: MAX_SEARCH_RESULTS, paths });
}

export function cancelFolderSearch() {
  return invoke<void>("search_cancel");
}

export function searchChangePaths(root: string, paths: string[]) {
  const base = root.replace(/\/+$/, "");
  return paths.flatMap((path) => {
    const rule = /\/(?:\.gitignore|\.ignore|\.git\/info\/exclude)$/.exec(path);
    const target = rule ? path.slice(0, rule.index) : path.replace(/\/+$/, "");
    if (target === base || (rule && base.startsWith(`${target}/`))) return [root];
    return target.startsWith(`${base}/`) ? [target] : [];
  });
}

export function withoutSearchPaths(results: FolderSearchResults, paths: Iterable<string>): FolderSearchResults {
  const changed = new Set(Array.from(paths, (path) => path.replace(/\/+$/, "")));
  if (!changed.size) return results;
  let count = results.count;
  const files = results.files.filter((file) => {
    for (let path = file.path; ; path = path.slice(0, path.lastIndexOf("/"))) {
      if (changed.has(path)) {
        count -= file.matches.length;
        return false;
      }
      if (!path.includes("/")) return true;
    }
  });
  return { ...results, files, count };
}

export function mergeSearchResults(previous: FolderSearchResults, paths: string[], update: FolderSearchResults): FolderSearchResults | undefined {
  const kept = withoutSearchPaths(previous, paths);
  const total = kept.count + update.count;
  // 上限のために読まなかったファイルから、空いた分を補い直す。
  if (previous.truncated && total < MAX_SEARCH_RESULTS) return undefined;
  const files = [...kept.files, ...update.files].sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
  let remaining = MAX_SEARCH_RESULTS;
  const limited: FileMatches[] = [];
  for (const file of files) {
    if (remaining <= 0) break;
    limited.push(file.matches.length <= remaining ? file : { ...file, matches: file.matches.slice(0, remaining) });
    remaining -= file.matches.length;
  }
  return { files: limited, count: Math.min(total, MAX_SEARCH_RESULTS), truncated: previous.truncated || update.truncated || remaining <= 0 };
}

export function splitMatch({ text, start, end }: Pick<FolderMatch, "text" | "start" | "end">) {
  return { before: text.slice(0, start), match: text.slice(start, end), after: text.slice(end) };
}

export function sourceMatch(text: string, { column, length, matchText }: SearchLocation) {
  if (column + length > text.length) return "";
  const match = text.slice(column, column + length);
  return match.startsWith(matchText) ? match : "";
}

/** 表示する本文で一致を確かめ、ずれていれば一致箇所を特定できるときに追う。 */
export function locateSearchMatch(content: string, location: SearchLocation, disk: string) {
  const { line, column, length, matchText } = location;
  const lines = content.split(/\r\n?|\n/);
  const matches = (text: string | undefined): text is string =>
    text !== undefined && (length ? !!sourceMatch(text, location) : column <= text.length);
  if ((location.regex || !length) && content !== disk) {
    // 正規表現は前後の文字にも依存するため、ディスクと同じ行だけを使う。
    const text = disk.split(/\r\n?|\n/)[line];
    if (!matches(text)) return undefined;
    if (lines[line] === text) return location;
    const moved = lines.indexOf(text);
    return moved >= 0 && lines.indexOf(text, moved + 1) < 0 ? { ...location, line: moved } : undefined;
  }
  if (matches(lines[line])) return location;
  // 抜粋で一部が省略されている一致は、別の位置を特定できない。
  if (location.regex || !length || matchText.length !== length) return undefined;
  let found: SearchLocation | undefined;
  for (const [line, text] of lines.entries()) {
    const column = text.indexOf(matchText);
    if (column < 0) continue;
    if (found || text.indexOf(matchText, column + 1) >= 0) return undefined;
    found = { ...location, line, column };
  }
  return found;
}

// 同じ結果への移動は、タブやモードを切り替えても繰り返さない。
export const handledSearchLocations = new WeakSet<SearchLocation>();
export const SEARCH_HIGHLIGHT_MS = 2000;

export function previewSearchBlock(root: HTMLElement, line: number) {
  let block: HTMLElement | undefined;
  let blockLine = -1;
  for (const el of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const start = Number(el.dataset.line);
    if (!Number.isFinite(start) || start < 0) continue;
    if (!block || (start <= line && (blockLine > line || start >= blockLine))) {
      block = el;
      blockLine = start;
    }
  }
  return block ? { block, blockLine } : undefined;
}

// 同じブロックに同じ文字列が並ぶときの、一致の順番を求める。
export function previewMatchIndex(lines: string[], blockLine: number, location: SearchLocation, match: string) {
  if (!match) return 0;
  let index = 0;
  for (let line = blockLine; line <= location.line; line++) {
    const text = lines[line] ?? "";
    const end = line === location.line ? location.column : text.length;
    for (let at = text.indexOf(match); at >= 0 && at + match.length <= end; at = text.indexOf(match, at + match.length)) {
      index++;
    }
  }
  return index;
}
