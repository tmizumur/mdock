// @vitest-environment jsdom

import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import type { Entry, ReadVersionWrite } from "./lib/api";
import { presetLayout } from "./lib/layout";
import { DEFAULT_SETTINGS, SettingsProvider } from "./lib/settings";
import { defaultSession, type Session } from "./lib/tabs";

vi.mock("./components/PreviewPane", () => ({ default: () => null }));

const folder = "/work";
const api = `${folder}/api/README.md`;
const web = `${folder}/web/README.md`;
const outside = "/outside/note.md";
const entries: Entry[] = [api, web].map((path) => {
  const dir = path.slice(0, path.lastIndexOf("/"));
  return {
    name: dir.slice(dir.lastIndexOf("/") + 1), path: dir, is_dir: true,
    children: [{ name: "README.md", path, is_dir: false, children: [] }],
  };
});
const finder = vi.fn();
const clipboard = vi.fn(async () => {});
const sameFile = vi.fn();
const readDirectories = vi.fn();
const readTree = vi.fn();
const statFiles = vi.fn();
const readDocument = vi.fn<(path: string) => Promise<void> | undefined>();
const commitComparison = vi.fn();
const rememberVersion = vi.fn<(path: string, text: string) => ReadVersionWrite>();
const diskWrites = vi.fn();
let diskEntries: Entry[];
let diskText: Map<string, string>;
let diskTimes: Map<string, number>;
let readVersions: Map<string, string>;
let missingPath: string | undefined;
let session: Session;
let host: HTMLDivElement;
let view: Root;

function rect(element: HTMLElement) {
  if (element.matches(".main")) return new DOMRect(0, 0, 1000, 601);
  if (element.matches("#sidebar, .sidebar-explorer")) return new DOMRect(0, 0, 264, 601);
  if (element.matches("#panes")) return new DOMRect(265, 0, 735, 601);
  if (element.matches(".main > .sep")) return new DOMRect(264, 0, 1, 601);
  if (element.matches("#tree")) return new DOMRect(0, 0, 264, 408);
  if (element.matches(".sidebar-explorer > .sep")) return new DOMRect(0, 408, 264, 1);
  if (element.matches("#outline")) return new DOMRect(0, 409, 264, 192);
  if (element.matches(".tree")) return new DOMRect(0, 38, 264, 370);
  if (element.matches(".diff-body")) return new DOMRect(265, 38, 735, 400);
  return new DOMRect();
}

beforeEach(() => {
  vi.clearAllMocks();
  sameFile.mockReset().mockReturnValue(false);
  readDirectories.mockReset();
  statFiles.mockReset();
  readDocument.mockReset();
  commitComparison.mockReset();
  rememberVersion.mockReset().mockImplementation((path, text) => {
    const previous = readVersions.get(path) ?? null;
    readVersions.set(path, text);
    return { previous, status: "stored" };
  });
  diskWrites.mockReset().mockReturnValue({ mtime: 10, size: 0 });
  diskEntries = entries;
  diskText = new Map();
  diskTimes = new Map();
  readVersions = new Map();
  missingPath = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  // jsdom にはレイアウトがないので、実物の分割ハンドルに座標だけ与える。
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return rect(this); });
  for (const [prop, dimension] of [
    ["offsetWidth", "width"], ["clientWidth", "width"], ["offsetHeight", "height"], ["clientHeight", "height"],
    ["offsetTop", "top"], ["offsetLeft", "left"],
  ] as const) {
    vi.spyOn(HTMLElement.prototype, prop, "get").mockImplementation(function (this: HTMLElement) { return rect(this)[dimension]; });
  }
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
  session = defaultSession();
  mockIPC((command, args) => {
    if (command === "load_session") return JSON.stringify(session);
    if (command === "save_session") session = JSON.parse((args as { json: string }).json);
    if (command === "plugin:window|is_focused") return true;
    if (command === "remember_read_version") {
      const { path, text } = args as { path: string; text: string };
      return rememberVersion(path, text);
    }
    if (command === "load_read_version") return readVersions.get((args as { path: string }).path) ?? null;
    if (command === "read_commit_comparison") return commitComparison(args);
    if (command === "write_text") return diskWrites(args);
    if (command === "take_pending_opens") return [];
    if (command === "read_tree") {
      readTree(args);
      return diskEntries;
    }
    if (command === "read_dirs") return readDirectories(args);
    if (command === "stat_paths") return statFiles(args);
    if (command === "is_same_file") return sameFile(args);
    if (command === "read_text") {
      const { path } = args as { path: string };
      const read = () => {
        if (path === missingPath) throw { code: "not_found" };
        const text = diskText.get(path) ?? "本文";
        return { text, encoding: "UTF-8", bom: false, lossy: false, diskStamp: { mtime: diskTimes.get(path) ?? 1, size: text.length } };
      };
      return readDocument(path)?.then(read) ?? read();
    }
    if (command === "plugin:opener|reveal_item_in_dir") finder(args);
  }, { shouldMockEvents: true });
  mockWindows("main");
  host = document.body.appendChild(document.createElement("div"));
  view = createRoot(host);
});

afterEach(async () => {
  await act(() => view.unmount());
  host.remove();
  clearMocks();
  localStorage.clear();
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () => act(async () => view.render(<SettingsProvider initial={{ ...DEFAULT_SETTINGS, autoUpdate: false }}><App /></SettingsProvider>));
const separator = () => host.querySelector<HTMLElement>('.sidebar-explorer [role="separator"]')!;
const size = (panel: string) => Number(host.querySelector<HTMLElement>(`#${panel}`)?.style.flexGrow);
const tab = (path: string) => host.querySelector<HTMLElement>(`.tab[title="${path}"]`)!;
const openMenu = (path: string) => act(() => tab(path).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
const menuItem = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === label)!;
const selectedTreeName = () => host.querySelector(".tree-row.selected .tree-name")?.textContent;
const activateTab = (path: string) => act(() => tab(path).dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
const externalChange = (path: string, text: string) => {
  diskText.set(path, text);
  diskTimes.set(path, (diskTimes.get(path) ?? 1) + 1);
  return act(() => emit("fs-change", { paths: [path], rescan: false }));
};
const namedDiff = async (path: string, label: string) => {
  openMenu(path);
  await act(() => menuItem(label).click());
  await act(() => vi.advanceTimersByTimeAsync(1));
};
const diffTexts = () => ["del", "add"].map((kind) => host.querySelector(`.diff-row .code.${kind}`)?.textContent);

it("起動時は各ペインの選択中のタブだけ読み、背面の読み込み中も選んだタブを優先する", async () => {
  const last = "/last.md";
  const priority = "/priority.md";
  session.layout = presetLayout("cols2", ["p0", "p1"]);
  session.panes = {
    p0: { active: 1, tabs: [outside, api, last].map((path) => ({ path, scroll: 0, mode: "view" })) },
    p1: { active: 0, tabs: [web, priority].map((path) => ({ path, scroll: 0, mode: "view" })) },
  };
  let finishRead!: () => void;
  const slow = new Promise<void>((resolve) => { finishRead = resolve; });
  readDocument.mockImplementation((path) => path === outside ? slow : undefined);
  const reads = () => readDocument.mock.calls.map(([path]) => path);

  await show();
  expect(reads()).toEqual([api, web]);
  expect(tab(api).getAttribute("aria-selected")).toBe("true");
  expect(tab(web).getAttribute("aria-selected")).toBe("true");
  expect(host.querySelectorAll(".tab")).toHaveLength(5);
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(reads()).toEqual([api, web, outside]);
  await act(() => vi.advanceTimersByTimeAsync(120));
  expect(reads()).toHaveLength(3);

  await act(async () => activateTab(priority));
  expect(reads()).toEqual([api, web, outside, priority]);
  expect(tab(priority).getAttribute("aria-selected")).toBe("true");
  await act(async () => finishRead());
  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(reads()).toEqual([api, web, outside, priority, last]);
});

it("復元中の通知が連続してもタブを表示し、次のタブの復元と通常の監視を進める", async () => {
  const next = "/next.md";
  session.panes.p0 = { active: 1, tabs: [outside, api, next].map((path) => ({ path, scroll: 0, mode: "view" })) };
  let finishRead!: () => void;
  readDocument.mockImplementation((path) => path === outside ? new Promise((resolve) => { finishRead = resolve; }) : undefined);

  await show();
  await act(() => vi.advanceTimersByTimeAsync(40));
  await act(async () => activateTab(outside));
  expect(host.querySelector(".placeholder")?.textContent).toBe("読み込み中…");

  await externalChange(outside, "最初の更新");
  await act(async () => finishRead());
  expect(host.querySelector(".placeholder")?.textContent).toBe("読み込み中…");
  await externalChange(outside, "再試行中の更新");
  await act(async () => finishRead());
  expect(host.querySelector(".placeholder")).toBeNull();
  expect(rememberVersion).toHaveBeenCalledWith(outside, "再試行中の更新");
  expect(readDocument.mock.calls.filter(([path]) => path === outside)).toHaveLength(3);

  await act(() => vi.advanceTimersByTimeAsync(40));
  expect(readDocument).toHaveBeenCalledWith(next);
  diskText.set(outside, "通常の監視で取得した本文");
  await act(async () => finishRead());
  expect(rememberVersion).toHaveBeenCalledWith(outside, "通常の監視で取得した本文");
});

it("最上位にファイルが追加されたら、ルートの 1 階層だけ読み直す", async () => {
  session.root = folder;
  await show();
  readTree.mockClear();
  const added: Entry = { path: `${folder}/new.md`, name: "new.md", is_dir: false, children: [] };
  statFiles.mockResolvedValue([{ exists: true, is_dir: false, mtime: 1, size: 20 }]);
  readDirectories.mockResolvedValue([[...entries.map((entry) => ({ ...entry, children: [], loaded: false })), added]]);
  await act(() => emit("fs-change", { paths: [added.path], rescan: false }));

  expect(readDirectories).toHaveBeenCalledExactlyOnceWith({ dirs: [folder], root: folder, maxDepth: 1 });
  expect(readTree).not.toHaveBeenCalled();
  expect([...host.querySelectorAll(".tree-name")].map((entry) => entry.textContent)).toContain(added.name);
  expect(host.querySelectorAll('.tree-name[title="README.md"]')).toHaveLength(2);
});

function dragOutline(deltaY: number) {
  const handle = separator();
  const { top } = handle.getBoundingClientRect();
  act(() => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", pointerId: 1, buttons: 1, clientX: 50, clientY: top }));
    handle.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", pointerId: 1, buttons: 1, clientX: 50, clientY: top + deltaY }));
    handle.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", pointerId: 1, clientX: 50, clientY: top + deltaY }));
  });
}

it("アウトラインの高さをドラッグで変更して復元し、両側の最小高さとダブルクリックでのリセットを保つ", async () => {
  await show();
  expect(separator().getAttribute("aria-orientation")).toBe("horizontal");
  expect(size("outline")).toBeCloseTo(32);
  dragOutline(-120);
  expect(size("outline")).toBeCloseTo(52);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(session.outlineHeight).toBeCloseTo(52);

  await act(() => view.unmount());
  view = createRoot(host);
  await show();
  expect(size("outline")).toBeCloseTo(52);
  dragOutline(-1000);
  expect(size("tree") * 6).toBeCloseTo(100);
  dragOutline(1000);
  expect(size("outline") * 6).toBeCloseTo(72);

  act(() => separator().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 50, clientY: 408 })));
  expect(size("outline")).toBeCloseTo(32);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(session.outlineHeight).toBeCloseTo(32);
});

it("同名のタブを区別し、右クリックした文書のパスやツリーを操作できる", async () => {
  session.root = folder;
  session.panes.p0.tabs = [api, web, outside].map((path) => ({ path, scroll: 0, mode: "view" }));
  await show();

  expect(tab(api).querySelector(".tab-parent")?.textContent).toBe("api");
  expect(tab(web).querySelector(".tab-parent")?.textContent).toBe("web");
  expect(tab(outside).querySelector(".tab-parent")).toBeNull();

  openMenu(web);
  await act(() => menuItem("Finder で表示").click());
  expect(finder).toHaveBeenCalledExactlyOnceWith({ paths: [web] });
  openMenu(web);
  await act(() => menuItem("パスをコピー").click());
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(web);

  act(() => host.querySelector<HTMLButtonElement>('[aria-label="フォルダをすべて閉じる"]')!.click());
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="サイドバーを切り替え"]')!.click());
  expect(size("sidebar")).toBe(0);
  openMenu(web);
  act(() => menuItem("ツリーで表示").click());
  expect(size("sidebar")).toBeGreaterThan(0);
  expect([...host.querySelectorAll(".tree-name")].map((item) => item.textContent)).toEqual(["api", "web", "README.md"]);
  expect(selectedTreeName()).toBe("README.md");
  expect(tab(api).getAttribute("aria-selected")).toBe("true");

  openMenu(outside);
  expect(menuItem("ツリーで表示").disabled).toBe(true);
  expect(menuItem("右側のタブを閉じる").disabled).toBe(true);
  openMenu(api);
  await act(() => menuItem("右側のタブを閉じる").click());
  expect(host.querySelectorAll(".tab")).toHaveLength(1);
  expect(tab(api).querySelector(".tab-parent")).toBeNull();
  expect(sameFile).not.toHaveBeenCalled();
});

it.each([true, false])("表記の違うタブは同じファイルと確認できたときだけツリーの行を選べる（%s）", async (same) => {
  const alias = "/WORK/WEB/readme.md";
  sameFile.mockReturnValue(same);
  session.root = folder;
  session.panes.p0.tabs = [api, alias].map((path) => ({ path, scroll: 0, mode: "view" }));
  await show();
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="フォルダをすべて閉じる"]')!.click());

  await act(async () => openMenu(alias));
  expect(sameFile).toHaveBeenCalledExactlyOnceWith({ left: alias, right: web });
  expect(menuItem("ツリーで表示").disabled).toBe(!same);
  await act(() => menuItem("ツリーで表示").click());

  expect([...host.querySelectorAll(".tree-name")].map((item) => item.textContent)).toEqual(same ? ["api", "web", "README.md"] : ["api", "web"]);
  expect(selectedTreeName()).toBe(same ? "README.md" : undefined);
  expect(tab(api).getAttribute("aria-selected")).toBe("true");
});

it.each(["Finder で表示", "パスをコピー", "ツリーで表示"])("メニューを開いた後に監視で改名されても、新しいパスで「%s」を実行する", async (action) => {
  session.root = folder;
  session.panes.p0.tabs = [api, outside].map((path) => ({ path, scroll: 0, mode: "view" }));
  await show();
  await act(() => vi.advanceTimersByTimeAsync(40));
  const id = tab(outside).dataset.tabId;
  openMenu(outside);
  expect(menuItem("ツリーで表示").disabled).toBe(true);

  const renamed = { ...entries[1].children[0], path: `${folder}/web/renamed.md`, name: "renamed.md" };
  missingPath = outside;
  diskEntries = [entries[0], { ...entries[1], children: [renamed] }];
  await act(() => emit("fs-change", { paths: [outside, renamed.path], rescan: false }));
  expect(tab(renamed.path).dataset.tabId).toBe(id);
  expect(menuItem("ツリーで表示").disabled).toBe(false);
  await act(() => menuItem(action).click());

  if (action === "Finder で表示") expect(finder).toHaveBeenCalledExactlyOnceWith({ paths: [renamed.path] });
  else if (action === "パスをコピー") expect(clipboard).toHaveBeenCalledExactlyOnceWith(renamed.path);
  else expect(selectedTreeName()).toBe(renamed.name);
});

it.each([true, false])("復元中のファイルが移動したら下書きとスクロール位置を引き継ぐ（旧パスの応答が先: %s）", async (oldFirst) => {
  const moved = "/outside/moved.md";
  const draft = { path: outside, mode: "view", scroll: 180, draft: "作業中の下書き", draftBase: "元の本文" } as const;
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }, draft];
  diskText.set(moved, draft.draftBase);
  diskTimes.set(moved, 7);
  await show();

  let finishOld!: () => void;
  let finishMoved!: () => void;
  readDocument.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }));
  readDocument.mockImplementation((path) => path === moved ? new Promise((resolve) => { finishMoved = resolve; }) : undefined);
  await act(() => vi.advanceTimersByTimeAsync(40));
  const id = tab(outside).dataset.tabId;
  await act(async () => activateTab(outside));
  missingPath = outside;
  await act(() => emit("fs-change", { paths: [outside, moved], rescan: false }));

  if (oldFirst) {
    await act(async () => finishOld());
    expect(host.querySelector(".placeholder")?.textContent).toBe("読み込み中…");
  }
  await act(async () => finishMoved());
  expect(tab(moved).dataset.tabId).toBe(id);
  expect(tab(outside)).toBeNull();
  expect(host.querySelector(".placeholder, .file-notice")).toBeNull();
  if (!oldFirst) await act(async () => finishOld());
  expect(readDocument.mock.calls.filter(([path]) => path === outside)).toHaveLength(2);

  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(session.panes.p0.tabs[1]).toMatchObject({ ...draft, path: moved });
  await act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true })));
  expect(diskWrites).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    path: moved, content: draft.draft, expected: { mtime: 7, size: draft.draftBase.length },
  }));
});

it("展開済みのフォルダの読み込みに失敗しても、同じタブからツリーで表示し直せる", async () => {
  const sub: Entry = { name: "sub", path: `${folder}/web/sub`, is_dir: true, children: [], loaded: false };
  const doc = { ...entries[1].children[0], name: "deep.md", path: `${sub.path}/deep.md` };
  diskEntries = [entries[0], { ...entries[1], children: [sub] }];
  readDirectories.mockRejectedValueOnce("読み込みエラー").mockResolvedValueOnce([[doc]]);
  session.root = folder;
  session.panes.p0.tabs = [api, doc.path].map((path) => ({ path, scroll: 0, mode: "view" }));
  await show();

  openMenu(doc.path);
  await act(() => menuItem("ツリーで表示").click());
  expect(readDirectories).toHaveBeenCalledExactlyOnceWith({ dirs: [sub.path], root: folder, maxDepth: 2 });
  expect(host.querySelector('[title="sub"]')?.closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector(".error")?.textContent).toContain("フォルダを読み込めませんでした");
  expect(selectedTreeName()).toBeUndefined();

  openMenu(doc.path);
  await act(() => menuItem("ツリーで表示").click());
  expect(readDirectories).toHaveBeenCalledTimes(2);
  expect(selectedTreeName()).toBe(doc.name);
});

it.each(["成功", "失敗", "例外"])("パスをコピーする代替処理の結果を反映し、入力欄を片付ける（%s）", async (result) => {
  clipboard.mockRejectedValueOnce(new Error("書き込み権限がありません"));
  const execCommand = vi.fn(() => {
    if (result === "例外") throw new Error("コピー処理の例外");
    return result === "成功";
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  try {
    session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
    await show();
    openMenu(api);
    await act(() => menuItem("パスをコピー").click());
    expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
    expect(document.querySelector("textarea")).toBeNull();
    expect(host.querySelector(".error")?.textContent).toBe(result === "成功" ? undefined : "パスをコピーできませんでした。");
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it("前回読んだ版を保ったまま閲覧中の変更を比較し、再起動後も前回の版を使う", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  diskText.set(api, "最初に読んだ内容");
  await show();
  expect(readVersions.get(api)).toBe("最初に読んだ内容");

  await externalChange(api, "途中の内容");
  await externalChange(api, "最後に読んだ内容");
  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["最初に読んだ内容", "最後に読んだ内容"]);
  expect(host.querySelector(".diff-file.del")?.textContent).toBe("前回読んだ版");
  expect(readVersions.get(api)).toBe("最後に読んだ内容");
  activateTab(api);
  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["最初に読んだ内容", "最後に読んだ内容"]);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(session.panes.p0.tabs).toHaveLength(1);
  expect(session.panes.p0.active).toBe(0);

  await act(() => view.unmount());
  view = createRoot(host);
  diskText.set(api, "再起動後の内容");
  await show();
  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["最後に読んだ内容", "再起動後の内容"]);
});

it("裏のタブの変更は開き直すまで読んだ版に含めない", async () => {
  session.panes.p0.tabs = [api, web].map((path) => ({ path, scroll: 0, mode: "view" }));
  diskText.set(api, "前に読んだ内容");
  await show();
  activateTab(web);
  await externalChange(api, "未読の途中の変更");
  await externalChange(api, "未読の最後の変更");
  expect(readVersions.get(api)).toBe("前に読んだ内容");

  activateTab(api);
  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["前に読んだ内容", "未読の最後の変更"]);
});

it("履歴のない初回閲覧では現在の本文を比較元にせず、外部更新後は実際に読んだ版を使う", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  diskText.set(api, "最初に読んだ内容");
  await show();

  await namedDiff(api, "前回読んだ版との差分");
  expect(host.querySelector(".error")?.textContent).toBe("前回読んだ版がありません。");
  expect(host.querySelector(".diff")).toBeNull();

  await externalChange(api, "新しい内容");
  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["最初に読んだ内容", "新しい内容"]);
});

it("文字数が少なくても UTF-8 で上限を超える文書は、履歴がなければ容量超過を表示する", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  diskText.set(api, "あ".repeat(400_000));
  await show();

  await namedDiff(api, "前回読んだ版との差分");
  expect(rememberVersion).not.toHaveBeenCalled();
  expect(host.querySelector(".error")?.textContent).toContain("上限は UTF-8 で 1 MiB");
  expect(host.querySelector(".diff")).toBeNull();
});

it.each(["書き込み失敗の応答", "書き込みコマンドの例外"])("%sを表示し、開き直しても現在の本文を比較元にしない", async (failure) => {
  session.panes.p0.tabs = [api, web].map((path) => ({ path, scroll: 0, mode: "view" }));
  if (failure === "書き込み失敗の応答") {
    rememberVersion.mockReturnValueOnce({ previous: null, status: "write_failed" });
  } else {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    rememberVersion.mockImplementationOnce(() => { throw new Error("書き込み失敗"); });
  }
  await show();

  for (let i = 0; i < 2; i++) {
    await namedDiff(api, "前回読んだ版との差分");
    expect(host.querySelector(".error")?.textContent).toBe("前回読んだ版を記録できませんでした。");
    expect(host.querySelector(".diff")).toBeNull();
    activateTab(web);
    activateTab(api);
  }
});

it("履歴の書き込みに失敗しても、読み込めた過去の版とは比較できる", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  rememberVersion.mockReturnValueOnce({ previous: "保存してあった版", status: "write_failed" });
  await show();

  await namedDiff(api, "前回読んだ版との差分");
  expect(diffTexts()).toEqual(["保存してあった版", "本文"]);
});

it("破損した閲覧履歴の退避と再作成を通知する", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  const notice = "前回読んだ版の履歴が壊れています。 元の履歴を read-versions.corrupt.json に退避しました。 履歴を作り直しました。";
  rememberVersion.mockReturnValueOnce({ previous: null, status: "stored", notice });
  await show();

  expect(host.querySelector(".error")?.textContent).toBe(notice);
  await namedDiff(api, "前回読んだ版との差分");
  expect(host.querySelector(".error")?.textContent).toBe(notice);
  expect(host.querySelector(".diff")).toBeNull();
});

it("外部変更のバーから下書きと外部の本文を比較し、その間の更新でも比較を保つ", async () => {
  session.panes.p0.tabs = [{
    path: api, scroll: 0, mode: "view", draft: "自分の下書き", draftBase: "保存済み",
  }];
  diskText.set(api, "保存済み");
  await show();
  await externalChange(api, "外部の本文");
  const notice = () => host.querySelector(".file-notice");
  const compare = [...notice()!.querySelectorAll("button")].find((button) => button.textContent === "違いを見る")!;
  await act(() => compare.click());
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(diffTexts()).toEqual(["自分の下書き", "外部の本文"]);
  expect(host.querySelector(".diff-file.del")?.textContent).toBe("自分の編集");
  expect(host.querySelector(".diff-file.add")?.textContent).toBe("外部の変更");
  expect(readVersions.has(api)).toBe(false);

  await externalChange(api, "その後の外部変更");
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(diffTexts()).toEqual(["自分の下書き", "外部の本文"]);
  activateTab(api);
  expect(notice()?.textContent).toContain("外部で変更されました");
  expect(tab(api).querySelector('.tab-dirty')).not.toBeNull();
});

it("外部の版が変わったら再比較を促し、比較し直した版を基準に保存する", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view", draft: "自分の下書き", draftBase: "保存済み" }];
  diskText.set(api, "保存済み");
  await show();
  const clickNotice = (label: string) => act(() => [...host.querySelectorAll<HTMLButtonElement>(".file-notice button")]
    .find((button) => button.textContent === label)!.click());
  const save = () => act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, cancelable: true })));
  await externalChange(api, "外部の版 A");
  await clickNotice("違いを見る");
  // 同じ本文が書き直されたときも、比較時の diskStamp で判定する。
  await externalChange(api, "外部の版 A");
  await act(() => host.querySelector<HTMLButtonElement>(".tab.on .tab-close")!.click());
  await clickNotice("自分の変更を保持");
  expect(host.querySelector(".error")?.textContent).toContain("「違いを見る」で最新の内容を確認してください");

  await externalChange(api, "外部の版 B");
  await clickNotice("再読み込み");
  await save();
  expect(host.querySelector(".file-notice")?.textContent).toContain("外部で変更されました");
  expect(diskWrites).not.toHaveBeenCalled();

  await clickNotice("違いを見る");
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(diffTexts()).toEqual(["自分の下書き", "外部の版 B"]);
  activateTab(api);
  await clickNotice("自分の変更を保持");
  expect(host.querySelector(".file-notice")).toBeNull();
  await save();
  expect(diskWrites).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    path: api, content: "自分の下書き", expected: { mtime: diskTimes.get(api), size: "外部の版 B".length },
  }));
});

it("コミットとの差分はクリックしたファイルのコミットとディスク上の本文を並べる", async () => {
  session.panes.p0.tabs = [
    { path: api, scroll: 0, mode: "view" },
    { path: web, scroll: 0, mode: "view", draft: "自分の下書き", draftBase: "保存済み" },
  ];
  diskText.set(web, "保存済み");
  commitComparison.mockImplementation(({ path }: { path: string }) => ({ committed: "コミットの本文", current: diskText.get(path) }));
  await show();

  diskText.set(web, "ディスクの現在の本文");
  await namedDiff(web, "コミットとの差分");
  expect(commitComparison).toHaveBeenCalledExactlyOnceWith({ path: web, force: false });
  expect(diffTexts()).toEqual(["コミットの本文", "ディスクの現在の本文"]);
  expect(host.querySelector(".diff-file.del")?.textContent).toBe("最後のコミット");
  expect(host.querySelector(".diff-file.add")?.textContent).toBe("現在のファイル");
});

it("Git が正規化した内容が同じならコミットとの差分なしと表示する", async () => {
  session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
  diskText.set(api, "本文\r\n次の行\r\n");
  commitComparison.mockReturnValue({ committed: "本文\n次の行\n", current: "本文\n次の行\n" });
  await show();

  await namedDiff(api, "コミットとの差分");
  expect(host.querySelector(".diff-stat")?.textContent).toContain("差分はありません");
});

it.each(["このフォルダは Git で管理されていません。", "最後のコミットにこのファイルがありません。"])(
  "コミットと比較できない理由を表示する（%s）", async (message) => {
    session.panes.p0.tabs = [{ path: api, scroll: 0, mode: "view" }];
    commitComparison.mockRejectedValue(message);
    await show();

    await namedDiff(api, "コミットとの差分");
    expect(host.querySelector(".error")?.textContent).toBe(message);
    expect(host.querySelector(".diff")).toBeNull();
  },
);
