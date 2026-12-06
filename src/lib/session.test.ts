import { beforeEach, describe, expect, it, vi } from "vitest";
import { type TextInfo, readTextResult } from "./api";
import { invalidateRestoringTab, loadRestoredTab, restorePane, saveTabState } from "./session";
import { type DocTab, type SavedTab, type TabScroll, isDirty, isPreview, migrateSession, receiveDocText } from "./tabs";
import type { Workspace } from "./workspace";

vi.mock("./api", () => ({ readTextResult: vi.fn() }));

const savedTab = { path: "/note.md", mode: "edit", scroll: 0 } as const;
const textInfo = (text: string, bom = false): TextInfo => ({
  text, encoding: "UTF-8", bom, lossy: false, diskStamp: { mtime: 1, size: new TextEncoder().encode(text).length + (bom ? 3 : 0) },
});

async function restoreDoc(tab: SavedTab) {
  const { tabs: [doc] } = await restorePane({ tabs: [tab], active: 0 }, new Map());
  if (doc?.kind !== "doc") throw new Error("タブを復元できませんでした");
  return doc;
}

describe("仮のタブの保存と復元", () => {
  const tab: DocTab = { id: "note", kind: "doc", path: "/note.md", content: "本文", saved: "本文", mode: "view", preview: true };

  beforeEach(() => vi.mocked(readTextResult).mockResolvedValue({ info: textInfo("本文") }));

  it("仮のタブだけに preview を書き出し、旧セッションのタブは固定して復元する", async () => {
    const preview = saveTabState(tab, 24);
    expect(preview).toMatchObject({ preview: true, scroll: 24 });
    expect(saveTabState({ ...tab, preview: false }, 0)).not.toHaveProperty("preview");
    expect(await restoreDoc(preview)).toMatchObject({ preview: true });
    expect(isPreview(await restoreDoc({ ...savedTab, mode: "view" }))).toBe(false);
  });

  it("複数の仮のタブが保存されていても、最後の 1 つだけを残す", async () => {
    const tabs = [saveTabState(tab, 0), saveTabState({ ...tab, path: "/other.md" }, 0)];
    const pane = await restorePane({ tabs, active: 0 }, new Map());
    expect(pane.tabs.map(isPreview)).toEqual([false, true]);
    expect(pane.active).toBe(0);
  });
});

it.each<TabScroll>([456, { top: 456, rowKey: "left:15", offset: 25 }])("保存した差分タブのスクロール位置と展開状態を復元先のタブに引き継ぐ（%j）", async (position) => {
  vi.mocked(readTextResult).mockResolvedValue({ info: textInfo("本文") });
  const saved = saveTabState({
    id: "diff", kind: "diff", left: "/before.md", right: "/after.md", leftText: "変更前", rightText: "本文", expanded: [0, 23],
  }, position);
  expect(saved.scroll).toBe(456);
  const scrolls = new Map<string, TabScroll>();
  const { tabs: [tab] } = await restorePane({ tabs: [JSON.parse(JSON.stringify(saved))], active: 0 }, scrolls);
  expect(tab).toMatchObject({ kind: "diff", expanded: [0, 23] });
  expect(scrolls.get(tab.id)).toEqual(position);
});

describe("下書きの復元", () => {
  beforeEach(() => vi.resetAllMocks());

  it("旧形式の下書きと保存済み本文から BOM を取り除き、保存形式に引き継ぐ", async () => {
    const session = migrateSession({
      version: 4,
      layout: { type: "pane", id: "p0" },
      panes: { p0: { tabs: [{ ...savedTab, draft: "\uFEFF編集中", draftBase: "\uFEFF保存済み" }], active: 0 } },
    });
    vi.mocked(readTextResult).mockResolvedValue({ info: textInfo("保存済み", true) });

    const { tabs: [doc] } = await restorePane(session?.panes.p0, new Map());
    expect(doc).toMatchObject({ content: "編集中", saved: "保存済み", bom: true });
  });

  it("現在の形式では、BOM と本文に残る U+FEFF を区別する", async () => {
    vi.mocked(readTextResult).mockResolvedValue({ info: textInfo("\uFEFF保存済み", true) });
    const doc = await restoreDoc({ ...savedTab, bom: true, draft: "\uFEFF編集中", draftBase: "\uFEFF保存済み" });
    expect(doc).toMatchObject({ content: "\uFEFF編集中", saved: "\uFEFF保存済み", bom: true });
  });

  it.each([true, false])("BOM だけを変えた旧形式の下書きを未保存のまま残す（元の BOM: %s）", async (baseBom) => {
    const info = textInfo("本文", baseBom);
    vi.mocked(readTextResult).mockResolvedValue({ info });
    const doc = await restoreDoc({
      ...savedTab,
      draftBase: baseBom ? "\uFEFF本文" : "本文",
      draft: baseBom ? "本文" : "\uFEFF本文",
    });
    expect(doc).toMatchObject({ content: "本文", saved: "本文", bom: !baseBom, savedBom: baseBom, diskStamp: info.diskStamp });
    expect(isDirty(doc)).toBe(true);
    expect(isDirty(receiveDocText(doc, info))).toBe(true);

    const restored = await restoreDoc({
      ...savedTab, draftBase: doc.saved, draft: doc.content, bom: doc.bom, savedBom: doc.savedBom,
    });
    expect(isDirty(restored)).toBe(true);
    expect(restored.bom).toBe(!baseBom);
  });

  it.each(["保存済み", "外部の内容", "編集中"])("読み取り権限がないタブの下書きを残す（ディスクの本文: %s）", async (text) => {
    vi.mocked(readTextResult).mockResolvedValue({ error: { code: "permission_denied", message: "ファイルへのアクセス権限がありません。" } });
    const doc = await restoreDoc({ ...savedTab, draft: "編集中", draftBase: "保存済み" });
    expect(doc.readError?.code).toBe("permission_denied");

    const info = textInfo(text);
    const reopened = receiveDocText(doc, info);
    expect(reopened.content).toBe("編集中");
    expect(reopened.saved).toBe("保存済み");
    expect(reopened.readError).toBeUndefined();
    expect(reopened.external).toEqual(text === doc.saved ? undefined : info);
  });

  it("元ファイルが消えたら、空の下書きでも削除済みとして開き、下書きがなければ読み込みエラーを出す", async () => {
    vi.mocked(readTextResult).mockResolvedValue({ error: { code: "not_found", message: "ファイルが見つかりません。" } });
    const doc = await restoreDoc({ ...savedTab, draft: "", draftBase: "保存済み" });
    expect(doc).toMatchObject({ content: "", saved: "保存済み", deleted: true });
    expect(doc.readError).toBeUndefined();
    expect(isDirty(doc)).toBe(true);
    expect((await restoreDoc(savedTab)).readError?.code).toBe("not_found");
  });

  it("起動時にディスクの本文が変わっていても、下書きと比較元を残す", async () => {
    const info = textInfo("外部の内容");
    vi.mocked(readTextResult).mockResolvedValue({ info });
    const doc = await restoreDoc({ ...savedTab, draft: "編集中", draftBase: "保存済み" });
    expect(doc).toMatchObject({ content: "編集中", saved: "保存済み", external: info });
  });
});

it("復元待ちの下書きと差分の位置を保存でき、読み込みの途中で届いた変更も取り込む", async () => {
  vi.mocked(readTextResult).mockReset().mockResolvedValue({ info: textInfo("表示中") });
  const background = { ...savedTab, path: "/draft.md", draft: "編集内容", draftBase: "元の本文", scroll: 55 };
  const diff = { kind: "diff", left: "/before.md", right: "/after.md", scroll: 30, scrollAnchor: { rowKey: "right:5", offset: 3 } } as const;
  const scrolls = new Map<string, TabScroll>();
  const pane = await restorePane({ tabs: [background, savedTab, diff], active: 1 }, scrolls);
  const [draft, active, comparison] = pane.tabs;
  expect(vi.mocked(readTextResult).mock.calls.map(([path]) => path)).toEqual([savedTab.path]);
  expect(active).toMatchObject({ content: "表示中" });
  expect(isDirty(draft)).toBe(true);
  expect(saveTabState(draft, scrolls.get(draft.id)!)).toMatchObject(background);
  expect(saveTabState(comparison, scrolls.get(comparison.id)!)).toMatchObject(diff);

  let finish!: (result: { info: TextInfo }) => void;
  vi.mocked(readTextResult).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  vi.mocked(readTextResult).mockResolvedValue({ info: textInfo("変更後") });
  let w: Workspace = { panes: { p0: pane }, layout: { type: "pane", id: "p0" } };
  const apply = (update: (workspace: Workspace) => Workspace) => { w = update(w); };
  const first = loadRestoredTab(draft, apply);
  const second = loadRestoredTab(draft, apply);
  invalidateRestoringTab(draft);
  finish({ info: textInfo("元の本文") });
  await Promise.all([first, second]);
  expect(vi.mocked(readTextResult).mock.calls.map(([path]) => path)).toEqual([savedTab.path, background.path, background.path]);
  expect(w.panes.p0.tabs[0]).toMatchObject({ content: background.draft, external: textInfo("変更後"), restore: undefined });
});
