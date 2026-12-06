import { memo, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { beginDrag } from "../lib/dnd";
import { useVirtualizer } from "@tanstack/react-virtual";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ChevronRight, ChevronsDownUp, FilePlus, FolderPlus } from "lucide-react";
import { Entry, copyText, createEntry, dirname, isMarkdown, norm, renameEntry, trashEntry } from "../lib/api";
import { useTreeRevealTarget } from "../hooks/useTreeRevealTarget";
import { type Creating, type Row, isFolderOpen, treeRows } from "../lib/fileTree";
import { TreeIcon, fileIcon, folderIcon } from "../lib/fileIcons";
import { treeRowPadding, treeRowWidth } from "../lib/sidebarWidth";
import { ContextMenu, type MenuItem } from "./Dialogs";
import type { GitLookup, GitMark } from "../lib/git";

type Props = {
  ref?: Ref<FileTreeHandle>;
  root: string;
  entries: Entry[];
  openPaths: string[];
  /** 操作中のペインで表示しているファイル（ツリーの選択をこれに合わせる） */
  activePath?: string;
  onOpen: (path: string, otherPane: boolean, newTab: boolean, action?: "pin" | "create") => void;
  onLoadDirectory: (dir: string) => void;
  /** ファイルを作った・消したなど、ツリーを読み直してほしいとき */
  onChanged: () => void;
  /** 名前を変えたとき（開いているタブのパスを直す） */
  onRenamed: (from: string, to: string) => void;
  onError: (message: string) => void;
  /** git の変更状態（リポジトリでない・設定でオフのときは何も返さない） */
  git: GitLookup;
};

export type FileTreeHandle = { measureWidth: () => number; revealPath: (path: string) => void };

const ROW_H = 28;

export function ExplorerControls({ onCreate, onCollapse }: {
  onCreate?: (isDir: boolean) => void;
  onCollapse?: () => void;
}) {
  return (
    <div className="sidebar-head">
      <span className="sidebar-label">エクスプローラー</span>
      <div className="explorer-actions">
        <button className="icon-btn" title="新規ファイル" aria-label="新規ファイル" disabled={!onCreate} onClick={() => onCreate?.(false)}>
          <FilePlus size={15} />
        </button>
        <button className="icon-btn" title="新規フォルダ" aria-label="新規フォルダ" disabled={!onCreate} onClick={() => onCreate?.(true)}>
          <FolderPlus size={15} />
        </button>
        <button className="icon-btn" title="フォルダをすべて閉じる" aria-label="フォルダをすべて閉じる" disabled={!onCollapse} onClick={onCollapse}>
          <ChevronsDownUp size={15} />
        </button>
      </div>
    </div>
  );
}

/**
 * ファイルツリー。展開している行を平らなリストにして、見えている行だけ描く（1万ファイルでも軽い）。
 * ↑↓ で移動、→← で開閉、Enter で開く。右クリックでファイル操作。
 */
export default function FileTree({ ref, root, entries, openPaths, activePath, onOpen, onLoadDirectory, onChanged, onRenamed, onError, git }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const [expandTop, setExpandTop] = useState(true);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ path: string; explicit: boolean; scroll: boolean } | null>(null);
  const [creating, setCreating] = useState<Creating | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const target = useTreeRevealTarget(root, entries, reveal);

  const isOpen = (e: Entry, depth: number) => isFolderOpen(e.path, depth, open, expandTop);

  const rows = useMemo(
    () => treeRows(entries, root, { open, expandTop, creating }),
    [entries, root, open, expandTop, creating],
  );

  // 全体の再読み込みや深い文書への移動で、展開中のフォルダが未読になった場合も読み込む。
  useEffect(() => {
    for (const row of rows) {
      if (row.kind === "entry" && row.entry.loaded === false && isFolderOpen(row.entry.path, row.depth, open, expandTop)) {
        onLoadDirectory(row.entry.path);
      }
    }
  }, [rows, open, expandTop, onLoadDirectory]);

  // 明示的な表示要求なら、すでに展開済みの未読フォルダも再試行する。
  const retryFolder = reveal?.explicit ? target?.unloadedFolder : undefined;
  useEffect(() => {
    if (retryFolder) onLoadDirectory(retryFolder);
  }, [reveal, retryFolder, onLoadDirectory]);

  useImperativeHandle(ref, () => ({
    revealPath: (path) => setReveal({ path, explicit: true, scroll: true }),
    measureWidth() {
      const tree = scroller.current;
      if (!tree) return 0;
      const ctx = document.createElement("canvas").getContext("2d");
      if (!ctx) return 0;
      // .tree-name の継承元。折りたたみ中も、描画されていない行を同じフォントで測る。
      const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(tree);
      const measure = (name: string, weight: string, size: string) => {
        ctx.font = `${fontStyle} ${weight} ${size} ${fontFamily}`;
        // 画面では続く空白は 1 つにまとまる
        return ctx.measureText(name.replace(/\s+/g, " ")).width;
      };
      let widest = 0;
      for (const row of rows) {
        if (row.kind !== "entry") continue;
        const { name, path, is_dir: isDir } = row.entry;
        const bold = path === selected || (!isDir && openPaths.includes(path));
        const status = git.get(path);
        let statusWidth = 0;
        if (status && status.mark !== "I") {
          // 点は幅 6px と右余白 3px。文字バッジには左余白 6px がある。
          statusWidth = isDir || status.folder ? 9 : 6 + measure(gitBadge(status.mark), "600", "11px");
        }
        const nameWidth = measure(name, bold ? "600" : fontWeight, fontSize);
        widest = Math.max(widest, treeRowWidth(nameWidth, row.depth, isDir, statusWidth));
      }
      return Math.ceil(widest + treeScrollbarWidth(tree));
    },
  }), [git, openPaths, rows, selected]);

  const virt = useVirtualizer({
    count: rows.length,
    getItemKey: (i) => {
      const row = rows[i];
      return row.kind === "create" ? `create:${row.dir}:${row.isDir}` : row.entry.path;
    },
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });

  useLayoutEffect(() => {
    if (!creating) return;
    const index = rows.findIndex((r) => r.kind === "create");
    if (index >= 0) virt.scrollToIndex(index, { align: "auto" });
  }, [creating, rows, virt]);

  const indexOf = useCallback((path: string | null) => path ? rows.findIndex((r) => r.kind === "entry" && r.entry.path === path) : -1, [rows]);

  const selectManually = (path: string) => {
    setReveal(null);
    setSelected(path);
  };

  const select = (path: string) => {
    selectManually(path);
    const i = indexOf(path);
    if (i >= 0) virt.scrollToIndex(i, { align: "auto" });
  };

  const toggle = (e: Entry, depth: number, value = !isOpen(e, depth)) => {
    setOpen((o) => ({ ...o, [e.path]: value }));
  };

  // ---- ファイル操作 ----
  const startCreate = (dir: string, isDir: boolean) => {
    setOpen((o) => ({ ...o, [dir]: true }));
    setCreating({ dir, isDir });
  };
  const commitCreate = async (name: string) => {
    const c = creating;
    setCreating(null);
    if (!c || !name.trim()) return;
    try {
      const path = await createEntry(c.dir, name, c.isDir);
      selectManually(path);
      onChanged();
      if (!c.isDir) onOpen(path, false, false, "create");
    } catch (e) {
      onError(`作成できませんでした: ${e}`);
    }
  };
  const commitRename = async (path: string, name: string) => {
    setRenaming(null);
    const old = path.split("/").pop();
    if (!name.trim() || name === old) return;
    try {
      const to = await renameEntry(path, name);
      selectManually(to);
      onRenamed(path, to);
      onChanged();
    } catch (e) {
      onError(`名前を変更できませんでした: ${e}`);
    }
  };
  const trash = async (path: string) => {
    try {
      await trashEntry(path);
      onChanged();
    } catch (e) {
      onError(`ゴミ箱に移動できませんでした: ${e}`);
    }
  };
  const relPath = (p: string) => (norm(p).startsWith(norm(root) + "/") ? norm(p).slice(norm(root).length + 1) : p);
  const copyPath = (path: string) => copyText(path).catch(() => onError("パスをコピーできませんでした。"));

  const openMenu = (ev: React.MouseEvent, e: Entry | null) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (e) selectManually(e.path);
    const dir = e ? (e.is_dir ? e.path : dirname(e.path)) : root;
    const target = e?.path ?? root;
    setMenu({
      x: ev.clientX,
      y: ev.clientY,
      items: [
        { label: "新規ファイル", onClick: () => startCreate(dir, false) },
        { label: "新規フォルダ", onClick: () => startCreate(dir, true) },
        "sep",
        ...(e
          ? ([
              { label: "名前を変更", onClick: () => setRenaming(e.path) },
              { label: "ゴミ箱に入れる", onClick: () => trash(e.path) },
              "sep",
            ] as MenuItem[])
          : []),
        { label: "Finder で表示", onClick: () => revealItemInDir(target).catch((err) => onError(String(err))) },
        { label: "パスをコピー", onClick: () => copyPath(target) },
        { label: "相対パスをコピー", onClick: () => copyPath(e ? relPath(target) : "."), disabled: !e },
      ],
    });
  };

  // ---- キーボード操作 ----
  const onKeyDown = (ev: React.KeyboardEvent) => {
    if (renaming || creating || (ev.target as HTMLElement).tagName === "INPUT") return;
    const i = indexOf(selected);
    const row = rows[i];
    const entryRows = (from: number, step: number) => {
      for (let k = from; k >= 0 && k < rows.length; k += step) if (rows[k].kind === "entry") return rows[k];
      return undefined;
    };
    const go = (r: Row | undefined) => r?.kind === "entry" && select(r.entry.path);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      go(i < 0 ? entryRows(0, 1) : entryRows(i + 1, 1));
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      go(i < 0 ? entryRows(0, 1) : entryRows(i - 1, -1));
    } else if (row?.kind !== "entry") {
      return;
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      if (row.entry.is_dir) {
        if (!isOpen(row.entry, row.depth)) toggle(row.entry, row.depth, true);
        else if (row.entry.loaded === false) onLoadDirectory(row.entry.path);
        else go(entryRows(i + 1, 1));
      }
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      if (row.entry.is_dir && isOpen(row.entry, row.depth)) toggle(row.entry, row.depth, false);
      else if (row.parent !== root) select(row.parent);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (row.entry.is_dir) toggle(row.entry, row.depth);
      else onOpen(row.entry.path, ev.metaKey, ev.altKey);
    } else if (ev.key === "Backspace" && ev.metaKey) {
      ev.preventDefault();
      trash(row.entry.path);
    }
  };

  // 操作中のペインのファイルが変わったら、ツリーの選択も合わせる（親フォルダを開いて、見える位置までスクロール）
  useLayoutEffect(() => {
    setSelected(null);
    setReveal(activePath ? { path: activePath, explicit: false, scroll: !scroller.current?.contains(document.activeElement) } : null);
  }, [activePath, root]);
  useLayoutEffect(() => {
    if (!target) return;
    setSelected(target.path);
    const { parents } = target;
    setOpen((o) => parents.every((d, depth) => isFolderOpen(d, depth, o, expandTop))
      ? o : { ...o, ...Object.fromEntries(parents.map((d) => [d, true])) });
  }, [target, expandTop]);
  useLayoutEffect(() => {
    if (!reveal || !target) return;
    const i = indexOf(target.path);
    if (i < 0) return; // 親フォルダの読み込みを待つ
    setReveal((pending) => pending === reveal ? null : pending);
    if (reveal.scroll && (reveal.explicit || !scroller.current?.contains(document.activeElement))) virt.scrollToIndex(i, { align: "auto" });
  }, [reveal, target, indexOf, virt]);

  const createInSelection = (isDir: boolean) => {
    const row = rows[indexOf(selected)];
    const dir = row?.kind === "entry" ? (row.entry.is_dir ? row.entry.path : row.parent) : root;
    startCreate(dir, isDir);
  };

  return (
    <>
      <ExplorerControls onCreate={createInSelection} onCollapse={() => {
        setReveal(null);
        setExpandTop(false);
        setOpen({});
        setCreating(null);
      }} />
      {!rows.length ? (
        <div className="tree-empty" onContextMenu={(ev) => openMenu(ev, null)}>
          ファイルがありません
          {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
        </div>
      ) : (
        <div
          className="tree"
          ref={scroller}
          role="tree"
          tabIndex={0}
          onKeyDown={onKeyDown}
          onContextMenu={(ev) => openMenu(ev, null)}
        >
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((v) => {
              const r = rows[v.index];
              return (
                <div key={v.key} className="tree-item" style={{ transform: `translateY(${v.start}px)`, height: ROW_H }}>
                  {r.kind === "create" ? (
                    <NameInput
                      depth={r.depth}
                      isDir={r.isDir}
                      initial=""
                      placeholder={r.isDir ? "フォルダ名" : "ファイル名.md"}
                      onDone={commitCreate}
                      onCancel={() => setCreating(null)}
                    />
                  ) : renaming === r.entry.path ? (
                    <NameInput
                      depth={r.depth}
                      isDir={r.entry.is_dir}
                      name={r.entry.name}
                      initial={r.entry.name}
                      onDone={(n) => commitRename(r.entry.path, n)}
                      onCancel={() => setRenaming(null)}
                    />
                  ) : (
                    <Row
                      entry={r.entry}
                      gitMark={git.get(r.entry.path)?.mark}
                      gitFolder={git.get(r.entry.path)?.folder ?? false}
                      depth={r.depth}
                      expanded={r.entry.is_dir && isOpen(r.entry, r.depth)}
                      active={!r.entry.is_dir && openPaths.includes(r.entry.path)}
                      selected={selected === r.entry.path}
                      onClick={(ev) => {
                        selectManually(r.entry.path);
                        if (r.entry.is_dir) toggle(r.entry, r.depth);
                        else if (ev.detail > 1) onOpen(r.entry.path, ev.metaKey || ev.ctrlKey, ev.altKey, "pin");
                        else onOpen(r.entry.path, ev.metaKey || ev.ctrlKey, ev.altKey);
                      }}
                      onContextMenu={(ev) => openMenu(ev, r.entry)}
                    />
                  )}
                </div>
              );
            })}
          </div>
          {menu && <ContextMenu {...menu} onClose={() => setMenu(null)} />}
        </div>
      )}
    </>
  );
}

const GIT_TITLE: Record<GitMark, string> = { M: "変更あり", A: "追加（ステージ済み）・名前変更", U: "未追跡", C: "競合", I: "無視（.gitignore）" };
const gitBadge = (mark: GitMark) => mark === "C" ? "!" : mark === "A" ? "U" : mark;

function treeScrollbarWidth(tree: HTMLDivElement) {
  if (tree.offsetWidth || tree.scrollHeight <= tree.clientHeight) return tree.offsetWidth - tree.clientWidth;
  // 折りたたみ中はツリーの幅が 0 なので、同じスタイルのスクロールバーを測る。
  const probe = document.createElement("div");
  probe.style.cssText = "position: fixed; visibility: hidden; width: 100px; height: 0; overflow-y: scroll";
  tree.append(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return width;
}

const Row = memo(function Row({
  entry,
  gitMark,
  gitFolder,
  depth,
  expanded,
  active,
  selected,
  onClick,
  onContextMenu,
}: {
  entry: Entry;
  gitMark?: GitMark;
  gitFolder: boolean;
  depth: number;
  expanded: boolean;
  active: boolean;
  selected: boolean;
  onClick: (ev: React.MouseEvent) => void;
  onContextMenu: (ev: React.MouseEvent) => void;
}) {
  const pad = treeRowPadding(depth, entry.is_dir);
  const gitCls = gitMark ? `git-${gitMark}` : "";
  // 右端の印: ファイルは M / U / !、変更を含むフォルダは点（無視されたものは薄くするだけ）
  const gitEnd =
    !gitMark || gitMark === "I" ? null : gitFolder || entry.is_dir ? (
      <span className="git-dot" title={gitFolder ? "中に変更があります" : GIT_TITLE[gitMark]} />
    ) : (
      <span className="git-badge" title={GIT_TITLE[gitMark]}>
        {gitBadge(gitMark)}
      </span>
    );
  if (entry.is_dir) {
    return (
      <div
        className={`tree-row dir ${selected ? "selected" : ""} ${gitCls}`}
        role="treeitem"
        aria-expanded={expanded}
        aria-selected={selected}
        style={{ paddingLeft: pad }}
        onClick={onClick}
        onContextMenu={onContextMenu}
      >
        <ChevronRight className="chev" size={10} aria-hidden="true" />
        <TreeIcon icon={folderIcon(expanded)} />
        <span className="tree-name" title={entry.name}>{entry.name}</span>
        {gitEnd}
      </div>
    );
  }
  return (
    <div
      className={`tree-row file ${active ? "active" : ""} ${selected ? "selected" : ""} ${isMarkdown(entry.name) ? "" : "dim"} ${gitCls}`}
      role="treeitem"
      aria-selected={selected}
      style={{ paddingLeft: pad }}
      title="クリックで開く / ⌘+クリックで隣のペイン / ⌥+クリックで新しいタブ / ペインへドラッグ（端に落とすと分割）"
      onPointerDown={(e) => beginDrag(e, { kind: "file", path: entry.path, title: entry.name })}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <TreeIcon icon={fileIcon(entry.name)} />
      <span className="tree-name" title={entry.name}>{entry.name}</span>
      {gitEnd}
    </div>
  );
});

/** その場で名前を入力する欄（新規作成・名前の変更） */
function NameInput({
  depth,
  isDir,
  name,
  initial,
  placeholder,
  onDone,
  onCancel,
}: {
  depth: number;
  isDir: boolean;
  name?: string;
  initial: string;
  placeholder?: string;
  onDone: (name: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // 拡張子の前までを選択（Finder と同じ）
    const dot = !isDir && initial.lastIndexOf(".") > 0 ? initial.lastIndexOf(".") : initial.length;
    el.setSelectionRange(0, dot);
  }, [initial, isDir]);
  const finish = (ok: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = ref.current?.value ?? "";
    if (ok && v.trim()) onDone(v.trim());
    else onCancel();
  };
  return (
    <div className="tree-row editing" style={{ paddingLeft: treeRowPadding(depth, isDir) }}>
      {isDir && <span className="chev">▸</span>}
      <TreeIcon icon={isDir ? folderIcon(false) : fileIcon(name ?? "a.md")} />
      <input
        ref={ref}
        className="tree-input"
        defaultValue={initial}
        placeholder={placeholder}
        spellCheck={false}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(true);
          else if (e.key === "Escape") finish(false);
        }}
        onBlur={() => finish(true)}
      />
    </div>
  );
}
