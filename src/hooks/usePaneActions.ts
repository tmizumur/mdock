import { useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { type MenuItem } from "../components/Dialogs";
import { type PaneCommand } from "../components/Pane";
import { copyText, printWindow, readCommitComparison } from "../lib/api";
import { findTreeRevealTarget } from "../lib/fileTree";
import { type Side } from "../lib/layout";
import { RENDER_ALL, renderAllPending } from "../lib/markdown";
import { loadRestoredTab } from "../lib/session";
import { activeTab, COMPARE_EXTERNAL_AGAIN, comparisons, externalComparisonChanged, markExternalUpdate, tabTitle, textFormat } from "../lib/tabs";
import { allTabs } from "../lib/workspace";
import { type useFolder } from "./useFolder";
import type { PreviousReadVersion } from "./useReadVersions";
import { useTreeRevealTarget } from "./useTreeRevealTarget";
import { type useWorkspace } from "./useWorkspace";

export function usePaneActions(
  { ws, wsRef, apply, focusPane, updatePane, updateActiveTab, otherPane, splitTab, closeTab, closeOthers, closeTabsToRight, compareWithOther, openDiff, moveTab }:
    Pick<ReturnType<typeof useWorkspace>, "ws" | "wsRef" | "apply" | "focusPane" | "updatePane" | "updateActiveTab" | "otherPane" | "splitTab" | "closeTab" | "closeOthers" | "closeTabsToRight" | "compareWithOther" | "openDiff" | "moveTab">,
  { root, tree, rootRef, treeRef }: Pick<ReturnType<typeof useFolder>, "root" | "tree" | "rootRef" | "treeRef">,
  { revealInTree, onError, previousVersion }: {
    revealInTree: (path: string) => void;
    onError: (message: string | null) => void;
    previousVersion: (path: string, current: string) => Promise<PreviousReadVersion>;
  },
) {
  const [commands, setCommands] = useState<Record<string, PaneCommand>>({});
  const [tabMenu, setMenu] = useState<{ x: number; y: number; paneId: string; tabId: string } | null>(null);
  const menuPane = tabMenu ? ws.panes[tabMenu.paneId] : undefined;
  const menuTab = menuPane?.tabs.find((tab) => tab.id === tabMenu?.tabId);
  const treeTarget = useTreeRevealTarget(root, tree, menuTab?.kind === "doc" ? menuTab : null);

  const openTabMenu = (paneId: string, tabIdx: number, x: number, y: number) => {
    const tab = wsRef.current.panes[paneId]?.tabs[tabIdx];
    if (tab) setMenu({ x, y, paneId, tabId: tab.id });
  };

  const documentIn = (paneId: string, tabId: string) => {
    const tab = wsRef.current.panes[paneId]?.tabs.find((t) => t.id === tabId);
    return tab?.kind === "doc" && !tab.readError ? tab : undefined;
  };
  const loadDocument = async (paneId: string, tabId: string) => {
    const tab = documentIn(paneId, tabId);
    if (tab?.restore) await loadRestoredTab(tab, apply);
    const current = documentIn(paneId, tabId);
    return current?.restore ? undefined : current;
  };

  const compareExternal = (paneId: string, tabId: string) => {
    const tab = documentIn(paneId, tabId);
    if (!tab?.external || tab.deleted) return;
    updatePane(paneId, (p) => ({ ...p, tabs: p.tabs.map((t) => t === tab ? { ...tab, comparedExternal: tab.external } : t) }));
    openDiff(paneId, tabId, {
      comparison: "external", left: tab.path, right: tab.path,
      leftText: tab.content, rightText: tab.external.text,
    });
    onError(null);
  };

  const resolveExternal = (paneId: string, keepMine: boolean) => {
    updateActiveTab(paneId, (tab) => {
      if (tab.kind !== "doc" || tab.deleted || !tab.external) return tab;
      if (externalComparisonChanged(tab)) {
        onError(COMPARE_EXTERNAL_AGAIN);
        return tab;
      }
      const { external } = tab;
      const format = textFormat(external);
      const resolved = { ...tab, ...format, saved: external.text, external: undefined, comparedExternal: undefined };
      onError(null);
      if (!keepMine) return markExternalUpdate(tab, {
        ...resolved, content: external.text, savedBom: undefined, liveUpdate: undefined,
      });
      return {
        ...resolved,
        ...(tab.savedBom !== undefined ? { bom: tab.bom, savedBom: external.bom === !!tab.bom ? undefined : external.bom } : {}),
      };
    });
  };

  const comparePrevious = async (paneId: string, tabId: string) => {
    const tab = await loadDocument(paneId, tabId);
    if (!tab || tab.deleted || tab.externalReadError) return;
    try {
      const current = tab.external?.text ?? tab.saved;
      const previous = await previousVersion(tab.path, current);
      if (documentIn(paneId, tabId)?.path !== tab.path) return;
      if ("message" in previous) {
        onError(previous.message);
        return;
      }
      openDiff(paneId, tabId, {
        comparison: "previous", left: tab.path, right: tab.path, leftText: previous.text, rightText: current,
      });
      onError(null);
    } catch {
      onError("前回読んだ版を読み込めませんでした。");
    }
  };

  const compareCommit = async (paneId: string, tabId: string) => {
    const tab = await loadDocument(paneId, tabId);
    if (!tab || tab.deleted) return;
    try {
      const { committed, current } = await readCommitComparison(tab.path, tab.force);
      if (documentIn(paneId, tabId)?.path !== tab.path) return;
      openDiff(paneId, tabId, {
        comparison: "commit", left: tab.path, right: tab.path, leftText: committed, rightText: current,
      });
      onError(null);
    } catch (error) {
      if (documentIn(paneId, tabId)?.path === tab.path) {
        onError(typeof error === "string" ? error : "コミットの内容を読み込めませんでした。");
      }
    }
  };

  const buildMenu = () => {
    if (!tabMenu || !menuPane || !menuTab) return null;
    const { paneId, tabId, x, y } = tabMenu;
    const tabIdx = menuPane.tabs.indexOf(menuTab);
    const op = otherPane(paneId);
    const otherPaneState = op ? ws.panes[op] : undefined;
    const other = otherPaneState && activeTab(otherPaneState);
    const canCompare = menuTab.kind === "doc" && !menuTab.readError && other?.kind === "doc" && !other.readError;
    const splitThis = (side: Side) => {
      updatePane(paneId, (q) => ({ ...q, active: tabIdx }));
      splitTab(paneId, side);
    };
    const withCurrentPath = (action: (path: string) => void) => () => {
      const tab = allTabs(wsRef.current).find((tab) => tab.id === tabId);
      if (tab?.kind === "doc") action(tab.path);
    };
    const fileItems: MenuItem[] = menuTab.kind === "doc" ? [
      { label: "Finder で表示", onClick: withCurrentPath((path) => revealItemInDir(path).catch((err) => onError(String(err)))) },
      { label: "パスをコピー", onClick: withCurrentPath((path) => copyText(path).catch(() => onError("パスをコピーできませんでした。"))) },
      {
        label: "ツリーで表示",
        onClick: withCurrentPath((path) => {
          if (findTreeRevealTarget(rootRef.current, treeRef.current, path)) revealInTree(path);
        }),
        disabled: !treeTarget,
      },
      { label: comparisons.previous.title, onClick: () => comparePrevious(paneId, tabId), disabled: !!(menuTab.readError || menuTab.deleted || menuTab.externalReadError) },
      { label: comparisons.commit.title, onClick: () => compareCommit(paneId, tabId), disabled: !!(menuTab.readError || menuTab.deleted) },
      "sep",
    ] : [];
    return {
      x,
      y,
      items: [
        { label: "閉じる", onClick: () => closeTab(paneId, tabIdx) },
        { label: "ほかのタブを閉じる", onClick: () => closeOthers(paneId, tabIdx), disabled: menuPane.tabs.length < 2 },
        { label: "右側のタブを閉じる", onClick: () => closeTabsToRight(paneId, tabId), disabled: tabIdx === menuPane.tabs.length - 1 },
        "sep",
        ...fileItems,
        { label: "右に分割 (⌘\\)", onClick: () => splitThis("right") },
        { label: "下に分割", onClick: () => splitThis("bottom") },
        "sep",
        {
          label: canCompare ? `隣のペインと比較（${tabTitle(other!)}）` : "隣のペインと比較",
          onClick: () => compareWithOther(paneId, tabIdx),
          disabled: !canCompare,
        },
        op
          ? { label: "隣のペインへ移動", onClick: () => moveTab(paneId, tabId, { paneId: op }), disabled: false }
          : { label: "右に新しいペインを作って移動", onClick: () => moveTab(paneId, tabId, { paneId, split: "right" }), disabled: menuPane.tabs.length < 2 },
      ] satisfies MenuItem[],
    };
  };

  /**
   * 印刷 / PDF に書き出し: そのペインのプレビューだけを、ライト配色で印刷する。
   * 編集中なら表示モードにし、まだ描いていないコード・図・画像を先に描いてから印刷ダイアログを出す。
   */
  const printPane = async (i: string) => {
    const p = wsRef.current.panes[i];
    const tab = p && activeTab(p);
    const t = tab?.kind === "doc" && await loadDocument(i, tab.id);
    const current = wsRef.current.panes[i];
    if (!t || !current || activeTab(current)?.id !== t.id) return;
    focusPane(i);
    if (t.mode === "edit") updateActiveTab(i, (x) => (x.kind === "doc" ? { ...x, mode: "view" } : x));
    await new Promise((r) => setTimeout(r, 150));
    window.dispatchEvent(new CustomEvent(RENDER_ALL, { detail: i }));
    const body = document.querySelector<HTMLElement>(`.pane[data-pane="${i}"] .markdown-body`);
    if (body) await renderAllPending(body);
    if (body && !body.isConnected) return;
    try {
      await printWindow();
    } catch {
      window.print();
    }
  };

  const toggleMode = (i: string) =>
    updateActiveTab(i, (t) => (t.kind === "doc" && !t.readError ? { ...t, mode: t.mode === "view" ? "edit" : "view" } : t));

  const findInPane = (i: string) => setCommands((cs) => ({ ...cs, [i]: { type: "find", n: (cs[i]?.n ?? 0) + 1 } }));

  return { commands, menu: buildMenu(), setMenu, openTabMenu, printPane, toggleMode, findInPane, compareExternal, resolveExternal };
}
