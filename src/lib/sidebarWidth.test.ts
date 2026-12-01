import { describe, expect, it } from "vitest";
import { clampSidebarWidth, restoreSidebarLayout, sidebarMaxWidth, treeRowWidth } from "./sidebarWidth";

describe("サイドバーの幅", () => {
  it("ウィンドウ幅の 60% と 720px の小さい方を上限にする", () => {
    expect(sidebarMaxWidth(1000)).toBe(600);
    expect(sidebarMaxWidth(1600)).toBe(720);
    expect(sidebarMaxWidth(250)).toBe(180);
  });

  it("自動調整では最小幅を確保し、ペインに 240px 残す", () => {
    expect(clampSidebarWidth(80, 600, 999)).toBe(180);
    expect(clampSidebarWidth(800, 600, 999)).toBe(600);
    expect(clampSidebarWidth(800, 300, 499)).toBe(259);
  });

  it("保存された表示幅を範囲内に収め、折りたたみは保持する", () => {
    expect(restoreSidebarLayout({ sidebar: 2, panes: 98 }, 600, 1000)).toEqual({ sidebar: 18, panes: 82 });
    expect(restoreSidebarLayout({ sidebar: 90, panes: 10 }, 600, 1000)).toEqual({ sidebar: 60, panes: 40 });
    expect(restoreSidebarLayout({ sidebar: 0, panes: 100 }, 600, 1000)).toEqual({ sidebar: 0, panes: 100 });
  });

  it("名前の幅にインデント、行の余白、アイコン、git の印を加える", () => {
    expect(treeRowWidth(140, 0, true)).toBe(205);
    expect(treeRowWidth(140, 2, false, 14)).toBe(253);
  });
});
