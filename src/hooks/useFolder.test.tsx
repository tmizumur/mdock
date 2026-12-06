// @vitest-environment jsdom

import { listen } from "@tauri-apps/api/event";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Entry, readDirs, readTree, statPaths, watchFiles, watchFolder } from "../lib/api";
import { type Workspace } from "../lib/workspace";
import { useFolder } from "./useFolder";
import { useLiveReload } from "./useLiveReload";

vi.mock("../lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/api")>(),
  readDirs: vi.fn(),
  readTree: vi.fn(),
  statPaths: vi.fn(),
  watchFiles: vi.fn(),
  watchFolder: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onFocusChanged: async () => () => {} }),
}));

const first = "/first";
const dir = "/first/docs/archive";
const note: Entry = { path: `${dir}/note.md`, name: "note.md", is_dir: false, children: [] };
const branch: Entry = { path: "/first/docs", name: "docs", is_dir: true, children: [] };
const archive: Entry = { path: dir, name: "archive", is_dir: true, children: [] };
const shallow = [{ ...branch, children: [{ ...archive, loaded: false }] }];
const full = [{ ...branch, children: [archive] }];
const ws: Workspace = { layout: { type: "pane", id: "p0" }, panes: {} };
const workspace = { ws, wsRef: { current: ws }, apply: vi.fn(), confirmDirty: vi.fn(async () => "save" as const), clearTabs: vi.fn() };
const setError = vi.fn();

function pendingTree() {
  let resolve!: (entries: Entry[]) => void;
  const promise = new Promise<Entry[]>((finish) => { resolve = finish; });
  return { promise, resolve };
}

describe("フォルダツリーの読み込み", () => {
  let view: Root;
  let folder: ReturnType<typeof useFolder>;

  function Harness() {
    folder = useFolder(workspace, setError);
    useLiveReload(folder.root !== null, folder, workspace);
    return null;
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.resetAllMocks();
    vi.mocked(watchFiles).mockResolvedValue(undefined);
    vi.mocked(watchFolder).mockResolvedValue(undefined);
    vi.mocked(listen).mockReset().mockResolvedValue(() => {});
    view = createRoot(document.createElement("div"));
    act(() => view.render(<Harness />));
  });

  afterEach(async () => {
    await act(() => view.unmount());
    vi.unstubAllGlobals();
  });

  it("浅いツリーを先に表示し、全体の読み込み中に届いた変更をその後に反映する", async () => {
    const scan = pendingTree();
    vi.mocked(readTree).mockImplementation(async (_, depth) => depth === 2 ? shallow : scan.promise);
    vi.mocked(readDirs).mockResolvedValue([[note]]);
    vi.mocked(statPaths).mockResolvedValue([{ exists: true, is_dir: false, mtime: 1, size: 1 }]);

    await act(() => folder.openFolder(first, false, true));
    expect(folder.tree).toEqual(shallow);
    const onChange = vi.mocked(listen).mock.calls[0][1];
    await act(() => onChange({ id: 1, event: "fs-change", payload: { paths: [note.path] } }));
    expect(vi.mocked(readTree).mock.calls).toEqual([[first, 2], [first]]);
    expect(folder.tree).toEqual(shallow);

    await act(async () => scan.resolve(full));
    expect(folder.tree[0].children[0].children).toEqual([note]);
    expect(readDirs).toHaveBeenCalledWith([dir], first);
    expect(readTree).toHaveBeenCalledTimes(2);
  });

  it("未読フォルダを展開でき、切り替え前の全体結果は破棄する", async () => {
    const scan = pendingTree();
    const second = "/second";
    const next = [{ ...note, path: `${second}/note.md` }];
    vi.mocked(readTree).mockImplementation(async (root, depth) => {
      if (root === second) return next;
      return depth === 2 ? shallow : scan.promise;
    });
    vi.mocked(readDirs).mockResolvedValue([[note]]);

    await act(() => folder.openFolder(first));
    await act(() => folder.loadDirectory(dir));
    expect(readDirs).toHaveBeenCalledWith([dir], first, 2);
    expect(folder.tree[0].children[0]).toMatchObject({ loaded: true, children: [note] });
    await act(() => folder.openFolder(second));
    await act(async () => scan.resolve(full));
    expect(folder.root).toBe(second);
    expect(folder.tree).toEqual(next);
  });

  it("新しい最上位フォルダの展開中に届いた追加通知を一覧の反映後に処理する", async () => {
    const added: Entry = { name: "new", path: `${first}/new`, is_dir: true, children: [], loaded: false };
    const newFile: Entry = { ...note, path: `${added.path}/${note.name}` };
    const expansion = pendingTree();
    vi.mocked(readTree).mockResolvedValue(full);
    vi.mocked(statPaths).mockImplementation(async (paths) => paths.map((path) => ({ exists: true, is_dir: path === added.path, mtime: 1, size: 1 })));
    vi.mocked(readDirs)
      .mockResolvedValueOnce([[...full, added]])
      .mockImplementationOnce(async () => [await expansion.promise])
      .mockResolvedValueOnce([[newFile]]);

    await act(() => folder.openFolder(first));
    const onChange = vi.mocked(listen).mock.calls[0][1];
    await act(() => onChange({ id: 1, event: "fs-change", payload: { paths: [added.path] } }));
    expect(folder.tree[1]).toBe(added);
    await act(async () => { void folder.loadDirectory(added.path); });
    await act(() => onChange({ id: 2, event: "fs-change", payload: { paths: [newFile.path] } }));
    expect(readDirs).toHaveBeenLastCalledWith([added.path], first, 2);
    expect(readDirs).toHaveBeenCalledTimes(2);

    await act(async () => expansion.resolve([]));
    expect(readDirs).toHaveBeenLastCalledWith([added.path], first);
    expect(folder.tree[1]).toMatchObject({ loaded: true, children: [newFile] });
    expect(readTree).toHaveBeenCalledTimes(2);
  });

  it("13階層目の a と A を別々に展開する", async () => {
    const ancestors = Array.from({ length: 12 }, (_, i) => `${first}/${Array(i + 1).fill("sub").join("/")}`);
    const parent = ancestors[11];
    const folders = ["a", "A"].map((name) => ({
      path: `${parent}/${name}`, name, is_dir: true, children: [], loaded: false,
    }));
    const deepTree = ancestors.reduceRight<Entry[]>((children, path) => [
      { path, name: "sub", is_dir: true, children },
    ], folders);
    const files = ["one.md", "two.md"].map((name, i) => ({
      path: `${folders[i].path}/${name}`, name, is_dir: false, children: [],
    }));
    vi.mocked(readTree).mockResolvedValue(deepTree);
    vi.mocked(readDirs).mockResolvedValueOnce([[files[0]]]).mockResolvedValueOnce([[files[1]]]);
    const deepest = () => ancestors.reduce((entries) => entries[0].children, folder.tree);

    await act(() => folder.openFolder(first));
    await act(() => folder.loadDirectory(folders[0].path));
    expect(deepest()[0].children).toEqual([files[0]]);
    expect(deepest()[1]).toBe(folders[1]);
    await act(() => folder.loadDirectory(folders[1].path));
    expect(deepest().map((e) => e.children)).toEqual([[files[0]], [files[1]]]);
  });
});
