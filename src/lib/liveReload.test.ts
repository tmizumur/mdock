import { describe, expect, it } from "vitest";
import { type Entry, type Stat } from "./api";
import { dirsToReread, indexTree, mergeRootEntries, sameEntries, spliceTree } from "./liveReload";

const root = "/workspace";
const docs = "/workspace/Docs";
const archive = "/workspace/Docs/Archive";
const guide: Entry = { path: "/workspace/Docs/guide.md", name: "guide.md", is_dir: false, children: [] };
const sibling: Entry = { path: "/workspace/README.md", name: "README.md", is_dir: false, children: [] };
const tree: Entry[] = [
  {
    path: docs,
    name: "Docs",
    is_dir: true,
    children: [{ path: archive, name: "Archive", is_dir: true, children: [] }, guide],
  },
  sibling,
];

describe("変更後に読み直すフォルダ", () => {
  const index = indexTree(tree);

  it("既存ファイルの内容だけが変わったときはフォルダを読み直さない", () => {
    const stats = new Map<string, Stat>([[guide.path, { exists: true, is_dir: false, mtime: 1, size: 50 }]]);

    expect(dirsToReread(root, index, [guide.path], stats)).toEqual([]);
  });

  it("新規ファイルと削除されたファイルについて、最も近い既知の親フォルダを読み直す", () => {
    const changed = [`${archive}/New/notes.md`, guide.path];

    expect(dirsToReread(root, index, changed.slice(0, 1), new Map())).toEqual([archive]);
    expect(dirsToReread(root, index, changed, new Map())).toEqual([docs]);
    expect(dirsToReread(root, index, [`${root}/new.md`], new Map())).toEqual([root]);
    expect(dirsToReread(root, index, [sibling.path, ...changed], new Map())).toEqual([root, docs]);
    expect(dirsToReread(root, index, [root], new Map())).toBe("all");
  });

  it("13 階層目の a と A を区別し、片方だけの通知でも両方の通知でも各フォルダを選ぶ", () => {
    const parents = Array.from({ length: 12 }, (_, i) => `d${i + 1}`);
    const parent = `${root}/${parents.join("/")}`;
    const lower = `${parent}/a`;
    const upper = `${parent}/A`;
    const added = `${lower}/new.md`;
    const other = `${upper}/new.md`;
    const entries: Entry[] = [
      { path: lower, name: "a", is_dir: true, loaded: true, children: [] },
      { path: upper, name: "A", is_dir: true, loaded: true, children: [{ path: other, name: "new.md", is_dir: false, children: [] }] },
    ];
    const deepTree = parents.reduceRight<Entry[]>((children, name, i) => [
      { path: `${root}/${parents.slice(0, i + 1).join("/")}`, name, is_dir: true, children },
    ], entries);
    const deepIndex = indexTree(deepTree);
    const exists = { exists: true, is_dir: false, mtime: 1, size: 50 };
    expect(dirsToReread(root, deepIndex, [added], new Map([[added, exists]]))).toEqual([lower]);
    expect(dirsToReread(root, deepIndex, [added, other], new Map([
      [added, exists], [other, { ...exists, exists: false }],
    ]))).toEqual([upper, lower]);
  });

  it("表記が一致しないフォルダは候補が一つのときだけ使う", () => {
    expect(dirsToReread(root, index, [`${docs}/archive/new.md`], new Map())).toEqual([archive]);
    const mixedTree = [{ ...tree[0], children: [
      ...tree[0].children, { path: `${docs}/ARCHIVE`, name: "ARCHIVE", is_dir: true, children: [] },
    ] }, sibling];
    expect(dirsToReread(root, indexTree(mixedTree), [`${docs}/archive/new.md`], new Map())).toEqual([docs]);
  });
});

describe("ツリーの部分更新", () => {
  it("ルートの追加・削除を反映し、残ったフォルダの子と読み込み状態を使い回す", () => {
    const shallow = { ...tree[0], children: [], loaded: false };
    const added: Entry = { path: `${root}/new.md`, name: "new.md", is_dir: false, children: [] };
    expect(mergeRootEntries(tree, [shallow, { ...sibling }])).toBe(tree);
    const next = mergeRootEntries(tree, [shallow, added]);
    expect(next).toEqual([tree[0], added]);
    expect(next[0]).toBe(tree[0]);
    expect(next[0].children[0]).toBe(tree[0].children[0]);
  });
  it("入れ子のフォルダだけを差し替え、他の項目は同じ参照を使う", () => {
    const added: Entry = { path: `${archive}/notes.md`, name: "notes.md", is_dir: false, children: [] };
    const next = spliceTree(tree, archive, [added]);

    expect(next?.[0].children[0].children).toEqual([added]);
    expect(next?.[0].children[1]).toBe(guide);
    expect(next?.[1]).toBe(sibling);
    expect(tree[0].children[0].children).toEqual([]);
  });

  it("同じ内容なら元のツリーを返し、フォルダが見つからなければ null を返す", () => {
    expect(spliceTree(tree, docs, structuredClone(tree[0].children))).toBe(tree);
    expect(spliceTree(tree, archive.toLowerCase(), [])).toBeNull();
    expect(spliceTree(tree, `${root}/Missing`, [])).toBeNull();
  });

  it("同じ構造のコピーは等しく、入れ子の変更や項目順の変更は区別する", () => {
    const copy = structuredClone(tree);
    expect(sameEntries(tree, copy)).toBe(true);

    copy[0].children[0].name = "Renamed";
    expect(sameEntries(tree, copy)).toBe(false);
    expect(sameEntries(tree, [sibling, tree[0]])).toBe(false);
  });
});
