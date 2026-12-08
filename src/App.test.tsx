// @vitest-environment jsdom

import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "./App";
import type { Entry } from "./lib/api";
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
let diskEntries: Entry[];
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
  return new DOMRect();
}

beforeEach(() => {
  vi.clearAllMocks();
  sameFile.mockReset().mockReturnValue(false);
  readDirectories.mockReset();
  diskEntries = entries;
  missingPath = undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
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
    if (command === "take_pending_opens") return [];
    if (command === "read_tree") return diskEntries;
    if (command === "read_dirs") return readDirectories(args);
    if (command === "is_same_file") return sameFile(args);
    if (command === "read_text") {
      if ((args as { path: string }).path === missingPath) throw { code: "not_found" };
      return { text: "本文", encoding: "UTF-8", bom: false, lossy: false, diskStamp: { mtime: 1, size: 6 } };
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
