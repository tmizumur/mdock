// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LONG_MARKDOWN_MIN, type MarkdownRequest } from "../lib/markdownWorker";
import type { DocTab } from "../lib/tabs";
import Pane from "./Pane";

vi.mock("./PreviewPane", () => ({ default: () => null }));
vi.mock("./Editor", () => ({ default: () => null }));

const modes = [
  ["view", "表示（⌘E で編集と切り替え）"],
  ["edit", "編集（⌘E）"],
  ["split", "編集とプレビューを並べて"],
] as const;

const noop = () => {};
const paneProps = {
  idx: "pane",
  tabParents: new Map<string, string>(),
  active: true,
  rootDir: null,
  printTarget: false,
  scrollOf: () => 0,
  onOutline: noop,
  onScroll: noop,
  onDiffExpand: noop,
  onPreviewScroll: noop,
  onFocus: noop,
  onActivateTab: noop,
  onCloseTab: noop,
  onPinTab: noop,
  onTabMenu: noop,
  onChange: noop,
  onMode: noop,
  onSave: noop,
  onRetryRead: noop,
  onCompareExternal: noop,
  onReloadExternal: noop,
  onKeepMine: noop,
  onOpenLink: noop,
  onPrint: noop,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each(modes)("%s のとき、現在の表示モードを示し、別のモードを選べる", async (mode) => {
  const onMode = vi.fn();
  const tab: DocTab = { id: "doc", kind: "doc", path: "/work/test.md", content: "", saved: "", mode };

  await act(async () => root.render(
    <Pane {...paneProps} pane={{ tabs: [tab], active: 0 }} onMode={onMode} />,
  ));

  const buttons = host.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="表示モード"] button');
  expect(buttons).toHaveLength(3);
  modes.forEach(([buttonMode, label], i) => {
    const button = buttons[i];
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.title).toBe(label);
    expect(button.getAttribute("aria-pressed")).toBe(String(buttonMode === mode));

    act(() => button.click());
    if (buttonMode === mode) expect(onMode).not.toHaveBeenCalled();
    else expect(onMode).toHaveBeenCalledExactlyOnceWith(buttonMode);
    onMode.mockClear();
  });
});

it.each(["エラー", "タイムアウト"])("編集用の Worker が%sになっても、同じペインの別タブでは Worker を使う", async (failure) => {
  const workers: TestWorker[] = [];
  class TestWorker {
    onerror?: () => void;
    postMessage = vi.fn<(request: MarkdownRequest) => void>();
    terminate = vi.fn();
    constructor() { workers.push(this); }
  }
  vi.stubGlobal("Worker", TestWorker);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const tabs: DocTab[] = ["first", "second"].map((id) => {
    const content = `# ${id}\n\n${"文".repeat(LONG_MARKDOWN_MIN)}`;
    return { id, kind: "doc", path: `/${id}.md`, content, saved: content, mode: "edit" };
  });
  const show = (active: number) => act(async () => root.render(<Pane {...paneProps} pane={{ tabs, active }} />));

  try {
    await show(0);
    const pane = host.querySelector(".pane");
    expect(workers[0].postMessage).toHaveBeenCalledOnce();
    if (failure === "エラー") act(() => workers[0].onerror?.());
    else await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(workers[0].terminate).toHaveBeenCalledOnce();

    await show(1);
    expect(host.querySelector(".pane")).toBe(pane);
    expect(workers).toHaveLength(2);
    expect(workers[1].postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, job: { kind: "headings", source: tabs[1].content } });
    await show(0);
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
