import { describe, expect, it } from "vitest";
import { MAX_SEARCH_RESULTS, locateSearchMatch, mergeSearchResults, previewMatchIndex, searchChangePaths, sourceMatch, splitMatch, type SearchLocation } from "./folderSearch";

describe("フォルダ検索の一致位置", () => {
  const location: SearchLocation = { line: 2, nonce: 1, column: 5, length: 2, query: "一致", matchText: "一致" };

  it("UTF-16 の位置で、日本語と絵文字を含む抜粋を分割する", () => {
    expect(splitMatch({ text: "…日😀一致の後…", start: 4, end: 6 }))
      .toEqual({ before: "…日😀", match: "一致", after: "の後…" });
    expect(splitMatch({ text: "😀日", start: 2, end: 2 }))
      .toEqual({ before: "😀", match: "", after: "日" });
  });

  it("元の行から完全な一致を取り出し、編集でずれた範囲は強調しない", () => {
    expect(sourceMatch("日😀abc続き", { ...location, column: 3, length: 3, matchText: "ab" })).toBe("abc");
    expect(sourceMatch("😀一致の後", location)).toBe("");
  });

  it("正規表現の一致は前後の文字も同じ行まで追い、文脈が変わった行は使わない", () => {
    const hit = { ...location, line: 0, column: 2, query: "(?<=# )一致", regex: true };
    expect(locateSearchMatch("冒頭\n# 一致", hit, "# 一致")).toMatchObject({ line: 1, column: 2 });
    expect(locateSearchMatch("> 一致", hit, "# 一致")).toBeUndefined();
  });

  it("プレビューの同じブロックに複数ある一致を順番で選ぶ", () => {
    const lines = ["別の一致", "段落に一致", "日😀一致一致"];
    expect(previewMatchIndex(lines, 1, location, "一致")).toBe(2);
  });
});

it("除外ルールが変わったら対象フォルダを読み直す", () => {
  expect(searchChangePaths("/work", ["/work-other/a.md", "/work/docs/.gitignore", "/work/a.md"])).toEqual(["/work/docs", "/work/a.md"]);
  expect(searchChangePaths("/repo/work", ["/repo/.git/info/exclude"])).toEqual(["/repo/work"]);
});

it("上限に達した検索で一致が減ったら全体を補い直す", () => {
  const hit = { line: 0, text: "hit", start: 0, end: 3, column: 0, length: 3 };
  const file = { path: "/work/a.md", relativePath: "a.md", matches: Array(MAX_SEARCH_RESULTS).fill(hit) };
  const previous = { files: [file], count: MAX_SEARCH_RESULTS, truncated: true };
  expect(mergeSearchResults(previous, [file.path], { files: [], count: 0, truncated: false })).toBeUndefined();
});
