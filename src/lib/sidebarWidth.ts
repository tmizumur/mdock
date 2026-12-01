export const SIDEBAR_MIN_WIDTH = 180;
export const PANES_MIN_WIDTH = 240;

export function sidebarMaxWidth(windowWidth: number) {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(windowWidth * 0.6, 720));
}

export function clampSidebarWidth(width: number, maxWidth: number, panelWidth: number) {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(width, maxWidth, panelWidth - PANES_MIN_WIDTH));
}

export function restoreSidebarLayout(layout: Record<string, number> | undefined, maxWidth: number, panelWidth: number) {
  if (!layout || panelWidth <= 0) return undefined;
  const { sidebar, panes } = layout;
  if (sidebar === 0) return { sidebar: 0, panes: 100 };
  const total = sidebar + panes;
  if (!Number.isFinite(total) || sidebar < 0 || panes < 0 || total <= 0) return undefined;

  const width = clampSidebarWidth(sidebar / total * panelWidth, maxWidth, panelWidth);
  const percent = width / panelWidth * 100;
  return { sidebar: percent, panes: 100 - percent };
}

export function treeRowPadding(depth: number, isDir: boolean) {
  // ファイルの左余白にはフォルダの開閉アイコンとその隙間を含める。
  return 8 + depth * 14 + (isDir ? 0 : 16);
}

export function treeRowWidth(nameWidth: number, depth: number, isDir: boolean, statusWidth = 0) {
  // .tree-row の左右マージン、右余白、アイコン、各要素の隙間。
  const chrome = 12 + 8 + 15 + 6 + (isDir ? 10 + 6 : 0);
  return nameWidth + treeRowPadding(depth, isDir) + chrome + (statusWidth ? 6 + statusWidth : 0);
}
