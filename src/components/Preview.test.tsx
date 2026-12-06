// @vitest-environment jsdom

import { clearMocks, mockConvertFileSrc } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILES_CHANGED } from "../lib/liveReload";
import { CHANGE_HIGHLIGHT_MS } from "../lib/previewChanges";
import { type DocTab, markExternalUpdate } from "../lib/tabs";
import Preview from "./Preview";
import PreviewPane from "./PreviewPane";

describe("Markdown プレビュー", () => {
  let host: HTMLDivElement;
  let root: Root;
  const scrollIntoView = vi.fn();
  const scroller = { current: null };
  const onOpenLink = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    scrollIntoView.mockClear();
    vi.unstubAllGlobals();
    clearMocks();
  });

  function show(content: string, anchor?: { id: string; nonce: number }, key = "preview") {
    act(() => root.render(
      <Preview key={key} id="preview" path="/workspace/note.md" content={content} anchor={anchor}
        scroller={scroller} onOpenLink={onOpenLink} immediate />,
    ));
  }

  it("見出しの描画を待ち、同じ nonce ではライブ反映後もスクロールしない", () => {
    const anchor = { id: "setup-install", nonce: 1 };
    show("", anchor);
    expect(scrollIntoView).not.toHaveBeenCalled();

    show("# Setup: Install", anchor);
    expect(scrollIntoView.mock.contexts).toEqual([host.querySelector("h1")]);

    show("# Setup: Install\n\n追記", { ...anchor });
    show("# Setup: Install\n\n再表示", anchor, "別のプレビュー");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    show("# Setup: Install", { ...anchor, nonce: 2 }, "別のプレビュー");
    expect(scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("GitHub 形式と旧形式のリンク、脚注の往復リンクで移動できる", () => {
    show([
      "[GitHub](#日本語の-見出し) [旧形式](#c%2B%2B-%26-rust) 脚注[^1]",
      "# 日本語の 見出し", "# C++ & Rust", "[^1]: 脚注の本文",
    ].join("\n\n"));

    for (const link of host.querySelectorAll<HTMLAnchorElement>("a")) act(() => link.click());

    expect(scrollIntoView.mock.contexts.map((target) => (target as HTMLElement).id))
      .toEqual(["日本語の-見出し", "c--rust", "fn1", "fnref1"]);
    expect(onOpenLink).not.toHaveBeenCalled();
  });

  it("同じプレビューを保ったまま履歴のスクロール位置へ移動する", () => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    const tab: DocTab = { id: "note", kind: "doc", path: "/workspace/note.md", content: "# Note", saved: "# Note", mode: "view" };
    const noop = () => {};
    const showPane = (current: DocTab, key = current.id) => act(() => root.render(
      <PreviewPane key={key} id="preview" tab={current} initialScroll={0} onScroll={noop}
        find={{ open: false, query: "", index: 0, focus: 0 }} setFind={noop} onOutline={noop} onOpenLink={onOpenLink} />,
    ));

    showPane(tab);
    const body = host.querySelector<HTMLDivElement>(".pane-body")!;
    body.scrollTop = 180;
    showPane({ ...tab, scrollTo: { top: 0, nonce: 1 } });
    expect(host.querySelector(".pane-body")).toBe(body);
    expect(body.scrollTop).toBe(0);

    const restored = { ...tab, scrollTo: { top: 180, nonce: 2 } };
    showPane(restored);
    expect(body.scrollTop).toBe(180);
    showPane(restored, "remount");
    expect(host.querySelector<HTMLDivElement>(".pane-body")?.scrollTop).toBe(0);
  });

  it("変更されたローカル画像だけを更新し、Markdown の再描画後も新しい URL を使う", () => {
    mockConvertFileSrc("macos");
    const content = [
      "![猫](images/猫%20photo.png)", "![外部](https://example.com/image.png)",
      '<img alt="生 HTML" src="images/other.png">',
    ].join("\n\n");
    const src = (alt: string) => host.querySelector(`img[alt="${alt}"]`)?.getAttribute("src");
    const change = (...paths: string[]) => window.dispatchEvent(new CustomEvent(FILES_CHANGED, {
      detail: { paths, rescan: false },
    }));

    show(content);
    const original = src("猫");
    const other = src("生 HTML");
    change("/workspace/images/unused.png");
    expect(src("猫")).toBe(original);
    change("/workspace/images/猫 photo.png");
    const refreshed = src("猫");
    expect(refreshed).toMatch(/^asset:\/\/localhost\/[^?]+\?v=\d+$/);
    expect(src("生 HTML")).toBe(other);
    expect(src("外部")).toBe("https://example.com/image.png");

    show(content + "\n\n追記");
    expect(src("猫")).toBe(refreshed);
    change("/workspace/images/猫 photo.png", "/workspace/images/other.png");
    expect(src("猫")).not.toBe(refreshed);
    expect(src("生 HTML")).toMatch(/\?v=\d+$/);
  });

  it("別タブを表示している間の画像変更を、元のタブに戻ったときに反映する", () => {
    mockConvertFileSrc("macos");
    const content = "![写真](gallery/photo.png) ![別の写真](archive/other.png)";
    const src = (alt: string) => host.querySelector(`img[alt="${alt}"]`)?.getAttribute("src");
    const change = (paths: string[], rescan = false) => window.dispatchEvent(new CustomEvent(FILES_CHANGED, {
      detail: { paths, rescan },
    }));

    show(content);
    const original = src("写真");
    const other = src("別の写真");
    show("# 別タブ", undefined, "別タブ");
    change(["/workspace/Gallery"]);
    show(content);
    const refreshed = src("写真");
    expect(refreshed).toMatch(/\?v=\d+$/);
    expect(refreshed).not.toBe(original);
    expect(src("別の写真")).toBe(other);

    show("# 別タブ", undefined, "別タブ");
    change([], true);
    show(content);
    expect(src("写真")).not.toBe(refreshed);
    expect(src("別の写真")).toMatch(/\?v=\d+$/);
    expect(src("別の写真")).not.toBe(other);
  });

  describe("外部からの本文更新", () => {
    const paragraphs = Array.from({ length: 8 }, (_, i) => `段落 ${i + 1}`).join("\n\n");
    const original: DocTab = { id: "note", kind: "doc", path: "/workspace/note.md", content: paragraphs, saved: paragraphs, mode: "view" };
    const noop = () => {};
    const onScroll = vi.fn();
    const body = () => host.querySelector<HTMLDivElement>(".pane-body")!;
    const blocks = () => [...host.querySelectorAll(".md-chunk p, .md-chunk li")];
    const showPane = (tab: DocTab) => act(() => root.render(
      <PreviewPane id="preview" tab={tab} initialScroll={0} onScroll={onScroll}
        find={{ open: false, query: "", index: 0, focus: 0 }} setFind={noop} onOutline={noop} onOpenLink={onOpenLink} />,
    ));
    const reload = (content: string) => showPane(markExternalUpdate(original, { ...original, content, saved: content }));
    const distance = (text: string) =>
      blocks().find((el) => el.textContent === text)!.getBoundingClientRect().top - body().getBoundingClientRect().top;
    const scroll = (top: number) => act(() => {
      body().scrollTop = top;
      body().dispatchEvent(new Event("scroll"));
    });

    beforeEach(() => {
      onScroll.mockClear();
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.matches(".pane-body")) return new DOMRect(0, 40, 300, 100);
        const rendered = blocks();
        const index = rendered.indexOf(this);
        if (index >= 0) return new DOMRect(0, 60 + index * 44 - body().scrollTop, 300, 30);
        const nested = rendered.filter((block) => this.contains(block));
        if (!nested.length) return new DOMRect();
        const first = rendered.indexOf(nested[0]);
        return new DOMRect(0, 60 + first * 44 - body().scrollTop, 300, (nested.length - 1) * 44 + 30);
      });
      showPane(original);
      let top = 0;
      Object.defineProperties(body(), {
        clientHeight: { value: 100 },
        scrollHeight: { get: () => blocks().length * 44 + 60 },
        scrollTop: {
          get: () => Math.min(top, Math.max(0, body().scrollHeight - body().clientHeight)),
          set: (value: number) => { top = Math.min(value, Math.max(0, body().scrollHeight - body().clientHeight)); },
        },
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it("追加と書き換えのある段落だけに帯を出し、右端の印と一緒に消す", async () => {
      reload(`追加の段落\n\n${paragraphs.replace("段落 4", "変更した段落")}`);
      await act(() => vi.advanceTimersByTimeAsync(40));
      expect([...host.querySelectorAll(".live-change")].map((el) => el.textContent)).toEqual(["追加の段落", "変更した段落"]);
      expect(host.querySelectorAll(".ruler-change")).toHaveLength(2);

      await act(() => vi.advanceTimersByTimeAsync(CHANGE_HIGHLIGHT_MS));
      await act(() => vi.advanceTimersByTimeAsync(40));
      expect(host.querySelector(".live-change, .ruler-change")).toBeNull();
    });

    it("外部更新が続いてもそれぞれの帯を元の表示時間で消す", async () => {
      const content = paragraphs.replace("段落 4", "先に変更した段落");
      const first = markExternalUpdate(original, { ...original, content, saved: content });
      showPane(first);
      await act(() => vi.advanceTimersByTimeAsync(CHANGE_HIGHLIGHT_MS / 2));

      const next = `後から追加した段落\n\n${content}`;
      showPane(markExternalUpdate(first, { ...first, content: next, saved: next }));
      const marked = () => [...host.querySelectorAll(".live-change")].map((el) => el.textContent);
      expect(marked()).toEqual(["後から追加した段落", "先に変更した段落"]);

      await act(() => vi.advanceTimersByTimeAsync(CHANGE_HIGHLIGHT_MS / 2 + 40));
      await act(() => vi.advanceTimersByTimeAsync(40));
      expect(marked()).toEqual(["後から追加した段落"]);
      expect(host.querySelectorAll(".ruler-change")).toHaveLength(1);
    });

    it("前に段落が増えても、読んでいた段落の画面内の位置を保つ", () => {
      scroll(117);
      const before = distance("段落 3");
      reload(`先頭の追加\n\nもう一つの追加\n\n${paragraphs}`);

      expect(distance("段落 3")).toBe(before);
      expect(body().scrollTop).toBe(205);
      expect(onScroll).toHaveBeenLastCalledWith(205);
    });

    it("分割描画中に次の外部更新が届いても、途中の段落に戻る", async () => {
      let time = 0;
      vi.spyOn(performance, "now").mockImplementation(() => time += 13);
      const watched = "段落 700";
      const content = Array.from({ length: 1_050 }, (_, i) => i === 700 ? watched : `段落 ${i} ${"あ".repeat(100)}`).join("\n\n");
      const long = { ...original, content, saved: content };
      showPane(long);
      await act(() => vi.advanceTimersByTimeAsync(40));
      scroll(700 * 44 + 9);
      const before = distance(watched);

      const firstText = `先頭の追記\n\n${content}`;
      const first = markExternalUpdate(long, { ...long, content: firstText, saved: firstText });
      showPane(first);
      expect(host.querySelector(".markdown-body[data-rendering]")).not.toBeNull();
      expect(blocks().some((block) => block.textContent === watched)).toBe(false);
      expect(body().scrollTop + body().clientHeight).toBe(body().scrollHeight);

      const secondText = `次の追記\n\n${firstText}`;
      showPane(markExternalUpdate(first, { ...first, content: secondText, saved: secondText }));
      await act(() => vi.advanceTimersByTimeAsync(40));
      expect(host.querySelector(".markdown-body[data-rendering]")).toBeNull();
      expect(distance(watched)).toBe(before);
      expect(body().scrollTop).toBe(702 * 44 + 9);
    });

    it("長い引用の最後の変更は、変更した段落とその右端の位置にだけ印を付ける", async () => {
      const content = Array.from({ length: 8 }, (_, i) => `> 引用の段落 ${i + 1}`).join("\n>\n");
      const quoted = { ...original, content, saved: content };
      showPane(quoted);
      const changed = content.replace("引用の段落 8", "末尾の修正");
      showPane(markExternalUpdate(quoted, { ...quoted, content: changed, saved: changed }));
      await act(() => vi.advanceTimersByTimeAsync(40));

      expect([...host.querySelectorAll(".live-change")].map((el) => el.textContent)).toEqual(["末尾の修正"]);
      const marks = host.querySelectorAll<HTMLElement>(".ruler-change");
      expect(marks).toHaveLength(1);
      expect(parseFloat(marks[0].style.top)).toBeCloseTo(distance("末尾の修正") / body().scrollHeight * 100);
    });

    it("引用の途中に加筆しても、読んでいた引用内の段落の位置を保つ", () => {
      const content = Array.from({ length: 8 }, (_, i) => `> 引用の段落 ${i + 1}`).join("\n>\n");
      const quoted = { ...original, content, saved: content };
      showPane(quoted);
      scroll(117);
      const before = distance("引用の段落 3");

      const changed = content.replace("> 引用の段落 2", "> 引用内で追記\n>\n> 引用の段落 2");
      showPane(markExternalUpdate(quoted, { ...quoted, content: changed, saved: changed }));
      expect(distance("引用の段落 3")).toBe(before);
      expect(body().scrollTop).toBe(161);
    });

    it("引用内の箇条書きの行範囲を使い、変更した項目だけに印を付ける", () => {
      const content = "> - 元の項目 1\n> - 元の項目 2\n> - 元の項目 3";
      const quoted = { ...original, content, saved: content };
      showPane(quoted);
      const changed = content.replace("元の項目 2", "項目の修正");
      showPane(markExternalUpdate(quoted, { ...quoted, content: changed, saved: changed }));
      const items = [...host.querySelectorAll<HTMLElement>("blockquote li")];
      expect(items.map((el) => [el.dataset.line, el.dataset.lineEnd])).toEqual([["0", "1"], ["1", "2"], ["2", "3"]]);
      expect([...host.querySelectorAll(".live-change")]).toEqual([items[1]]);
    });

    it("末尾を表示しているときは追記後も末尾に追従する", () => {
      scroll(body().scrollHeight);
      const before = body().scrollTop;
      reload(`${paragraphs}\n\n追記`);

      expect(body().scrollTop).toBe(before + 44);
      expect(body().scrollTop + body().clientHeight).toBe(body().scrollHeight);
    });
  });
});
