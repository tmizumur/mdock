import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator, type PanelImperativeHandle } from "react-resizable-panels";
import FileTree, { ExplorerControls, type FileTreeHandle } from "./components/FileTree";
import FolderSearch from "./components/FolderSearch";
import Pane, { type PaneOutline } from "./components/Pane";
import Outline from "./components/Outline";
import StatusBar from "./components/StatusBar";
import WindowBar from "./components/WindowBar";
import SettingsDialog from "./components/SettingsDialog";
import { prepareAppExit } from "./lib/api";
import { useGitStatus } from "./lib/git";
import { ContextMenu, useUnsavedDialog } from "./components/Dialogs";
import { useSettings } from "./lib/settings";
import { useFolder } from "./hooks/useFolder";
import { useLiveReload } from "./hooks/useLiveReload";
import { useMenuActions } from "./hooks/useMenuActions";
import { usePaneActions } from "./hooks/usePaneActions";
import { usePersist, useRestoreSession } from "./hooks/useSession";
import { useShortcuts } from "./hooks/useShortcuts";
import { useFileOpen, useWindowTitle } from "./hooks/useWindowEvents";
import { useWorkspace, useWorkspaceDrop } from "./hooks/useWorkspace";
import { useDragPos, useDrag } from "./lib/dnd";
import { type LayoutNode } from "./lib/layout";
import { clampSidebarWidth, PANES_MIN_WIDTH, restoreSidebarLayout, SIDEBAR_MIN_WIDTH, sidebarMaxWidth } from "./lib/sidebarWidth";
import { type ViewMode, activeTab, emptyPane, tabParentLabels, textFormat } from "./lib/tabs";
import { allTabs } from "./lib/workspace";

const SIDEBAR_SEPARATOR_WIDTH = 1;
const SIDEBAR_DEFAULT_WIDTH = 264;
const TREE_MIN_HEIGHT = 100;
const OUTLINE_MIN_HEIGHT = 72;
const OUTLINE_DEFAULT_HEIGHT = "32%";

export default function App() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { settings, update: updateSettings } = useSettings();
  const [outline, setOutline] = useState<PaneOutline>();
  const { ask, dialog } = useUnsavedDialog();
  const mainGroup = useRef<HTMLDivElement>(null);
  const sidebarPanel = useRef<PanelImperativeHandle>(null);
  // 折りたたむ前の幅。maxSize が変わるとライブラリが覚えた幅は消えるので、自分で覚えておく
  const lastSidebarWidth = useRef(SIDEBAR_DEFAULT_WIDTH);
  const fileTree = useRef<FileTreeHandle>(null);
  const [measuredGroupWidth, setGroupWidth] = useState<number>();
  const groupWidth = measuredGroupWidth ?? window.innerWidth;
  const sidebarMax = sidebarMaxWidth(groupWidth);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);

  const workspace = useWorkspace(ask, setError, settings.previewTabs);
  const {
    ws, wsRef, activeIdx, activeRef, order, scrolls, previewScrolls, focusPane, updatePane, updateActiveTab,
    openFile, retryRead, saveTab, closeTab, resetLayout, toggleSplit, onRenamed, onTreeOpen, onSplitResized,
  } = workspace;
  const folder = useFolder(workspace, setError);
  const { root, tree, pickFolder, openFolder, loadDirectory } = folder;

  // リスナーはこの順に登録する
  const git = useGitStatus(root, settings.gitStatus, settings.statusBar);
  useWorkspaceDrop(workspace);
  const session = useRestoreSession(folder, workspace);
  const { ready, sidebarLayout, outlineHeight } = session;
  const { schedulePersist, exiting, exitRequest } = usePersist(session, folder, workspace, setError);
  useWindowTitle(root);
  const { refreshTree } = useLiveReload(ready, folder, workspace);
  const pickFiles = useFileOpen(ready, folder, workspace, setError);

  const closeSearch = useCallback(() => setSearchOpen(false), []);

  useEffect(() => {
    const group = mainGroup.current;
    if (!group) return;
    const observer = new ResizeObserver(() => setGroupWidth(group.clientWidth));
    observer.observe(group);
    return () => observer.disconnect();
  }, [ready]);

  const resizeSidebar = useCallback((width: number) => {
    const group = mainGroup.current;
    if (!group) return;
    const available = group.clientWidth - SIDEBAR_SEPARATOR_WIDTH;
    sidebarPanel.current?.resize(clampSidebarWidth(width, sidebarMaxWidth(group.clientWidth), available));
  }, []);

  const paneActions = usePaneActions(workspace, folder, {
    revealInTree: (path) => {
      if (sidebarPanel.current?.isCollapsed()) resizeSidebar(lastSidebarWidth.current);
      closeSearch();
      fileTree.current?.revealPath(path);
    },
    onError: setError,
  });
  const { commands, menu, setMenu, openTabMenu, printPane } = paneActions;
  const toggleSearch = () => setSearchOpen((open) => !open);
  const quit = () => prepareAppExit().catch((e) => setError(`終了の確認に失敗しました。 ${e}`));
  const actions = useMenuActions(workspace, pickFiles, pickFolder, printPane, setSettingsOpen, toggleSearch, quit, () => exitRequest.current !== null);
  useShortcuts(workspace, paneActions, actions, updateSettings, setSettingsOpen, setError);

  useEffect(() => {
    if (!searchOpen) return;
    if (sidebarPanel.current?.isCollapsed()) resizeSidebar(lastSidebarWidth.current);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !document.querySelector("dialog[open]")) closeSearch();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen, ready, closeSearch, resizeSidebar]);

  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const tabParents = useMemo(() => tabParentLabels(allTabs(ws)), [ws]);
  const savedOutlineHeight = outlineHeight.current;

  const renderPane = (i: string) => (
    <Pane
      key={i}
      idx={i}
      pane={ws.panes[i] ?? emptyPane()}
      tabParents={tabParents}
      active={activeIdx === i}
      onOutline={setOutline}
      rootDir={root}
      command={commands[i]}
      scrollOf={(id) => scrolls.current.get(id) ?? 0}
      onScroll={(id, top) => {
        scrolls.current.set(id, top);
        schedulePersist();
      }}
      onDiffExpand={(id, expanded) => updateActiveTab(i, (t) => t.kind === "diff" && t.id === id ? { ...t, expanded } : t)}
      onPreviewScroll={(id, top) => previewScrolls.current.set(id, top)}
      onFocus={() => activeRef.current !== i && focusPane(i)}
      onActivateTab={(k) => updatePane(i, (p) => ({ ...p, active: k }))}
      onCloseTab={(k) => closeTab(i, k)}
      onPinTab={workspace.pin}
      onTabMenu={(k, x, y) => openTabMenu(i, k, x, y)}
      onChange={(content) => updateActiveTab(i, (t) => (t.kind === "doc" ? { ...t, content } : t))}
      onMode={(mode: ViewMode) => updateActiveTab(i, (t) => (t.kind === "doc" ? { ...t, mode } : t))}
      onRetryRead={retryRead}
      onSave={() => {
        const p = wsRef.current.panes[i];
        const t = p && activeTab(p);
        if (t) saveTab(t.id);
      }}
      onReloadExternal={() =>
        updateActiveTab(i, (t) =>
          t.kind === "doc" && t.external ? { ...t, ...textFormat(t.external), content: t.external.text, saved: t.external.text, savedBom: undefined, external: undefined } : t,
        )
      }
      onKeepMine={() => updateActiveTab(i, (t) => {
        if (t.kind !== "doc" || !t.external) return t;
        const format = textFormat(t.external);
        return {
          ...t, ...format, saved: t.external.text, external: undefined,
          ...(t.savedBom !== undefined ? { bom: t.bom, savedBom: t.external.bom === !!t.bom ? undefined : t.external.bom } : {}),
        };
      })}
      onOpenLink={(p, anchor, newTab) => openFile(p, i, { anchor, newTab, preview: true })}
      onPrint={() => printPane(i)}
      printTarget={activeIdx === i}
    />
  );

  const currentTab = ws.panes[activeIdx] ? activeTab(ws.panes[activeIdx]) : undefined;
  const activeOutline = currentTab?.kind === "doc" && !currentTab.readError && outline?.paneId === activeIdx &&
    outline.tabId === currentTab.id && outline.mode === currentTab.mode ? outline.outline : undefined;

  const visiblePaths = order
    .map((id) => ws.panes[id] && activeTab(ws.panes[id]))
    .flatMap((t) => (t?.kind === "doc" ? [t.path] : []));

  /** 分割ツリーを、入れ子の react-resizable-panels で描く */
  const renderNode = (n: LayoutNode): ReactNode => {
    if (n.type === "pane") return renderPane(n.id);
    const ids = n.children.map((c) => c.id);
    const horiz = n.dir === "row";
    return (
      <Group
        key={`${n.id}:${ids.join(",")}`}
        orientation={horiz ? "horizontal" : "vertical"}
        className="split-group"
        defaultLayout={Object.fromEntries(ids.map((id, i) => [id, n.sizes[i]]))}
        onLayoutChanged={onSplitResized(n.id, ids)}
      >
        {n.children.map((c, i) => [
          i > 0 && <Separator key={`sep-${c.id}`} className={horiz ? "sep" : "sep sep-h"} />,
          <Panel key={c.id} id={c.id} minSize={horiz ? 160 : 100}>
            {renderNode(c)}
          </Panel>,
        ])}
      </Group>
    );
  };

  return (
    <div className="app" inert={exiting} style={{ "--doc-font-size": `${settings.fontSize}px` } as React.CSSProperties}>
      <WindowBar
        root={root}
        branch={git.branch}
        error={error}
        layout={ws.layout}
        sidebarOpen={sidebarOpen}
        ready={ready}
        onToggleSidebar={() => {
          const panel = sidebarPanel.current;
          if (panel?.isCollapsed()) resizeSidebar(lastSidebarWidth.current);
          else panel?.collapse();
        }}
        onPickFolder={pickFolder}
        onOpenFolder={(dir) => openFolder(dir, true)}
        onLayout={resetLayout}
        onToggleSplit={toggleSplit}
        onSettings={() => setSettingsOpen(true)}
      />

      {ready && (
        <Group
          orientation="horizontal"
          className="main"
          elementRef={mainGroup}
          defaultLayout={restoreSidebarLayout(sidebarLayout.current, sidebarMax, groupWidth - SIDEBAR_SEPARATOR_WIDTH)}
          onLayoutChanged={(l) => {
            sidebarLayout.current = l;
            schedulePersist();
          }}
        >
          <Panel id="sidebar" defaultSize={SIDEBAR_DEFAULT_WIDTH} minSize={SIDEBAR_MIN_WIDTH} maxSize={sidebarMax} groupResizeBehavior="preserve-pixel-size" collapsible panelRef={sidebarPanel}
            onResize={(size) => {
              if (size.inPixels > 0) lastSidebarWidth.current = size.inPixels;
              setSidebarOpen(size.asPercentage > 0);
            }}>
            <aside className="sidebar">
              <Group orientation="vertical" className="sidebar-explorer" inert={searchOpen} disabled={searchOpen || !sidebarOpen}
                defaultLayout={savedOutlineHeight === undefined ? undefined : { tree: 100 - savedOutlineHeight, outline: savedOutlineHeight }}
                onLayoutChanged={(layout, { requestedLayout }) => {
                  outlineHeight.current = requestedLayout?.outline ?? layout.outline;
                  schedulePersist();
                }}
              >
                <Panel id="tree" className="sidebar-tree" minSize={TREE_MIN_HEIGHT}>
                  {root ? (
                    <FileTree
                      key={root}
                      ref={fileTree}
                      root={root}
                      entries={tree}
                      openPaths={visiblePaths}
                      activePath={currentTab?.kind === "doc" ? currentTab.path : undefined}
                      onOpen={(path, otherPane, newTab, action) => onTreeOpen(path, otherPane, newTab, undefined, action)}
                      onLoadDirectory={loadDirectory}
                      onChanged={refreshTree}
                      onRenamed={onRenamed}
                      onError={setError}
                      git={git.lookup}
                    />
                  ) : (
                    <>
                      <ExplorerControls />
                      <div className="tree-empty">
                        <button className="btn" onClick={pickFolder}>フォルダを開く</button>
                        <small>ここにフォルダをドロップしても開けます</small>
                      </div>
                    </>
                  )}
                </Panel>
                <Separator className="sep sep-h" aria-label="アウトラインの高さを変更" />
                <Panel id="outline" defaultSize={OUTLINE_DEFAULT_HEIGHT} minSize={OUTLINE_MIN_HEIGHT}>
                  <Outline outline={activeOutline} tabKey={currentTab?.id} />
                </Panel>
              </Group>
              {searchOpen && (
                <FolderSearch key={root ?? ""} root={root} onClose={closeSearch}
                  onOpen={(path, line, otherPane) => onTreeOpen(path, otherPane, false, line)}
                />
              )}
            </aside>
          </Panel>
          <Separator className="sep" disableDoubleClick
            onDoubleClick={() => {
              // フォルダを開いていないときは何もしない
              const width = fileTree.current?.measureWidth();
              if (width) resizeSidebar(width);
            }} />
          <Panel id="panes" minSize={PANES_MIN_WIDTH}>
            {renderNode(ws.layout)}
          </Panel>
        </Group>
      )}
      {settings.statusBar && (
        <StatusBar
          branch={git.branch}
          modified={git.modified}
          added={git.added}
          tab={currentTab}
          fontSize={settings.fontSize}
        />
      )}
      <DragGhost />
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {dialog}
      {settingsOpen && <SettingsDialog onClose={closeSettings} />}
    </div>
  );
}

/** ドラッグ中、ポインタの横に出す札（何を動かしているか） */
function DragGhost() {
  const { item } = useDrag();
  const pos = useDragPos();
  if (!item) return null;
  return (
    <div className="drag-ghost" style={{ left: pos.x + 14, top: pos.y + 12 }}>
      {item.title}
    </div>
  );
}
