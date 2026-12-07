import { describe, expect, it } from "vitest";
import type { TextInfo, TextReadResult } from "./api";
import { applySavedFile, forcedPaths, reloadDiff, reloadDoc, reloadTab, type ReloadContext } from "./reload";
import { type DiffTab, type DocTab, isDirty } from "./tabs";

const stamp = (mtime: number) => ({ mtime, size: 10 });
const info = (text: string, mtime = 2): TextInfo => ({ text, encoding: "UTF-8", bom: false, lossy: false, diskStamp: stamp(mtime) });
const doc = (extra: Partial<DocTab> = {}): DocTab => ({
  id: "a", kind: "doc", path: "/w/a.md", content: "元", saved: "元", mode: "view", diskStamp: stamp(1), ...extra,
});
const diff = (extra: Partial<DiffTab> = {}): DiffTab => ({
  id: "d", kind: "diff", left: "/w/a.md", right: "/w/b.md", leftText: "左", rightText: "右", ...extra,
});
const context = (results: Record<string, TextReadResult>, extra: Partial<ReloadContext> = {}): ReloadContext => ({
  resultFor: (path) => results[path], forced: new Set(), ...extra,
});
const notFound: TextReadResult = { error: { code: "not_found", message: "ファイルが見つかりません。" } };
const denied: TextReadResult = { error: { code: "permission_denied", message: "権限がありません。" } };

describe("reloadDoc（監視からの読み直し）", () => {
  it("未編集のタブは AI などの書き換えをそのまま反映し、変わった場所を印にする", () => {
    const tab = doc();
    const next = reloadDoc(tab, tab, context({ "/w/a.md": { info: info("新") } }));
    expect(next).toMatchObject({ content: "新", saved: "新", diskStamp: stamp(2) });
    expect(next.liveUpdate).toBeDefined();
    expect(isDirty(next)).toBe(false);
  });

  it("未保存の編集は上書きせず、外部の版として持つ", () => {
    const tab = doc({ content: "人の編集" });
    const next = reloadDoc(tab, tab, context({ "/w/a.md": { info: info("AI の版") } }));
    expect(next).toMatchObject({ content: "人の編集", saved: "元", external: { text: "AI の版" } });
  });

  it("読み込み中に保存や別の読み直しが終わったタブは、古い結果で上書きしない", () => {
    const prior = doc();
    const saved = doc({ content: "保存した", saved: "保存した", diskStamp: stamp(3) });
    expect(reloadDoc(prior, saved, context({ "/w/a.md": { info: info("古い読み込み") } }))).toBe(saved);
  });

  it("もっと新しい読み込みが始まっていれば、この結果は捨てる", () => {
    const tab = doc();
    expect(reloadDoc(tab, tab, context({}))).toBe(tab);
  });

  it("消えたら「削除されました」にし、同じ内容の移動先があれば追う", () => {
    const tab = doc({ external: info("x"), comparedExternal: info("x") });
    expect(reloadDoc(tab, tab, context({ "/w/a.md": notFound }))).toMatchObject({ deleted: true, external: undefined, comparedExternal: undefined });
    const deleted = doc({ deleted: true });
    expect(reloadDoc(deleted, deleted, context({ "/w/a.md": notFound }))).toBe(deleted);

    const moved = new Map([["/w/a.md", { path: "/w/b.md", info: info("元") }]]);
    expect(reloadDoc(tab, tab, context({ "/w/a.md": notFound }, { moved }))).toMatchObject({ path: "/w/b.md", deleted: false });
  });

  it("読めなくなったときは、編集中なら外部の読み込みエラー、そうでなければ読み込みエラーにする", () => {
    const editing = doc({ content: "編集中" });
    expect(reloadDoc(editing, editing, context({ "/w/a.md": denied }))).toMatchObject({ externalReadError: denied.error });
    expect(reloadDoc(editing, editing, context({ "/w/a.md": denied })).readError).toBeUndefined();
    const clean = doc();
    expect(reloadDoc(clean, clean, context({ "/w/a.md": denied }))).toMatchObject({ readError: denied.error, externalReadError: undefined });
  });

  it("強制して開いたパスは、読み直しても強制のまま", () => {
    const tab = doc({ force: true });
    expect(reloadDoc(tab, tab, context({ "/w/a.md": { info: info("新") } }, { forced: new Set(["/w/a.md"]) })).force).toBe(true);
  });
});

describe("reloadDiff", () => {
  it("左右それぞれの読み直しを反映する", () => {
    const tab = diff();
    const next = reloadDiff(tab, tab, context({ "/w/a.md": { info: info("新しい左") }, "/w/b.md": { info: info("新しい右") } }));
    expect(next).toMatchObject({ leftText: "新しい左", rightText: "新しい右" });
  });

  it("開いた時点の比較や、読み込み中に変わった側は読み直さない", () => {
    const fixed = diff({ comparison: "external" });
    expect(reloadDiff(fixed, fixed, context({ "/w/a.md": { info: info("新") } }))).toBe(fixed);
    const prior = diff();
    const changed = diff({ leftText: "別の読み込みで更新" });
    expect(reloadDiff(prior, changed, context({ "/w/a.md": { info: info("古い") } })).leftText).toBe("別の読み込みで更新");
  });

  it("権限などのエラーは、前回が正常だった側では無視する", () => {
    const tab = diff();
    expect(reloadDiff(tab, tab, context({ "/w/a.md": denied }))).toBe(tab);
    expect(reloadDiff(tab, tab, context({ "/w/a.md": notFound })).reads?.left?.error).toEqual(notFound.error);
  });
});

describe("reloadTab", () => {
  it("読み込み開始時になかったタブ・種類が変わったタブ・復元中のタブはそのまま", () => {
    const tab = doc();
    const results = context({ "/w/a.md": { info: info("新") } });
    expect(reloadTab(undefined, tab, results)).toBe(tab);
    expect(reloadTab(diff({ id: "a" }), tab, results)).toBe(tab);
    const restoring = doc({ restore: { path: "/w/a.md", mode: "view", scroll: 0 } });
    expect(reloadTab(restoring, restoring, results)).toBe(restoring);
    expect(reloadTab(tab, tab, results)).toMatchObject({ content: "新" });
  });
});

describe("forcedPaths", () => {
  it("強制して開いた文書と差分の側を集め、復元中のタブは数えない", () => {
    expect(forcedPaths([
      doc({ force: true }),
      doc({ id: "b", path: "/w/r.md", force: true, restore: { path: "/w/r.md", mode: "view", scroll: 0 } }),
      diff({ reads: { right: { force: true } } }),
    ])).toEqual(new Set(["/w/a.md", "/w/b.md"]));
  });
});

describe("applySavedFile（保存した内容を配る）", () => {
  const saved = { path: "/w/a.md", tabId: "a", text: "保存した本文", format: {}, diskStamp: stamp(5) };

  it("保存したタブは保存済みにし、外部の版や削除の印を消す", () => {
    const tab = doc({ content: "保存した本文", external: info("AI"), deleted: true, savedBom: true });
    const next = applySavedFile(tab, saved);
    expect(next).toMatchObject({ saved: "保存した本文", diskStamp: stamp(5), external: undefined, deleted: false, savedBom: undefined });
    expect(isDirty(next)).toBe(false);
  });

  it("同じファイルのほかのタブは、未編集なら差し替え、編集中なら外部の版にする", () => {
    expect(applySavedFile(doc({ id: "b" }), saved)).toMatchObject({ content: "保存した本文", saved: "保存した本文" });
    expect(applySavedFile(doc({ id: "c", content: "別の編集" }), saved)).toMatchObject({ content: "別の編集", external: { text: "保存した本文" } });
  });

  it("差分タブの該当する側だけを更新し、関係ないタブはそのまま", () => {
    expect(applySavedFile(diff(), saved)).toMatchObject({ leftText: "保存した本文", rightText: "右" });
    const other = doc({ id: "o", path: "/w/other.md" });
    expect(applySavedFile(other, saved)).toBe(other);
  });
});
