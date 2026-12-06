import { useCallback, useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type Entry, type TextInfo, norm, readDirs, readTextResult, readTree, statPaths, watchFiles } from "../lib/api";
import { type FsChange, FILES_CHANGED, changeMatcher, dirsToReread, indexTree, irrelevantForTree, isMoveMatch, matchedAncestor, mergeRootEntries, pathKey, sameEntries, spliceTree } from "../lib/liveReload";
import { RESTORED_TAB_CHANGED, invalidateRestoringTab, moveRestoringDoc, trackRestoringMove } from "../lib/session";
import { type DocTab, type Tab, isDirty, markExternalUpdate, receiveDiffText, receiveDocText, sameDocDiskState } from "../lib/tabs";
import { allTabs, filesOf, mapTabs } from "../lib/workspace";
import { type useFolder } from "./useFolder";
import { type useWorkspace } from "./useWorkspace";

export function useLiveReload(
  ready: boolean,
  { root, rootRef, treeRef, setTree, folderLoadRef }: Pick<ReturnType<typeof useFolder>, "root" | "rootRef" | "treeRef" | "setTree" | "folderLoadRef">,
  { ws, wsRef, apply }: Pick<ReturnType<typeof useWorkspace>, "ws" | "wsRef" | "apply">,
) {
  /** パスごとの読み込みの世代（後から始めた読み込みの結果を優先し、古い結果で上書きしない） */
  const readGen = useRef(new Map<string, number>());

  /**
   * 開いているタブを読み直す（裏のタブ・ほかのペインも）。
   * 未保存の変更が無ければそのまま差し替え、あれば上書きせずに「外部で変更されました」を出す。
   * 削除されたら「削除されました」を出し、同名で作り直されたら戻す。名前の変更・移動も、同じ内容のファイルがあれば追う。
   */
  const reloadTabs = useCallback(
    async (change: FsChange) => {
      const match = changeMatcher(change);
      const workspace = wsRef.current;
      const tabs = allTabs(workspace);
      for (const tab of tabs) {
        if (tab.restore && (tab.kind === "doc" ? match(tab.path) : match(tab.left) || match(tab.right))) invalidateRestoringTab(tab);
      }
      const previous = indexTree(treeRef.current);
      const previousRoot = rootRef.current;
      // 同じ変更で新しく現れたパスだけを移動先の候補にする。
      const moveCandidates = () => {
        const open = new Set(filesOf(wsRef.current).map(pathKey));
        if (previousRoot) open.add(pathKey(previousRoot));
        return change.paths.filter((c) => !open.has(pathKey(c)) && !previous.get(c)).slice(0, 20);
      };
      const restoringDrafts = change.rescan || change.paths.length < 2 ? [] : tabs.filter((tab): tab is DocTab =>
        tab.kind === "doc" && typeof tab.restore?.draftBase === "string" && isDirty(tab) && !!tab.saved.trim() && match(tab.path));
      const candidates = restoringDrafts.length ? moveCandidates() : [];
      const restoringMoves = restoringDrafts.filter((tab) => {
        const ancestor = matchedAncestor(change.paths, tab.path);
        return ancestor && candidates.some((path) => pathKey(path) !== pathKey(ancestor));
      });
      const targets = [...new Set([...filesOf(workspace, true).filter(match), ...restoringMoves.map((tab) => tab.path)])];
      if (!targets.length) return;
      const gens = targets.map((p) => {
        const g = (readGen.current.get(p) ?? 0) + 1;
        readGen.current.set(p, g);
        return g;
      });
      const before = new Map(tabs.map((t) => [t.id, t]));
      const forced = new Set<string>();
      for (const tab of tabs) {
        if (tab.restore) continue;
        if (tab.kind === "doc" && tab.force) forced.add(tab.path);
        if (tab.kind === "diff") {
          if (tab.reads?.left?.force) forced.add(tab.left);
          if (tab.reads?.right?.force) forced.add(tab.right);
        }
      }
      for (const tab of restoringMoves) if (tab.force) forced.add(tab.path);
      const update = Promise.all(targets.map((p) => readTextResult(p, forced.has(p)))).then(async (results) => {
        const indexes = new Map(targets.map((p, i) => [p, i]));
        const resultFor = (path: string) => {
          const i = indexes.get(path);
          return i !== undefined && readGen.current.get(path) === gens[i] ? results[i] : undefined;
        };
        const gone = targets.filter((p) => resultFor(p)?.error?.code === "not_found");

        const moved = new Map<string, { path: string; info: TextInfo }>();
        if (gone.length && !change.rescan) {
          const cands = moveCandidates();
          const ancestors = new Map(gone.map((g) => [g, matchedAncestor(change.paths, g)]));
          const folders = [...new Set([...ancestors].flatMap(([g, anc]) =>
            anc && pathKey(anc) !== pathKey(g) ? [anc] : [],
          ))];
          const stats = cands.length && folders.length ? await statPaths(folders).catch(() => []) : [];
          const goneFolders = new Set(folders.filter((_, i) => stats[i]?.exists === false));
          for (const g of gone) {
            const docs = tabs.filter((t): t is DocTab => t.kind === "doc" && t.path === g && !t.readError &&
              (!t.restore || restoringMoves.includes(t)) && !!t.saved.trim());
            const anc = ancestors.get(g);
            if (!docs.length || !anc || (pathKey(anc) !== pathKey(g) && !goneFolders.has(anc))) continue;
            const rest = norm(g).slice(norm(anc).length); // フォルダごと動いたときの、その中での位置
            for (const c of cands) {
              if (pathKey(c) === pathKey(anc)) continue;
              const to = norm(c) + rest;
              if ([...moved.values()].some((entry) => entry.path === to)) continue;
              const { info } = await readTextResult(to, forced.has(g));
              if (info && docs.some((tab) => isMoveMatch(previous, to, tab.saved, info.text))) {
                moved.set(g, { path: to, info });
                break;
              }
            }
          }
        }
        apply((w) =>
          mapTabs(w, (t): Tab => {
            if (t.restore) {
              if (t.kind !== "doc" || typeof t.restore.draftBase !== "string" || !isDirty(t)) return t;
              const to = moved.get(t.path);
              return to?.info.text === t.saved && resultFor(t.path) ? moveRestoringDoc(t, to.path, to.info) : t;
            }
            // 読み込み中に保存や手動の再読み込みが完了したタブは上書きしない。
            const prior = before.get(t.id);
            if (!prior || prior.restore) return t;
            if (t.kind === "diff") {
              if (prior.kind !== "diff" || t.comparison) return t;
              let next = t;
              for (const side of ["left", "right"] as const) {
                const path = t[side];
                const key = side === "left" ? "leftText" : "rightText";
                const result = resultFor(path);
                const previous = t.reads?.[side];
                const force = forced.has(path) || undefined;
                if (!result || prior[side] !== path || prior[key] !== t[key] || prior.reads?.[side] !== previous) continue;
                if (result.info || previous?.error || result.error.code === "not_found" || result.error.code === "large_file" || result.error.code === "too_large") {
                  next = receiveDiffText(next, side, result, result.info ? force : previous?.force);
                }
              }
              return next;
            }
            if (prior.kind !== "doc" || !sameDocDiskState(prior, t)) return t;
            const result = resultFor(t.path);
            const force = forced.has(t.path) || undefined;
            if (!result) return t;
            if (result.info) return markExternalUpdate(t, receiveDocText(t, result.info, force));
            const to = moved.get(t.path);
            if (to && !t.readError) return { ...receiveDocText(t, to.info, force), path: to.path };
            if (result.error.code === "not_found" && !t.readError) {
              return t.deleted ? t : { ...t, deleted: true, external: undefined, comparedExternal: undefined };
            }
            if (isDirty(t) && !t.readError) {
              return { ...t, deleted: false, external: undefined, externalReadError: result.error };
            }
            return { ...t, deleted: false, external: undefined, externalReadError: undefined, readError: result.error };
          }),
        );
      });
      for (const tab of restoringMoves) trackRestoringMove(tab, update);
      await update;
    },
    [apply, rootRef, treeRef, wsRef],
  );

  /** ツリーの部分更新の順番待ち（読み直している間に届いた変更は、終わってからまとめて読む） */
  const treeQueue = useRef<{ load: typeof folderLoadRef.current; paths: Set<string>; all: boolean; running: boolean } | null>(null);
  /** ツリーを読み直す。変更のあったフォルダだけ読み、全体は必要なときだけ。展開状態・選択・スクロール位置は保たれる */
  const refreshTreeFor = useCallback(
    async (change: FsChange) => {
      const load = folderLoadRef.current;
      const root = rootRef.current;
      if (!root || !load) return;
      let q = treeQueue.current;
      if (q?.load !== load) {
        q = { load, paths: new Set<string>(), all: false, running: false };
        treeQueue.current = q;
      }
      if (change.rescan) q.all = true;
      else for (const p of change.paths) if (!irrelevantForTree(root, p)) q.paths.add(p);
      if (q.running || (!q.all && !q.paths.size)) return;
      q.running = true;
      try {
        // 全体を反映してから、その読み込み中に届いた変更を処理する
        if (load.pending) await load.pending;
        while (folderLoadRef.current === load && (q.all || q.paths.size)) {
          const all = q.all;
          const paths = [...q.paths];
          q.all = false;
          q.paths.clear();
          const st = all ? null : await statPaths(paths).catch(() => null);
          if (folderLoadRef.current !== load) break;
          if (load.expanding.size) {
            // 展開の結果を反映してから、未読フォルダとして省いていた配下の変更を調べる。
            const keys = paths.map(pathKey);
            const pending = [...load.expanding].flatMap(([dir, read]) => {
              const key = pathKey(dir);
              return !st || keys.some((p) => p === key || p.startsWith(key + "/") || key.startsWith(p + "/")) ? [read] : [];
            });
            if (pending.length) await Promise.all(pending);
          }
          let plan: string[] | "all" = "all";
          if (st) plan = dirsToReread(root, indexTree(treeRef.current), paths, new Map(paths.map((p, i) => [p, st[i]])));
          if (folderLoadRef.current !== load) break;
          if (plan === "all") {
            const next = await readTree(root).catch(() => [] as Entry[]); // フォルダが消えたら空にする（戻れば読み直す）
            if (folderLoadRef.current !== load) break;
            if (!sameEntries(treeRef.current, next)) setTree(next);
          } else if (plan.length) {
            const rereadRoot = plan[0] === root;
            const dirs = rereadRoot ? plan.slice(1) : plan;
            const result = await Promise.all([
              rereadRoot ? readDirs([root], root, 1) : [],
              dirs.length ? readDirs(dirs, root) : [],
            ]).catch(() => null);
            if (folderLoadRef.current !== load) break;
            if (!result || (rereadRoot && !result[0][0])) {
              q.all = true;
              continue;
            }
            let t = treeRef.current;
            const [[rootEntries], subtrees] = result;
            if (rootEntries) t = mergeRootEntries(t, rootEntries);
            dirs.forEach((d, i) => {
              const kids = subtrees[i];
              const n = kids ? spliceTree(t, d, kids) : null;
              if (n) t = n;
              else q.all = true; // 見つからない・消えていた → 全体を読み直す
            });
            if (t !== treeRef.current) setTree(t);
          }
        }
      } finally {
        q.running = false;
      }
    },
    [folderLoadRef, rootRef, setTree, treeRef],
  );

  // 監視からの知らせ（変更から 100ms ほどで届く）
  useEffect(() => {
    const un = listen<FsChange>("fs-change", (ev) => {
      const change = { paths: ev.payload.paths ?? [], rescan: !!ev.payload.rescan };
      window.dispatchEvent(new CustomEvent(FILES_CHANGED, { detail: change }));
      reloadTabs(change);
      refreshTreeFor(change);
    });
    const onRestoredChange = ({ detail: paths }: WindowEventMap[typeof RESTORED_TAB_CHANGED]) => {
      void reloadTabs({ paths, rescan: false });
    };
    window.addEventListener(RESTORED_TAB_CHANGED, onRestoredChange);
    return () => {
      un.then((f) => f());
      window.removeEventListener(RESTORED_TAB_CHANGED, onRestoredChange);
    };
  }, [reloadTabs, refreshTreeFor]);

  // 開いているファイルを監視側に伝える（開いたフォルダの外のファイルも監視するため）
  const watchKey = filesOf(ws).sort().join("\n");
  useEffect(() => {
    if (!ready) return;
    void watchFiles(watchKey ? watchKey.split("\n") : []).catch(() => {});
  }, [watchKey, ready, root]);

  // 取りこぼし対策: ウィンドウに戻ってきたら、開いているファイル（更新時刻とサイズ）とツリーを確かめ直す
  const known = useRef(new Map<string, string>());
  const lastTreeCheck = useRef(0);
  useEffect(() => {
    if (!ready) return;
    const recheck = async (checkTree = true) => {
      const load = folderLoadRef.current;
      const checkCurrentTree = checkTree && load && !load.pending;
      const paths = filesOf(wsRef.current, true);
      if (paths.length) {
        const st = await statPaths(paths).catch(() => null);
        if (st) {
          const changed = paths.filter((p, i) => {
            const sig = st[i]?.exists ? `${st[i].mtime}:${st[i].size}` : "gone";
            const k = pathKey(p);
            const old = known.current.get(k);
            known.current.set(k, sig);
            return old !== sig;
          });
          if (changed.length) reloadTabs({ paths: changed, rescan: false });
        }
      }
      const now = Date.now();
      if (checkCurrentTree && folderLoadRef.current === load && now - lastTreeCheck.current > 2000) {
        lastTreeCheck.current = now;
        refreshTreeFor({ paths: [], rescan: true });
      }
    };
    recheck(false); // 起動時のツリーはセッションの復元で読み込む
    const un = getCurrentWindow().onFocusChanged(({ payload }) => payload && recheck());
    const onVis = () => document.visibilityState === "visible" && recheck();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      un.then((f) => f());
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [ready, folderLoadRef, reloadTabs, refreshTreeFor, wsRef]);

  const refreshTree = () => refreshTreeFor({ paths: [], rescan: true });
  return { refreshTree };
}
