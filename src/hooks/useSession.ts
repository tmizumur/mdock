import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask } from "@tauri-apps/plugin-dialog";
import { saveWindowState, StateFlags } from "@tauri-apps/plugin-window-state";
import { cancelAppExit, exitWindowReady, registerExitListener, saveSession, saveSessionScrolls, type ExitEvent, type ExitRequest } from "../lib/api";
import { leaves } from "../lib/layout";
import { type SessionScrolls, loadRestoredTab, restorePane, restoreSession, saveTabState } from "../lib/session";
import { type DocTab, type PaneState, type SavedTab, type Session, activeTab, emptyPane, isDirty, newId } from "../lib/tabs";
import { allTabs } from "../lib/workspace";
import { type useFolder } from "./useFolder";
import { type useWorkspace } from "./useWorkspace";

const draftBom = (tab: DocTab) => tab.savedBom !== undefined && tab.savedBom !== !!tab.bom ? !!tab.bom : undefined;
type ScrollSnapshot = { key: string; tabIds: Record<string, (string | null)[]> };

export function useRestoreSession(
  { openFolder }: Pick<ReturnType<typeof useFolder>, "openFolder">,
  { scrolls, apply, focusPane, ws, wsRef }: Pick<ReturnType<typeof useWorkspace>, "scrolls" | "apply" | "focusPane" | "ws" | "wsRef">,
) {
  const [ready, setReady] = useState(false);
  /** サイドバーとペイン全体の幅 */
  const sidebarLayout = useRef<Session["sidebar"]>(undefined);
  const outlineHeight = useRef<Session["outlineHeight"]>(undefined);
  const scrollSnapshot = useRef<ScrollSnapshot>(undefined);

  // 起動時: 前回のフォルダ・タブ・表示モード・スクロール位置・未保存の編集を復元
  useEffect(() => {
    let active = true;
    (async () => {
      const s = await restoreSession();
      if (!active) return;
      sidebarLayout.current = s.sidebar;
      outlineHeight.current = s.outlineHeight;
      const ids = leaves(s.layout);
      const tabIds: ScrollSnapshot["tabIds"] = {};
      const [, restored] = await Promise.all([
        s.root && openFolder(s.root, false, true),
        Promise.all(ids.map((id) => restorePane(s.panes[id], scrolls.current, s.scrollKey ? (tabIds[id] = []) : undefined))),
      ]);
      if (!active) return;
      const panes: Record<string, PaneState> = {};
      ids.forEach((id, i) => (panes[id] = restored[i]));
      if (s.scrollKey) scrollSnapshot.current = { key: s.scrollKey, tabIds };
      apply(() => ({ layout: s.layout, panes }));
      focusPane(ids.includes(s.activePane) ? s.activePane : ids[0]);
      setReady(true);
    })();
    return () => { active = false; };
  }, [apply, focusPane, openFolder, scrolls]);

  // 先に画面を出し、背面のタブは 1 枚ずつ間隔を空けて読む。
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    let timer: number;
    const next = async () => {
      const tab = allTabs(wsRef.current).find((t) => t.restore);
      if (!tab) return;
      await loadRestoredTab(tab, apply, controller.signal);
      if (!controller.signal.aborted) timer = window.setTimeout(next, 40);
    };
    timer = window.setTimeout(next, 40);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [ready, apply, wsRef]);

  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    for (const pane of Object.values(ws.panes)) {
      const tab = activeTab(pane);
      if (tab?.restore) void loadRestoredTab(tab, apply, controller.signal);
    }
    return () => controller.abort();
  }, [ready, apply, ws]);

  return { ready, sidebarLayout, outlineHeight, scrollSnapshot };
}

export function usePersist(
  { ready, sidebarLayout, outlineHeight, scrollSnapshot }: ReturnType<typeof useRestoreSession>,
  { root, rootRef }: Pick<ReturnType<typeof useFolder>, "root" | "rootRef">,
  { activeIdx, activeRef, confirmDirty, scrolls, ws, wsRef }:
    Pick<ReturnType<typeof useWorkspace>, "activeIdx" | "activeRef" | "confirmDirty" | "scrolls" | "ws" | "wsRef">,
  setError: (error: string) => void,
  flushReadVersions?: () => Promise<unknown>,
) {
  const [exiting, setExiting] = useState(false);
  const exitRequest = useRef<{ id: number; controller: AbortController } | null>(null);
  const saveTimer = useRef<number | undefined>(undefined);
  const scrollTimer = useRef<number | undefined>(undefined);
  const lastWrite = useRef(Promise.resolve());
  const enqueueWrite = useCallback((save: () => Promise<void>) => {
    // 先に始まった自動保存が、終了直前の書き出しを上書きしないようにする。
    const write = lastWrite.current.then(save);
    lastWrite.current = write.catch(() => {});
    return write;
  }, []);
  const persist = useCallback((discardDrafts = false, requestId?: number) => {
    const w = wsRef.current;
    const panes: Session["panes"] = {};
    const tabIds: Record<string, string[]> = {};
    for (const id of leaves(w.layout)) {
      const p = w.panes[id] ?? emptyPane();
      const tabs: SavedTab[] = [];
      const savedIds: string[] = [];
      let active = 0;
      p.tabs.forEach((t, index) => {
        if (t.kind === "diff" && t.comparison) return;
        if (index <= p.active) active = tabs.length;
        // 「保存しない」でも、別ウインドウでのキャンセルや更新失敗に備えて画面の下書きは残す。
        const tab = discardDrafts && t.kind === "doc" ? { ...t, content: t.saved, bom: t.savedBom ?? t.bom, savedBom: undefined, restore: undefined } : t;
        tabs.push(saveTabState(tab, scrolls.current.get(t.id) ?? 0));
        savedIds.push(t.id);
      });
      panes[id] = { active, tabs };
      tabIds[id] = savedIds;
    }
    const scrollKey = requestId === undefined ? newId() : undefined;
    const s: Session = {
      version: 4,
      root: rootRef.current,
      panes,
      layout: w.layout,
      activePane: activeRef.current,
      scrollKey,
      ...(sidebarLayout.current ? { sidebar: sidebarLayout.current } : {}),
      outlineHeight: outlineHeight.current,
    };
    return enqueueWrite(async () => {
      await saveSession(JSON.stringify(s), requestId);
      if (scrollKey) scrollSnapshot.current = { key: scrollKey, tabIds };
    });
  }, [activeRef, enqueueWrite, outlineHeight, rootRef, scrollSnapshot, scrolls, sidebarLayout, wsRef]);

  const schedulePersist = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    if (exitRequest.current === null) {
      saveTimer.current = window.setTimeout(() => {
        persist().catch((e) => setError(`作業状態を保存できませんでした。 ${e}`));
      }, 400);
    }
  }, [persist, setError]);

  const scheduleScrollPersist = useCallback(() => {
    window.clearTimeout(scrollTimer.current);
    if (exitRequest.current !== null) return;
    scrollTimer.current = window.setTimeout(() => {
      enqueueWrite(async () => {
        const snapshot = scrollSnapshot.current;
        if (!snapshot) return;
        const panes = Object.fromEntries(Object.entries(snapshot.tabIds).map(([id, tabs]) =>
          [id, tabs.map((tab) => tab === null ? null : scrolls.current.get(tab) ?? null)]));
        await saveSessionScrolls(JSON.stringify({ key: snapshot.key, panes } satisfies SessionScrolls));
      }).catch((e) => setError(`スクロール位置を保存できませんでした。 ${e}`));
    }, 400);
  }, [enqueueWrite, scrollSnapshot, scrolls, setError]);

  useEffect(() => () => window.clearTimeout(scrollTimer.current), []);

  useEffect(() => {
    if (ready) schedulePersist();
    return () => window.clearTimeout(saveTimer.current);
  }, [ready, root, ws, activeIdx, schedulePersist]);

  const resume = (id: number) => {
    const request = exitRequest.current;
    if (request?.id !== id) return;
    exitRequest.current = null;
    request.controller.abort();
    setExiting(false);
    schedulePersist();
  };

  const prepare = async ({ id, kind }: ExitRequest) => {
    if (!ready) return false;
    const previous = exitRequest.current;
    if (previous) {
      if (previous.id >= id) return false;
      resume(previous.id);
    }
    const controller = new AbortController();
    const { signal } = controller;
    exitRequest.current = { id, controller };
    setExiting(true);
    window.clearTimeout(saveTimer.current);
    window.clearTimeout(scrollTimer.current);
    const dirtyTabs = () => allTabs(wsRef.current).filter((t): t is DocTab => t.kind === "doc" && isDirty(t));
    const dirty = dirtyTabs();
    const drafts = new Map(dirty.map((t) => [t.id, { content: t.content, bom: draftBom(t) }]));
    const choice = await confirmDirty(dirty, signal);
    const canContinue = () => {
      if (signal.aborted) return false;
      // 監視がディスクの情報を更新しても、破棄する下書きの値が同じなら進める。
      if (dirtyTabs().every((t) => {
        const draft = drafts.get(t.id);
        return choice === "discard" && draft?.content === t.content && draft.bom === draftBom(t);
      })) return true;
      setError("確認中に未保存の変更がありました。もう一度お試しください。");
      return false;
    };
    if (choice === "cancel" || !canContinue()) return false;
    try {
      if (flushReadVersions) await flushReadVersions();
      if (!canContinue()) return false;
      // 別ウインドウの確認や更新の失敗に備え、個別ファイルに復元元を書き出す。
      if (choice === "discard" || kind === "restart") {
        await persist();
        if (!canContinue()) return false;
      }
      await persist(choice === "discard", id);
    } catch (e) {
      if (signal.aborted) return false;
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
    return canContinue();
  };

  const handlers = useRef({ prepare, resume, setError });
  handlers.current = { prepare, resume, setError };
  useEffect(() => {
    if (!ready) return;
    let active = true;
    let retryTimer: number | undefined;
    let retryDelay = 1000;
    const onMessage = async (event: ExitEvent) => {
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
        if (!active || exitRequest.current?.id !== event.id) return;
        handlers.current.setError(`終了の確認に失敗しました。 ${e}`);
      }
      if (!active || exitRequest.current?.id !== event.id) return;
      try {
        await exitWindowReady(event.id, approved);
      } catch (e) {
        if (!active || exitRequest.current?.id !== event.id) return;
        approved = false;
        try {
          await cancelAppExit(event.id);
          handlers.current.setError(`終了の確認に失敗しました。 ${e}`);
        } catch (cancelError) {
          handlers.current.setError(`終了の確認を取り消せませんでした。 ${cancelError}`);
        }
      }
      if (!approved) handlers.current.resume(event.id);
    };
    const register = () => {
      registerExitListener(onMessage).catch((e) => {
        if (!active) return;
        if (retryTimer === undefined) handlers.current.setError(`終了の確認を準備できませんでした。 ${e}`);
        retryTimer = window.setTimeout(register, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30_000);
      });
    };
    register();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
    };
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

  return { schedulePersist, scheduleScrollPersist, exiting, exitRequest };
}
