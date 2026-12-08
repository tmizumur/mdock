import { type Entry, norm } from "./api";

export type Creating = { dir: string; isDir: boolean };
export type Row =
  | { kind: "entry"; entry: Entry; depth: number; parent: string }
  | { kind: "create"; dir: string; isDir: boolean; depth: number };

type TreeRevealTarget = { path: string; parents: string[]; unloadedFolder?: string };

/** ツリーが持つ表記で表示先を探す。表記違いの候補はファイルシステムでの確認が必要。 */
export function findTreeRevealTarget(root: string | null, entries: Entry[], path: string): TreeRevealTarget | undefined {
  if (!root) return;
  const parts = norm(path).split("/");
  const rootParts = norm(root).replace(/\/+$/, "").split("/");
  const names = parts.slice(rootParts.length);
  if (!names.length || rootParts.some((part, i) => part.toLowerCase() !== parts[i].toLowerCase())) return;

  const parents: string[] = [];
  for (const [i, name] of names.entries()) {
    let entry = entries.find((item) => item.name === name);
    if (!entry) {
      const key = name.toLowerCase();
      const matches = entries.filter((item) => item.name.toLowerCase() === key);
      if (matches.length !== 1) return;
      entry = matches[0];
    }
    if (i === names.length - 1) return { path: entry.path, parents };
    if (!entry.is_dir) return;
    parents.push(entry.path);
    if (entry.loaded === false) {
      const rest = names.slice(i + 1).join("/");
      return { path: `${entry.path}/${rest}`, parents, unloadedFolder: entry.path };
    }
    entries = entry.children;
  }
}

export function isFolderOpen(path: string, depth: number, open: Record<string, boolean>, expandTop: boolean) {
  return open[path] ?? (expandTop && depth === 0);
}

export function treeRows(
  entries: Entry[],
  root: string,
  { open, expandTop, creating }: {
    open: Record<string, boolean>;
    expandTop: boolean;
    creating: Creating | null;
  },
): Row[] {
  const rows: Row[] = [];
  if (creating && norm(creating.dir) === norm(root)) rows.push({ kind: "create", dir: root, isDir: creating.isDir, depth: 0 });
  const walk = (list: Entry[], depth: number, parent: string) => {
    for (const entry of list) {
      rows.push({ kind: "entry", entry, depth, parent });
      if (entry.is_dir && isFolderOpen(entry.path, depth, open, expandTop)) {
        if (creating && creating.dir === entry.path) rows.push({ kind: "create", dir: entry.path, isDir: creating.isDir, depth: depth + 1 });
        walk(entry.children, depth + 1, entry.path);
      }
    }
  };
  walk(entries, 0, root);
  return rows;
}
