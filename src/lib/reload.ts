// タブをディスクから読み直す・保存した内容をほかのタブに配るときの判断（純粋な関数）。
// useLiveReload（監視からの再読み込み）と useWorkspace（検索結果を開くときの再読み込み・保存）で共有する。
import type { DiskStamp, TextFormat, TextInfo, TextReadResult } from "./api";
import { type DiffSide, type DiffTab, type DocTab, type Tab, isDirty, markExternalUpdate, receiveDiffText, receiveDocText, sameDocDiskState } from "./tabs";

/** 読み込みを強制する（大きなファイルなどの警告を越えて開いた）パス。復元中のタブは数えない。 */
export function forcedPaths(tabs: readonly Tab[]): Set<string> {
  const forced = new Set<string>();
  for (const tab of tabs) {
    if (tab.restore) continue;
    if (tab.kind === "doc" && tab.force) forced.add(tab.path);
    if (tab.kind === "diff") {
      if (tab.reads?.left?.force) forced.add(tab.left);
      if (tab.reads?.right?.force) forced.add(tab.right);
    }
  }
  return forced;
}

export type ReloadContext = {
  /** そのパスの読み込み結果（もっと新しい読み込みが始まっていれば undefined） */
  resultFor: (path: string) => TextReadResult | undefined;
  forced: ReadonlySet<string>;
  /** 名前の変更・移動を追った先 */
  moved?: ReadonlyMap<string, { path: string; info: TextInfo }>;
};

/** 開いている文書タブに、ディスクから読み直した結果を反映する。 */
export function reloadDoc(prior: DocTab, tab: DocTab, { resultFor, forced, moved }: ReloadContext): DocTab {
  // 読み込み中に保存や手動の再読み込みが終わったタブは、古い読み込み結果で上書きしない。
  if (!sameDocDiskState(prior, tab)) return tab;
  const result = resultFor(tab.path);
  const force = forced.has(tab.path) || undefined;
  if (!result) return tab;
  if (result.info) return markExternalUpdate(tab, receiveDocText(tab, result.info, force));
  const to = moved?.get(tab.path);
  if (to && !tab.readError) return { ...receiveDocText(tab, to.info, force), path: to.path };
  if (result.error.code === "not_found" && !tab.readError) {
    return tab.deleted ? tab : { ...tab, deleted: true, external: undefined, comparedExternal: undefined };
  }
  if (isDirty(tab) && !tab.readError) {
    return { ...tab, deleted: false, external: undefined, externalReadError: result.error };
  }
  return { ...tab, deleted: false, external: undefined, externalReadError: undefined, readError: result.error };
}

/** 差分タブの左右に、ディスクから読み直した結果を反映する。 */
export function reloadDiff(prior: DiffTab, tab: DiffTab, { resultFor, forced }: ReloadContext): DiffTab {
  if (tab.comparison) return tab;
  let next = tab;
  for (const side of ["left", "right"] as const satisfies DiffSide[]) {
    const path = tab[side];
    const key = side === "left" ? "leftText" : "rightText";
    const result = resultFor(path);
    const previous = tab.reads?.[side];
    const force = forced.has(path) || undefined;
    if (!result || prior[side] !== path || prior[key] !== tab[key] || prior.reads?.[side] !== previous) continue;
    if (result.info || previous?.error || result.error.code === "not_found" || result.error.code === "large_file" || result.error.code === "too_large") {
      next = receiveDiffText(next, side, result, result.info ? force : previous?.force);
    }
  }
  return next;
}

/** 読み直しの対象だったタブ（prior は読み込み開始時の状態）に結果を反映する。復元中のタブは呼び出し側で扱う。 */
export function reloadTab(prior: Tab | undefined, tab: Tab, context: ReloadContext): Tab {
  if (!prior || prior.restore || tab.restore) return tab;
  if (tab.kind === "diff") return prior.kind === "diff" ? reloadDiff(prior, tab, context) : tab;
  return prior.kind === "doc" ? reloadDoc(prior, tab, context) : tab;
}

export type SavedFile = { path: string; tabId: string; text: string; format: TextFormat; diskStamp: DiskStamp };

/**
 * 保存した内容を、同じファイルを開いているタブに配る。
 * 保存したタブは保存済みにし、ほかのタブ（差分の左右も）は読み直したのと同じに扱う。
 */
export function applySavedFile(tab: Tab, { path, tabId, text, format, diskStamp }: SavedFile): Tab {
  const info: TextInfo = { text, encoding: format.encoding ?? "UTF-8", bom: format.bom ?? false, lossy: false, diskStamp };
  if (tab.kind === "doc" && tab.path === path) {
    if (tab.id === tabId) {
      return {
        ...tab, ...format, saved: text, diskStamp, savedBom: undefined, lossy: undefined, external: undefined,
        comparedExternal: undefined, externalReadError: undefined, deleted: false, readError: undefined,
      };
    }
    return receiveDocText(tab, info);
  }
  if (tab.kind === "diff" && (tab.left === path || tab.right === path)) {
    const result = { info };
    const next = tab.left === path ? receiveDiffText(tab, "left", result, tab.reads?.left?.force) : tab;
    return tab.right === path ? receiveDiffText(next, "right", result, tab.reads?.right?.force) : next;
  }
  return tab;
}
