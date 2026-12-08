import { describe, expect, it } from "vitest";
import { outlineRows, restoreFolds, visibleCurrent } from "./outline";

const h = (level: number, text: string, line = 0) => ({ level, text, line });
// 0 概要 / 1  導入 / 2   背景 / 3  手順 / 4 付録 / 5  用語
const headings = [h(1, "概要"), h(2, "導入"), h(3, "背景 Setup"), h(2, "手順"), h(1, "付録"), h(2, "用語 setup")];

describe("アウトラインの行", () => {
  it("折りたたみがなければ全部出し、子を持つ見出しに印を付ける", () => {
    const rows = outlineRows(headings, "", new Set());
    expect(rows.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(rows.filter((r) => r.hasChildren).map((r) => r.index)).toEqual([0, 1, 4]);
  });

  it("折りたたんだ見出しの子孫を隠す", () => {
    expect(outlineRows(headings, "", new Set([1])).map((r) => r.index)).toEqual([0, 1, 3, 4, 5]);
    expect(outlineRows(headings, "", new Set([0])).map((r) => r.index)).toEqual([0, 4, 5]);
  });

  it("絞り込みでは一致した見出しと、その親を薄く出す（大文字小文字は区別しない、折りたたみは無視）", () => {
    const rows = outlineRows(headings, "SETUP", new Set([0]));
    expect(rows.map((r) => [r.index, r.dim])).toEqual([[0, true], [1, true], [2, false], [4, true], [5, false]]);
    expect(outlineRows(headings, "ない", new Set())).toEqual([]);
  });

  it("今いる見出しが隠れていたら、表示されている一番近い親を返す", () => {
    const rows = outlineRows(headings, "", new Set([0]));
    expect(visibleCurrent(headings, rows, 2)).toBe(0);
    expect(visibleCurrent(headings, rows, 5)).toBe(5);
    expect(visibleCurrent(headings, rows, -1)).toBe(-1);
  });
});

describe("見出しの変更後の折りたたみ", () => {
  const before = [h(1, "同じ章", 5), h(1, "同じ章", 10)];
  const saved = { headings: before, indices: new Set([1]) };

  it("前に別の見出しが増えても、同名の二つ目を折りたたむ", () => {
    const next = [h(1, "追加", 0), h(1, "同じ章", 10), h(1, "同じ章", 15)];
    expect(restoreFolds(saved, next)).toEqual(new Set([2]));
  });

  it("同名の見出しが増えたときは、元の行に近い見出しを選ぶ", () => {
    const next = [h(1, "同じ章", 6), h(1, "同じ章", 11), h(1, "同じ章", 20)];
    expect(restoreFolds(saved, next)).toEqual(new Set([1]));
    expect(restoreFolds(saved, [h(1, "別の章", 10)])).toEqual(new Set());
  });

  it("別の章に同名の見出しが前置されても、元の章を折りたたむ", () => {
    const before = [h(1, "章A", 0), h(2, "手順", 2), h(3, "詳細", 3)];
    const next = [
      h(1, "新章", 0), h(2, "手順", 2), h(3, "詳細", 3),
      h(1, "章A", 10), h(2, "手順", 12), h(3, "詳細", 13),
    ];
    const folds = restoreFolds({ headings: before, indices: new Set([1]) }, next);
    expect(folds).toEqual(new Set([4]));
    expect(outlineRows(next, "", folds).map((row) => row.index)).toEqual([0, 1, 2, 3, 4]);
  });
});
