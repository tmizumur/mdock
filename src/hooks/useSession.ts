import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask } from "@tauri-apps/plugin-dialog";
import { saveWindowState, StateFlags } from "@tauri-apps/plugin-window-state";
import { cancelAppExit, exitWindowReady, registerExitListener, saveSession, type ExitRequest } from "../lib/api";
import { leaves } from "../lib/layout";
import { restorePane, restoreSession, saveTabState } from "../lib/session";
import { type PaneState, type Session, emptyPane, isDirty } from "../lib/tabs";
import { allTabs } from "../lib/workspace";
import { type useFolder } from "./useFolder";
import { type useWorkspace } from "./useWorkspace";

export function useRestoreSession(
  { openFolder }: Pick<ReturnType<typeof useFolder>, "openFolder">,
  { scrolls, apply, focusPane }: Pick<ReturnType<typeof useWorkspace>, "scrolls" | "apply" | "focusPane">,
) {
  const [ready, setReady] = useState(false);
  /** サイドバーとペイン全体の幅 */
  const sidebarLayout = useRef<Session["sidebar"]>(undefined);

  // 起動時: 前回のフォルダ・タブ・表示モード・スクロール位置・未保存の編集を復元
  useEffect(() => {
    let active = true;
    (async () => {
      const s = await restoreSession();
      if (!active) return;
      sidebarLayout.current = s.sidebar;
      const ids = leaves(s.layout);
      const [, restored] = await Promise.all([
        s.root && openFolder(s.root, false, true),
        Promise.all(ids.map((id) => restorePane(s.panes[id], scrolls.current))),
      ]);
      if (!active) return;
      const panes: Record<string, PaneState> = {};
      ids.forEach((id, i) => (panes[id] = restored[i]));
      apply(() => ({ layout: s.layout, panes }));
      focusPane(ids.includes(s.activePane) ? s.activePane : ids[0]);
      setReady(true);
    })();
    return () => { active = false; };
  }, [apply, focusPane, openFolder, scrolls]);

  return { ready, sidebarLayout };
}

export function usePersist(
  { ready, sidebarLayout }: ReturnType<typeof useRestoreSession>,
  { root, rootRef }: Pick<ReturnType<typeof useFolder>, "root" | "rootRef">,
  { activeIdx, activeRef, confirmDirty, scrolls, ws, wsRef }:
    Pick<ReturnType<typeof useWorkspace>, "activeIdx" | "activeRef" | "confirmDirty" | "scrolls" | "ws" | "wsRef">,
  setError: (error: string) => void,
) {
  const [exiting, setExiting] = useState(false);
  const exitRequest = useRef<number | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const lastWrite = useRef(Promise.resolve());
  const persist = useCallback((discardDrafts = false, requestId?: number) => {
    const w = wsRef.current;
    const panes: Session["panes"] = {};
    for (const id of leaves(w.layout)) {
      const p = w.panes[id] ?? emptyPane();
      panes[id] = { active: p.active, tabs: p.tabs.map((t) => {
        // 「保存しない」でも、別ウインドウでのキャンセルや更新失敗に備えて画面の下書きは残す。
        const tab = discardDrafts && t.kind === "doc" ? { ...t, content: t.saved, bom: t.savedBom ?? t.bom, savedBom: undefined } : t;
        return saveTabState(tab, scrolls.current.get(t.id) ?? 0);
      }) };
    }
    const s: Session = {
      version: 4,
      root: rootRef.current,
      panes,
      layout: w.layout,
      activePane: activeRef.current,
      ...(sidebarLayout.current ? { sidebar: sidebarLayout.current } : {}),
    };
    // 先に始まった自動保存が、終了直前の書き出しを上書きしないようにする。
    const write = lastWrite.current.then(() => saveSession(JSON.stringify(s), requestId));
    lastWrite.current = write.catch(() => {});
    return write;
  }, [activeRef, rootRef, scrolls, sidebarLayout, wsRef]);

  const schedulePersist = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    if (exitRequest.current === null) {
      saveTimer.current = window.setTimeout(() => persist().catch((e) => console.warn("save session", e)), 400);
    }
  }, [persist]);

  useEffect(() => {
    if (ready) schedulePersist();
    return () => window.clearTimeout(saveTimer.current);
  }, [ready, root, ws, activeIdx, schedulePersist]);

  const resume = (id: number) => {
    if (exitRequest.current !== id) return;
    exitRequest.current = null;
    setExiting(false);
    schedulePersist();
  };

  const prepare = async ({ id, kind }: ExitRequest) => {
    if (!ready || exitRequest.current !== null) return false;
    exitRequest.current = id;
    setExiting(true);
    window.clearTimeout(saveTimer.current);
    const dirty = allTabs(wsRef.current).filter(isDirty);
    const choice = await confirmDirty(dirty);
    if (choice === "cancel" || exitRequest.current !== id) return false;
    // 確認中に別の下書きができていたら、その編集を捨てずに戻る。
    const remaining = allTabs(wsRef.current).filter(isDirty);
    if (!remaining.every((t) => choice === "discard" && dirty.includes(t))) {
      setError("確認中に未保存の変更がありました。もう一度お試しください。");
      return false;
    }
    try {
      // 自動保存前の下書きも、ほかのウインドウの返答を待つ間は復元できるようにする。
      if (choice === "discard") await persist();
      if (exitRequest.current !== id) return false;
      await persist(choice === "discard", id);
    } catch (e) {
      if (exitRequest.current !== id) return false;
      const message = `作業状態を保存できませんでした。 ${e}`;
      if (kind === "restart") {
        setError(message);
        return false;
      }
      const action = kind === "window" ? "閉じる" : "終了";
      const question = kind === "window" ? "ウインドウを閉じますか？" : "終了しますか？";
      if (!await ask(`${message}\n次回は以前の作業状態が復元される場合があります。このまま${question}`, {
        title: "作業状態を保存できませんでした", okLabel: action, cancelLabel: "キャンセル",
      })) return false;
    }
    await saveWindowState(StateFlags.ALL).catch(() => {});
    return exitRequest.current === id;
  };

  const handlers = useRef({ prepare, resume, setError });
  handlers.current = { prepare, resume, setError };
  useEffect(() => {
    if (!ready) return;
    let active = true;
    registerExitListener(async (event) => {
      if (!active) return;
      if (event.type === "resume") {
        handlers.current.resume(event.id);
        return;
      }
      if (event.type === "error") {
        handlers.current.setError(event.message);
        return;
      }
      let approved = false;
      try {
        approved = await handlers.current.prepare(event);
      } catch (e) {
        handlers.current.setError(`終了の確認に失敗しました。 ${e}`);
      }
      try {
        await exitWindowReady(event.id, approved);
      } catch (e) {
        approved = false;
        try {
          await cancelAppExit(event.id);
          handlers.current.setError(`終了の確認に失敗しました。 ${e}`);
        } catch (cancelError) {
          handlers.current.setError(`終了の確認を取り消せませんでした。 ${cancelError}`);
        }
      }
      if (!approved) handlers.current.resume(event.id);
    }).catch((e) => handlers.current.setError(`終了の確認を準備できませんでした。 ${e}`));
    return () => { active = false; };
  }, [ready]);

  useEffect(() => {
    const win = getCurrentWindow();
    let t: number | undefined;
    const saveWin = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => saveWindowState(StateFlags.ALL).catch(() => {}), 500);
    };
    const uns = [win.onMoved(saveWin), win.onResized(saveWin)];
    return () => {
      window.clearTimeout(t);
      uns.forEach((u) => u.then((f) => f()));
    };
  }, []);

  return { schedulePersist, exiting, exitRequest };
}
