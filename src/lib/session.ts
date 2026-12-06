import { type TextInfo, type TextReadResult, loadSession, loadSessionScrolls, readTextResult } from "./api";
import { type DocTab, type PaneState, type SavedPane, type SavedTab, type Session, type Tab, type TabScroll, defaultSession, emptyPane, isDirty, migrateSession, newId, receiveDiffText, receiveDocText, settlePanePreviews } from "./tabs";
import { type Workspace, mapTabs } from "./workspace";

export type SessionScrolls = { key: string; panes: Record<string, (TabScroll | null)[]> };

function diffScroll(top: number, anchor: unknown): TabScroll {
  if (anchor && typeof anchor === "object" && "rowKey" in anchor && typeof anchor.rowKey === "string" &&
      "offset" in anchor && typeof anchor.offset === "number" && Number.isFinite(anchor.offset) && anchor.offset >= 0) {
    return { top, rowKey: anchor.rowKey, offset: anchor.offset };
  }
  return top;
}

export function saveTabState(t: Tab, position: TabScroll): SavedTab {
  const scroll = typeof position === "number" ? position : position.top;
  if (t.kind === "diff") {
    const left = t.reads?.left?.force;
    const right = t.reads?.right?.force;
    return {
      kind: "diff", left: t.left, right: t.right, scroll, force: left || right ? { left, right } : undefined,
      ...(typeof position === "number" ? {} : { scrollAnchor: { rowKey: position.rowKey, offset: position.offset } }),
      ...(t.expanded?.length ? { expanded: t.expanded } : {}),
    };
  }
  return {
    path: t.path,
    mode: t.mode,
    scroll,
    encoding: t.encoding,
    bom: t.bom ?? false,
    force: t.force,
    ...(t.preview ? { preview: true } : {}),
    ...(isDirty(t) ? {
      draft: t.content, draftBase: t.restore && typeof t.restore.draftBase !== "string" ? undefined : t.saved, savedBom: t.savedBom,
    } : {}),
  };
}

/** 保存しておいた状態を読む。壊れていたら初期状態から始める。 */
export async function restoreSession(): Promise<Session> {
  try {
    const [raw, scrolls] = await Promise.all([loadSession(), loadSessionScrolls().catch(() => null)]);
    const s = migrateSession(raw ? JSON.parse(raw) : null) ?? migrateSession(JSON.parse(localStorage.getItem("mdock.session") ?? "null"));
    if (s) {
      if (s.scrollKey && scrolls) {
        try {
          const positions = JSON.parse(scrolls) as Partial<SessionScrolls> | null;
          if (positions?.key === s.scrollKey) {
            for (const [id, pane] of Object.entries(s.panes)) {
              const saved = positions.panes?.[id];
              if (!Array.isArray(saved)) continue;
              pane.tabs = pane.tabs.map((tab, i) => {
                const position = saved[i];
                const top = typeof position === "number" ? position : position?.top;
                if (!tab || typeof top !== "number" || !Number.isFinite(top) || top < 0) return tab;
                if (tab.kind !== "diff") return { ...tab, scroll: top };
                const anchor = diffScroll(top, position);
                return { ...tab, scroll: top, scrollAnchor: typeof anchor === "number" ? undefined : { rowKey: anchor.rowKey, offset: anchor.offset } };
              });
            }
          }
        } catch (e) {
          console.warn("session scrolls", e);
        }
      }
      return s;
    }
  } catch (e) {
    console.warn("session", e);
  }
  return defaultSession();
}

function restoreTabState(t: SavedTab, scrolls: Map<string, TabScroll>): Tab | null {
  const id = newId();
  if (t?.kind === "diff" && typeof t.left === "string" && typeof t.right === "string") {
    const top = Number.isFinite(t.scroll) ? Math.max(0, t.scroll) : 0;
    scrolls.set(id, diffScroll(top, t.scrollAnchor));
    const leftForce = t.force?.left === true ? true : undefined;
    const rightForce = t.force?.right === true ? true : undefined;
    const expanded = Array.isArray(t.expanded) ? t.expanded.filter((id) => Number.isSafeInteger(id) && id >= 0) : [];
    return {
      id, kind: "diff", left: t.left, right: t.right, leftText: "", rightText: "", restore: t,
      reads: { left: { force: leftForce }, right: { force: rightForce } },
      expanded: expanded.length ? expanded : undefined,
    };
  }
  if (!t || t.kind === "diff" || typeof t.path !== "string") return null;
  scrolls.set(id, t.scroll ?? 0);
  const force = t.force === true ? true : undefined;
  let draftBase = typeof t.draftBase === "string" ? t.draftBase : undefined;
  let draft = typeof t.draft === "string" ? t.draft : undefined;
  let bom = t.bom;
  let savedBom = typeof t.savedBom === "boolean" && t.savedBom !== !!bom ? t.savedBom : undefined;
  // 旧形式では BOM がディスクの本文と下書きの先頭に含まれていた。
  if (bom === undefined && t.encoding === undefined && draftBase !== undefined) {
    const baseBom = draftBase.startsWith("\uFEFF");
    const draftBom = draft?.startsWith("\uFEFF") ?? baseBom;
    draftBase = draftBase.replace(/^\uFEFF/, "");
    draft = draft?.replace(/^\uFEFF/, "");
    bom = draftBom || (baseBom ? false : undefined);
    if (baseBom !== draftBom) savedBom = baseBom;
  }
  const saved = draftBase ?? "";
  return {
    id, kind: "doc", path: t.path, content: draft ?? saved, saved, mode: t.mode ?? "view",
    encoding: t.encoding, bom, savedBom, force, restore: t,
    ...(t.preview === true ? { preview: true } : {}),
  };
}

type ApplyRestoredText = (tab: Tab) => Tab;

function receiveRestoredDoc(tab: DocTab, { info, error }: TextReadResult): DocTab {
  const draft = typeof tab.restore?.draft === "string" ? tab.content : undefined;
  const saved = typeof tab.restore?.draftBase === "string" ? tab.saved : info?.text ?? "";
  const loaded: DocTab = {
    ...tab, restore: undefined, saved, content: draft ?? saved,
    ...(error?.code === "not_found" && draft !== undefined ? { deleted: true } : { readError: error }),
  };
  return info ? receiveDocText(loaded, info) : loaded;
}

async function readRestoredText(savedTab: SavedTab): Promise<ApplyRestoredText> {
  if (savedTab.kind === "diff") {
    const leftForce = savedTab.force?.left === true ? true : undefined;
    const rightForce = savedTab.force?.right === true ? true : undefined;
    const [left, right] = await Promise.all([readTextResult(savedTab.left, leftForce), readTextResult(savedTab.right, rightForce)]);
    return (tab) => {
      if (tab.kind !== "diff") return tab;
      const loaded = receiveDiffText(receiveDiffText(tab, "left", left, leftForce), "right", right, rightForce);
      return { ...loaded, restore: undefined, expanded: tab.expanded };
    };
  }
  const result = await readTextResult(savedTab.path, savedTab.force === true);
  return (tab) => tab.kind === "doc" ? receiveRestoredDoc(tab, result) : tab;
}

const pendingReads = new WeakMap<SavedTab, { result: Promise<ApplyRestoredText>; changed: boolean; retried: boolean }>();
const pendingMoves = new WeakMap<SavedTab, Promise<void>>();

export const RESTORED_TAB_CHANGED = "mdock:restored-tab-changed";

declare global {
  interface WindowEventMap {
    [RESTORED_TAB_CHANGED]: CustomEvent<string[]>;
  }
}

export function invalidateRestoringTab(tab: Tab) {
  const pending = tab.restore && pendingReads.get(tab.restore);
  if (pending) pending.changed = true;
}

export function trackRestoringMove(tab: DocTab, check: Promise<void>) {
  const saved = tab.restore;
  if (!saved) return;
  pendingMoves.set(saved, check);
  const clear = () => { if (pendingMoves.get(saved) === check) pendingMoves.delete(saved); };
  void check.then(clear, clear);
}

export function moveRestoringDoc(tab: DocTab, path: string, info: TextInfo): DocTab {
  if (tab.restore) pendingReads.delete(tab.restore);
  return receiveRestoredDoc({ ...tab, path }, { info });
}

export async function loadRestoredTab(
  tab: Tab, apply: (update: (workspace: Workspace) => Workspace) => void, signal?: AbortSignal,
) {
  const saved = tab.restore;
  if (!saved || signal?.aborted) return;
  // 選択・複製されたタブで読み込みを共有し、通知が来ても再試行は 1 回までにする。
  let pending = pendingReads.get(saved);
  if (!pending) {
    pending = { result: readRestoredText(saved), changed: false, retried: false };
    pendingReads.set(saved, pending);
  }
  while (!signal?.aborted) {
    const result = pending.result;
    const finish = await result;
    // 移動先の照合が進行中なら、旧パスを削除済みとして表示する前に結果を待つ。
    const move = pendingMoves.get(saved);
    if (move) await move.catch(() => {});
    if (signal?.aborted) return;
    if (pendingReads.get(saved) !== pending) return;
    if (pending.result !== result) continue;
    if (pending.changed && !pending.retried) {
      pending.retried = true;
      pending.changed = false;
      pending.result = readRestoredText(saved);
      continue;
    }
    pendingReads.delete(saved);
    let changedPaths: string[] = [];
    apply((w) => mapTabs(w, (current) => {
      if (current.restore !== saved) return current;
      if (pending.changed) changedPaths = current.kind === "doc" ? [current.path] : [current.left, current.right];
      return finish(current);
    }));
    if (changedPaths.length) window.dispatchEvent(new CustomEvent(RESTORED_TAB_CHANGED, { detail: changedPaths }));
    return;
  }
}

export async function restorePane(p: SavedPane | undefined, scrolls: Map<string, TabScroll>, tabIds?: (string | null)[]): Promise<PaneState> {
  if (!p?.tabs?.length) return emptyPane();
  const results = p.tabs.map((t) => restoreTabState(t, scrolls));
  // スクロール用ファイルの配列は、壊れたタブを除く前の並びに対応する。
  if (tabIds) for (const tab of results) tabIds.push(tab?.id ?? null);
  // 壊れたタブの情報を除き、選んでいたタブの位置を合わせる。
  const keptBefore = results.slice(0, p.active).filter(Boolean).length;
  const tabs = results.filter((t): t is Tab => !!t);
  const active = Math.min(keptBefore, Math.max(0, tabs.length - 1));
  const selected = tabs[active];
  if (selected?.restore) tabs[active] = (await readRestoredText(selected.restore))(selected);
  return settlePanePreviews({ tabs, active });
}
