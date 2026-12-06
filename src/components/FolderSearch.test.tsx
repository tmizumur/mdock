// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cancelFolderSearch, searchFolder } from "../lib/folderSearch";
import { FILES_CHANGED } from "../lib/liveReload";
import FolderSearch from "./FolderSearch";

vi.mock("../lib/folderSearch", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/folderSearch")>(),
  cancelFolderSearch: vi.fn(),
  searchFolder: vi.fn(),
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onOpen = vi.fn();
const onClose = vi.fn();
const lookup = vi.mocked(searchFolder);
const input = () => host.querySelector("input")!;
const rows = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".folder-search-match"));
const type = (value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (key: string) => act(() => {
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
const filesChanged = (paths: string[], rescan = false) => {
  window.dispatchEvent(new CustomEvent(FILES_CHANGED, { detail: { paths, rescan } }));
};
const results = {
  count: 2,
  truncated: true,
  files: [{
    path: "/work/docs/a.md",
    relativePath: "docs/a.md",
    matches: [
      { line: 0, text: "😀一致", start: 2, end: 4, column: 2, length: 2 },
      { line: 4, text: "一致", start: 0, end: 2, column: 0, length: 2 },
    ],
  }],
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  lookup.mockReset().mockResolvedValue(results);
  vi.mocked(cancelFolderSearch).mockReset().mockResolvedValue(undefined);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(<FolderSearch root="/work" onClose={onClose} onOpen={onOpen} />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  onOpen.mockClear();
  onClose.mockClear();
});

it("入力を待って検索し、結果をキーボードで移動しながら開ける", async () => {
  expect(document.activeElement).toBe(input());
  type("一致");
  expect(lookup).not.toHaveBeenCalled();
  await flush();
  expect(lookup).toHaveBeenCalledWith("/work", "一致", false, false, undefined);
  expect(host.querySelectorAll(".folder-search-file")).toHaveLength(1);
  expect(host.textContent).toContain("最初の 5000 件を表示");
  expect(rows()[0].querySelector("mark")?.textContent).toBe("一致");

  key("ArrowDown");
  expect(document.activeElement).toBe(rows()[0]);
  key("ArrowDown");
  expect(document.activeElement).toBe(rows()[1]);
  act(() => rows()[1].dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })));
  expect(onOpen).toHaveBeenCalledWith("/work/docs/a.md", {
    line: 4, column: 0, length: 2, query: "一致", matchText: "一致",
  }, true);
  key("ArrowUp");
  key("ArrowUp");
  expect(document.activeElement).toBe(input());
  act(() => host.querySelector<HTMLButtonElement>(".folder-search-file")!.click());
  expect(rows()).toHaveLength(0);
});

it("Enter ですぐ検索し、以前の結果より最新のエラーを優先する", async () => {
  let resolveOld!: (value: typeof results) => void;
  lookup.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
  type("一致");
  key("Enter");
  expect(lookup).toHaveBeenCalledTimes(1);

  lookup.mockRejectedValueOnce("正規表現が正しくありません。");
  type("[");
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="正規表現"]')!.click());
  await flush();
  expect(lookup).toHaveBeenLastCalledWith("/work", "[", false, true, undefined);
  await act(async () => { resolveOld(results); });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("正規表現が正しくありません。");
  expect(rows()).toHaveLength(0);
});

it("入力を空にしたときとパネルを閉じたときに走査を取り消す", async () => {
  lookup.mockReturnValue(new Promise(() => {}));
  type("一致");
  key("Enter");
  type("");
  expect(cancelFolderSearch).toHaveBeenCalledTimes(1);
  await flush();
  expect(lookup).toHaveBeenCalledTimes(1);

  type("再検索");
  key("Enter");
  expect(lookup).toHaveBeenCalledTimes(2);
  act(() => root.render(null));
  expect(cancelFolderSearch).toHaveBeenCalledTimes(2);
});

it("変更されたファイルだけを読み直し、新しい行番号で開く", async () => {
  const [file] = results.files;
  const unchanged = { ...file, path: "/work/b.md", relativePath: "b.md" };
  lookup.mockResolvedValueOnce({ files: [unchanged, file], count: 4, truncated: false });
  type("一致");
  await flush();
  const first = rows()[0];

  let finish!: (update: typeof results) => void;
  lookup.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  act(() => filesChanged([file.path, "/another/a.md"]));
  expect(lookup).toHaveBeenLastCalledWith("/work", "一致", false, false, [file.path]);
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toBe(first);

  await act(async () => finish({ files: [{ ...file, matches: [{ ...file.matches[1], line: 8 }] }], count: 1, truncated: false }));
  expect(rows()).toHaveLength(3);
  act(() => rows()[2].click());
  expect(onOpen).toHaveBeenCalledWith(file.path, { line: 8, column: 0, length: 2, query: "一致", matchText: "一致" }, false);
  expect(host.textContent).toContain("2 ファイル、3 件の一致");

  lookup.mockResolvedValueOnce({ files: [], count: 0, truncated: false });
  await act(async () => filesChanged([file.path]));
  expect(rows()).toHaveLength(2);
  expect(host.textContent).toContain("1 ファイル、2 件の一致");
});

it("検索中に同じファイルが変わったら、途中の古い結果を隠して読み直す", async () => {
  const [file] = results.files;
  let finishFirst!: (update: typeof results) => void;
  let finishNext!: (update: typeof results) => void;
  lookup.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }));
  lookup.mockReturnValueOnce(new Promise((resolve) => { finishNext = resolve; }));
  type("一致");
  await flush();
  act(() => filesChanged([file.path]));
  expect(lookup).toHaveBeenCalledTimes(1);

  await act(async () => finishFirst({ ...results, truncated: false }));
  expect(lookup).toHaveBeenLastCalledWith("/work", "一致", false, false, [file.path]);
  expect(rows()).toHaveLength(0);

  await act(async () => finishNext({ files: [{ ...file, matches: [{ ...file.matches[1], line: 12 }] }], count: 1, truncated: false }));
  act(() => rows()[0].click());
  expect(onOpen.mock.calls[0]?.[1].line).toBe(12);
});

it("再走査の通知では結果を全体から取り直す", async () => {
  type("一致");
  await flush();
  lookup.mockResolvedValueOnce({ files: [], count: 0, truncated: false });
  await act(async () => filesChanged([], true));
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup).toHaveBeenLastCalledWith("/work", "一致", false, false, undefined);
  expect(rows()).toHaveLength(0);
});

it("親の除外ルールの更新通知で結果を除外し、ルールが消えたら戻す", async () => {
  type("一致");
  await flush();
  expect(rows()).toHaveLength(2);

  lookup.mockResolvedValueOnce({ files: [], count: 0, truncated: false });
  await act(async () => filesChanged(["/work"]));
  expect(lookup).toHaveBeenLastCalledWith("/work", "一致", false, false, undefined);
  expect(rows()).toHaveLength(0);

  await act(async () => filesChanged(["/work"]));
  expect(rows()).toHaveLength(2);
});
