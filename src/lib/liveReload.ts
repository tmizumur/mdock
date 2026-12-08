/** 外部（AI・ほかのエディタ・git など）での変更を、ツリーと開いているタブに反映するための計算 */

import { type Entry, type Stat, norm } from "./api";

/** watcher から届く変更 */
export type FsChange = { paths: string[]; rescan: boolean };

export const FILES_CHANGED = "mdock:files-changed";

declare global {
  interface WindowEventMap {
    [FILES_CHANGED]: CustomEvent<FsChange>;
  }
}

const treePath = (p: string) => norm(p).replace(/\/+$/, "");
/** 大文字小文字を無視して比較するときのキー */
export const pathKey = (p: string) => treePath(p).toLowerCase();

const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/"));

/**
 * 変更が path に関係するか。自身が変わったときのほか、上のフォルダのパスで届いた
 * （フォルダごと移動・削除された、FSEvents がまとめて知らせた）ときも関係ありとする。
 */
export function changeMatcher(change: FsChange): (path: string) => boolean {
  if (change.rescan) return () => true;
  const set = new Set(change.paths.map(pathKey));
  return (path) => {
    for (let k = pathKey(path); k.length > 0; k = parentOf(k)) if (set.has(k)) return true;
    return false;
  };
}

/** changed の中で、path 自身か上のフォルダにあたるもの（元の大文字小文字のまま） */
export function matchedAncestor(changed: string[], path: string): string | undefined {
  const keys = new Map(changed.map((c) => [pathKey(c), c]));
  for (let k = pathKey(path); k.length > 0; k = parentOf(k)) {
    const hit = keys.get(k);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** ツリーに出さないフォルダ（Rust の SKIP_DIRS と同じ） */
const SKIP = new Set(["node_modules", "target", "dist", "build", ".git", ".venv", "__pycache__", ".next", ".cache", ".turbo", ".svn", ".hg"]);

/** ツリーの表示に関係しない変更か（対象フォルダの外、除外フォルダとその中身、.DS_Store） */
export function irrelevantForTree(root: string, path: string): boolean {
  const r = pathKey(root);
  const k = pathKey(path);
  if (k !== r && !k.startsWith(r + "/")) return true;
  const segs = norm(path).slice(norm(root).replace(/\/+$/, "").length + 1).split("/").filter(Boolean);
  return segs.some((s) => SKIP.has(s) || s === ".DS_Store");
}

type TreeIndex = { get(path: string): Entry | undefined };

export function indexTree(tree: Entry[]): TreeIndex {
  const exact = new Map<string, Entry>();
  const folded = new Map<string, Entry | null>();
  const walk = (es: Entry[]) => {
    for (const e of es) {
      const key = treePath(e.path);
      const parent = parentOf(key);
      const siblingKey = parent + key.slice(parent.length).toLowerCase();
      exact.set(key, e);
      folded.set(siblingKey, folded.has(siblingKey) ? null : e);
      if (e.is_dir) walk(e.children);
    }
  };
  walk(tree);
  const root = tree.length ? parentOf(treePath(tree[0].path)) : "";
  const rootDepth = root.split("/").length;
  return {
    get(path) {
      const key = treePath(path);
      const entry = exact.get(key);
      if (entry || !pathKey(key).startsWith(pathKey(root) + "/")) return entry;
      // 先に親フォルダの表記を解決し、別の枝の同名ファイルを拾わない。
      let parent = root;
      let match: Entry | undefined;
      for (const name of key.split("/").slice(rootDepth)) {
        match = exact.get(`${parent}/${name}`) ?? folded.get(`${parent}/${name.toLowerCase()}`) ?? undefined;
        if (!match) return undefined;
        parent = treePath(match.path);
      }
      return match;
    },
  };
}

/** 新しく現れたパスで保存済みの内容が一致するか */
export function isMoveMatch(previous: TreeIndex, path: string, saved: string, text: string): boolean {
  return !previous.get(path) && saved.trim() !== "" && text === saved;
}

/** 一度に部分的に読み直すフォルダの上限。これより多ければ全体を読み直す */
const MAX_DIRS = 30;

/**
 * ツリーのうち読み直すフォルダ。"all" なら全体、空なら読み直さなくてよい。
 * - ツリーにあるファイルが今もファイルとしてある（中身が変わっただけ）→ 何もしない
 * - 新しくできた・消えた・種類が変わった → それを含むフォルダ（ツリーにある一番近いもの）を読み直す
 * - ツリーにあるフォルダ自体のパスで届いた → そのフォルダを読み直す
 */
export function dirsToReread(
  root: string,
  index: TreeIndex,
  changed: string[],
  stats: Map<string, Stat>,
): string[] | "all" {
  const rootKey = pathKey(root);
  const dirs = new Map<string, string>();
  /** p を含むフォルダのうち、ツリーにある一番近いもの */
  const nearestDir = (p: string) => {
    for (let d = parentOf(treePath(p)); pathKey(d).length > rootKey.length; d = parentOf(d)) {
      const entry = index.get(d);
      if (entry?.is_dir) return entry;
    }
  };
  for (const c of changed) {
    if (pathKey(c) === rootKey) return "all";
    const e = index.get(c);
    const st = stats.get(c);
    if (e && st?.exists && e.is_dir === st.is_dir) {
      if (!e.is_dir || e.loaded === false) continue;
      dirs.set(treePath(e.path), e.path);
      continue;
    }
    const d = nearestDir(c);
    if (!d) return "all";
    if (d.loaded === false) continue;
    dirs.set(treePath(d.path), d.path);
  }
  // 上のフォルダを読み直すなら、その中は読み直さなくてよい
  const keys = [...dirs.keys()].sort();
  const keep: string[] = [];
  for (const k of keys) if (!keep.some((a) => k.startsWith(a + "/"))) keep.push(k);
  if (keep.length > MAX_DIRS) return "all";
  return keep.map((k) => dirs.get(k)!);
}

/** 構造が同じか（同じなら再描画しない） */
export function sameEntries(a: Entry[], b: Entry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.path !== y.path || x.name !== y.name || x.is_dir !== y.is_dir) return false;
    if ((x.loaded === false) !== (y.loaded === false)) return false;
    if (x.is_dir && !sameEntries(x.children, y.children)) return false;
  }
  return true;
}

/**
 * dir の中身を children に差し替えたツリー（変わらない部分は同じオブジェクトのまま）。
 * dir がツリーに見つからなければ null。
 */
export function spliceTree(tree: Entry[], dir: string, children: Entry[], onlyUnloaded = false): Entry[] | null {
  let found = false;
  const visit = (es: Entry[]): Entry[] => {
    let changed = false;
    const out = es.map((e) => {
      if (!e.is_dir) return e;
      if (e.path === dir) {
        found = true;
        if (e.loaded !== false && (onlyUnloaded || sameEntries(e.children, children))) return e;
        changed = true;
        return { ...e, children, loaded: true };
      }
      if (dir.startsWith(e.path + "/") || dir.startsWith(e.path + "\\")) {
        const next = visit(e.children);
        if (next !== e.children) {
          changed = true;
          return { ...e, children: next };
        }
      }
      return e;
    });
    return changed ? out : es;
  };
  const next = visit(tree);
  return found ? next : null;
}
