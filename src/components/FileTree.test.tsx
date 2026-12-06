// @vitest-environment jsdom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Entry } from "../lib/api";
import FileTree, { type FileTreeHandle } from "./FileTree";

const { scrollToIndex, renderedCount } = vi.hoisted(() => ({ scrollToIndex: vi.fn(), renderedCount: { current: Infinity } }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string }) => ({
    scrollToIndex,
    getTotalSize: () => count * 28,
    getVirtualItems: () => Array.from({ length: Math.min(count, renderedCount.current) }, (_, index) => ({ index, key: getItemKey(index), start: index * 28 })),
  }),
}));

const a: Entry = { name: "a.md", path: "/w/docs/a.md", is_dir: false, children: [] };
const b: Entry = { ...a, name: "b.md", path: "/w/docs/b.md" };
const folder: Entry = { name: "docs", path: "/w/docs", is_dir: true, children: [a, b] };
const entries = [folder];
const onOpen = vi.fn();
const onLoadDirectory = vi.fn();
const noop = () => {};

describe("ファイルツリーの選択同期", () => {
  let host: HTMLDivElement;
  let view: Root;

  function show(activePath?: string, tree = entries, ref?: React.Ref<FileTreeHandle>) {
    act(() => view.render(<FileTree ref={ref} root="/w" entries={tree} activePath={activePath} openPaths={[]}
      onOpen={onOpen} onLoadDirectory={onLoadDirectory} onChanged={noop} onRenamed={noop} onError={noop} git={{ get: () => undefined }} />));
  }

  const tree = () => host.querySelector<HTMLElement>('[role="tree"]')!;
  const selected = () => host.querySelector('[aria-selected="true"]')?.textContent;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    host = document.body.appendChild(document.createElement("div"));
    view = createRoot(host);
  });

  afterEach(() => {
    act(() => view.unmount());
    host.remove();
    renderedCount.current = Infinity;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("展開済みのフォルダでもファイルが切り替わると選択行へスクロールする", () => {
    show(a.path);
    scrollToIndex.mockClear();
    show(b.path);

    expect(selected()).toBe(b.name);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(2, { align: "auto" });
  });

  it("選択行がまだないときはフォルダの読み込み後にスクロールする", () => {
    show(b.path, [{ ...folder, children: [], loaded: false }]);
    expect(onLoadDirectory).toHaveBeenCalledWith(folder.path);
    expect(scrollToIndex).not.toHaveBeenCalled();

    show(b.path);
    expect(selected()).toBe(b.name);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(2, { align: "auto" });
  });

  it("深い文書の親が複数回に分かれて読み込まれても選択行まで展開する", () => {
    const sub = { ...folder, name: "sub", path: folder.path + "/sub", children: [], loaded: false };
    const doc = { ...a, path: sub.path + "/a.md" };
    show(doc.path, [{ ...folder, children: [], loaded: false }]);
    expect(onLoadDirectory).toHaveBeenCalledWith(folder.path);

    show(doc.path, [{ ...folder, children: [sub] }]);
    expect(onLoadDirectory).toHaveBeenCalledWith(sub.path);
    show(doc.path, [{ ...folder, children: [{ ...sub, loaded: true, children: [doc] }] }]);
    expect(selected()).toBe(doc.name);
  });

  it("ツリーで表示すると非アクティブなタブも展開し、読み込み後にスクロールする", () => {
    const ref = createRef<FileTreeHandle>();
    const sub = { ...folder, name: "sub", path: `${folder.path}/sub`, children: [], loaded: false };
    const doc = { ...b, path: `${sub.path}/b.md` };
    show(a.path, [{ ...folder, children: [a, sub] }], ref);
    tree().focus();
    scrollToIndex.mockClear();

    act(() => ref.current!.revealPath(doc.path));
    expect(onLoadDirectory).toHaveBeenCalledWith(sub.path);
    expect(scrollToIndex).not.toHaveBeenCalled();

    show(a.path, [{ ...folder, children: [a, { ...sub, loaded: true, children: [doc] }] }], ref);
    expect(selected()).toBe(doc.name);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith(3, { align: "auto" });
    expect(onOpen).not.toHaveBeenCalled();

    act(() => ref.current!.revealPath(doc.path));
    expect(scrollToIndex).toHaveBeenCalledTimes(2);
  });

  it.each(["click", "contextmenu", "ArrowDown"])("読み込み中に別のフォルダを選ぶと表示要求を取り消す（%s）", (action) => {
    const ref = createRef<FileTreeHandle>();
    const other = { ...folder, name: "other", path: "/w/other", children: [] };
    const sub = { ...folder, name: "sub", path: `${folder.path}/sub`, children: [], loaded: false };
    const doc = { ...b, path: `${sub.path}/b.md` };
    show(a.path, [other, { ...folder, children: [a, sub] }], ref);
    act(() => ref.current!.revealPath(doc.path));
    expect(onLoadDirectory).toHaveBeenCalledWith(sub.path);

    act(() => {
      if (action === "ArrowDown") tree().dispatchEvent(new KeyboardEvent("keydown", { key: action, bubbles: true }));
      else tree().querySelector('[role="treeitem"]')!.dispatchEvent(new MouseEvent(action, { bubbles: true, cancelable: true }));
    });
    expect(selected()).toBe(other.name);
    scrollToIndex.mockClear();

    show(a.path, [other, { ...folder, children: [a, { ...sub, loaded: true, children: [doc] }] }], ref);
    expect(selected()).toBe(other.name);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it("ツリーにフォーカスがあれば選択だけを合わせ、⌘Enter だけが隣のペインに開く", () => {
    show(a.path);
    tree().focus();
    scrollToIndex.mockClear();
    show(b.path);

    expect(selected()).toBe(b.name);
    expect(scrollToIndex).not.toHaveBeenCalled();
    act(() => {
      tree().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      tree().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    });
    expect(onOpen.mock.calls).toEqual([[b.path, false, false], [b.path, true, false]]);
  });

  it("ファイルのダブルクリックは 1 回目で開き、2 回目で固定する", () => {
    show(a.path);
    const row = tree().querySelector('[aria-selected="true"]')!;
    act(() => {
      row.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
      row.dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    });
    expect(onOpen.mock.calls).toEqual([[a.path, false, false], [a.path, false, false, "pin"]]);
  });

  it("自動調整は画面外の行も測り、閉じたフォルダの中身は含めない", () => {
    const measureText = vi.fn((s: string) => ({ width: s.length * 10 }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ measureText } as unknown as CanvasRenderingContext2D);
    const ref = createRef<FileTreeHandle>();
    const long = { ...a, name: "long-file-name.md", path: "/w/docs/long-file-name.md" };
    const closed = { ...folder, name: "closed", path: "/w/docs/closed", children: [{ ...b, name: "hidden" }] };
    renderedCount.current = 1;
    show(undefined, [{ ...folder, children: [long, closed] }], ref);

    expect(tree().querySelector(".tree-name")?.getAttribute("title")).toBe(folder.name);
    expect(tree().textContent).toBe(folder.name);
    expect(ref.current?.measureWidth()).toBe(long.name.length * 10 + 79);
    expect(measureText).not.toHaveBeenCalledWith("hidden");
  });
});
