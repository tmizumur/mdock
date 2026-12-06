// @vitest-environment jsdom

import { clearMocks, mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FILES_CHANGED } from "../lib/liveReload";
import { renderAllPending } from "../lib/markdown";
import { createMarkdownProcessor, type MarkdownRequest, type MarkdownResponse, type ParsedChunk } from "../lib/markdownWorker";
import { CHANGE_HIGHLIGHT_MS } from "../lib/previewChanges";
import { DEFAULT_SETTINGS, SettingsProvider, useSettings } from "../lib/settings";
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

  afterEach(async () => {
    await act(() => root.unmount());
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
    expect(src("外部")).toBeUndefined();

    show(content + "\n\n追記");
    expect(src("猫")).toBe(refreshed);
    change("/workspace/images/猫 photo.png", "/workspace/images/other.png");
    expect(src("猫")).not.toBe(refreshed);
    expect(src("生 HTML")).toMatch(/\?v=\d+$/);
  });

  it("外部画像は押したものだけを取得し、設定を変えると開いているプレビューに反映する", async () => {
    mockConvertFileSrc("macos");
    const ipc = vi.fn();
    mockIPC(ipc, { shouldMockEvents: true });
    const text = [
      "[![猫](https://one.example/cat.png)](https://link.example)",
      '<picture><source srcset="//two.example/large.png 2x"><img src="./fallback.png" srcset="http://two.example/base.png 1x" alt="写真"></picture>',
      "![手元の写真](./local.png)",
    ].join("\n\n");
    function WithSettings() {
      const { update } = useSettings();
      return <>
        <button id="always" onClick={() => update({ remoteImages: "always" })}>いつも読み込む</button>
        <button id="on-click" onClick={() => update({ remoteImages: "on-click" })}>押したら読み込む</button>
        <Preview id="preview" path="/workspace/note.md" content={text} scroller={scroller} onOpenLink={onOpenLink} />
      </>;
    }
    const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".markdown-body .remote-image-load")];
    const imageSrc = (alt: string) => host.querySelector(`img[alt="${alt}"]`)?.getAttribute("src");
    const localFallback = "asset://localhost/%2Fworkspace%2Ffallback.png";
    const remoteUrl = (src: string) => {
      const proxy = new URL(src);
      expect(proxy.protocol).toBe("mdock-image:");
      return proxy.searchParams.get("url");
    };

    await act(() => root.render(<SettingsProvider initial={DEFAULT_SETTINGS}><WithSettings /></SettingsProvider>));
    expect(buttons()).toHaveLength(2);
    expect(host.querySelectorAll(".markdown-body [src]")).toHaveLength(2);
    expect(host.querySelector(".markdown-body [srcset]")).toBeNull();
    expect(imageSrc("写真")).toBe(localFallback);
    expect(imageSrc("手元の写真")).toBe("asset://localhost/%2Fworkspace%2Flocal.png");
    expect(ipc).not.toHaveBeenCalledWith("register_remote_image_key", expect.anything());

    await act(() => buttons()[0].click());
    expect(buttons()).toHaveLength(1);
    expect(remoteUrl(imageSrc("猫")!)).toBe("https://one.example/cat.png");
    expect(imageSrc("写真")).toBe(localFallback);
    expect(host.querySelector(".markdown-body [srcset]")).toBeNull();
    expect(ipc).toHaveBeenCalledWith("register_remote_image_key", { key: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(ipc).not.toHaveBeenCalledWith("plugin:opener|open_url", expect.anything());

    await act(() => host.querySelector<HTMLButtonElement>("#always")!.click());
    expect(buttons()).toHaveLength(0);
    expect(host.querySelectorAll('img[alt="写真"]')).toHaveLength(1);
    const [imageCandidate] = host.querySelector("picture img")!.getAttribute("srcset")!.split(" ");
    expect(remoteUrl(imageCandidate)).toBe("http://two.example/base.png");
    const [source, descriptor] = host.querySelector("picture source")!.getAttribute("srcset")!.split(" ");
    expect(remoteUrl(source)).toBe("https://two.example/large.png");
    expect(descriptor).toBe("2x");

    await act(() => host.querySelector<HTMLButtonElement>("#on-click")!.click());
    expect(buttons()).toHaveLength(2);
    expect(host.querySelectorAll(".markdown-body [src]")).toHaveLength(2);
    expect(host.querySelector(".markdown-body [srcset]")).toBeNull();
    expect(imageSrc("写真")).toBe(localFallback);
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

  describe("長文の Worker 解析", () => {
    const workers: TestWorker[] = [];
    class TestWorker {
      onmessage?: (event: { data: MarkdownResponse }) => void;
      onerror?: () => void;
      postMessage = vi.fn<(request: MarkdownRequest) => void>();
      terminate = vi.fn();
      constructor() { workers.push(this); }
      reply(id: number, chunks: ParsedChunk[], reuse = 0) {
        return act(async () => this.onmessage?.({ data: { id, kind: "preview", chunks, math: false, reuse } }));
      }
    }
    const long = (heading: string) => `# ${heading}\n\n${"本文".repeat(50_000)}`;
    const chunk = (key: string, html: string): ParsedChunk => ({ key, parts: [{ html }] });

    beforeEach(() => {
      workers.length = 0;
      vi.stubGlobal("Worker", TestWorker);
    });

    it("Worker の解析結果でも外部画像の src や srcset をプレビューに入れない", async () => {
      show(`${long("長文")}\n\n![図](https://remote.example/image.png)\n\n<img srcset="https://raw.example/image.png 1x">`);
      const worker = workers[0];
      const output = await createMarkdownProcessor()(worker.postMessage.mock.calls[0][0]);
      if (output.kind !== "preview") throw new Error("プレビューの解析結果がありません");
      await worker.reply(output.id, output.chunks);
      expect(host.querySelectorAll("button.remote-image-load")).toHaveLength(2);
      expect(host.querySelector("[src], [srcset]")).toBeNull();
    });

    it("連続追記は最新の本文にまとめ、変わらない塊は残して生 HTML だけを無害化する", async () => {
      mockConvertFileSrc("macos");
      show(long("長文"));
      const worker = workers[0];
      expect(worker.postMessage).toHaveBeenCalledOnce();
      expect(host.querySelector("h1")).toBeNull();
      show(long("長文") + "中間の追記");
      show(long("長文") + "最後の追記");
      expect(worker.postMessage).toHaveBeenCalledOnce();

      await worker.reply(1, [chunk("first", "<h1>長文</h1>"), chunk("tail-1", "<p>元の末尾</p>")]);
      const heading = host.querySelector("h1");
      expect(heading?.textContent).toBe("長文");
      expect(worker.postMessage).toHaveBeenCalledTimes(2);
      expect(worker.postMessage.mock.calls[1][0].job.source).toBe(long("長文") + "最後の追記");
      await worker.reply(2, [{ key: "tail-2", parts: [{ raw: true, html: '<p><img src="photo.png" onerror="void 0">最後の追記</p>' }] }], 1);

      expect(host.querySelector("h1")).toBe(heading);
      expect(host.querySelector("p")?.textContent).toBe("最後の追記");
      expect(host.querySelector("img")?.getAttribute("src")?.split("?")[0]).toBe("asset://localhost/%2Fworkspace%2Fphoto.png");
      expect(host.querySelector("img")?.hasAttribute("onerror")).toBe(false);
    });

    it("次の追記が解析待ちでも、表示した版の変更帯と右端の印を出す", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
      const content = long("長文");
      const original: DocTab = { id: "note", kind: "doc", path: "/note.md", content, saved: content, mode: "view" };
      const append = (tab: DocTab, text: string) => {
        const content = `${tab.content}\n\n${text}`;
        return markExternalUpdate(tab, { ...tab, content, saved: content });
      };
      const noop = () => {};
      const showPane = (tab: DocTab) => act(() => root.render(
        <PreviewPane id="preview" tab={tab} initialScroll={0} onScroll={noop} eager
          find={{ open: false, query: "", index: 0, focus: 0 }} setFind={noop} onOutline={noop} onOpenLink={onOpenLink} />,
      ));
      const marked = () => [...host.querySelectorAll(".live-change")].map((element) => element.textContent);

      try {
        showPane(original);
        const worker = workers[0];
        await worker.reply(1, [chunk("body", '<p data-line="2" data-line-end="3">本文</p>')]);
        const first = append(original, "先の追記");
        showPane(first);
        showPane(append(first, "次の追記"));
        expect(worker.postMessage).toHaveBeenCalledTimes(2);

        await worker.reply(2, [chunk("first", '<p data-line="4" data-line-end="5">先の追記</p>')], 1);
        await act(() => vi.advanceTimersByTimeAsync(40));
        expect(host.querySelector(".markdown-body")?.hasAttribute("data-parsing")).toBe(true);
        expect(marked()).toEqual(["先の追記"]);
        expect(host.querySelectorAll(".ruler-change")).toHaveLength(1);

        await worker.reply(3, [chunk("next", '<p data-line="6" data-line-end="7">次の追記</p>')], 2);
        await act(() => vi.advanceTimersByTimeAsync(40));
        expect(marked()).toEqual(["先の追記", "次の追記"]);
        expect(host.querySelectorAll(".ruler-change")).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("タブを切り替えると以前の Worker を止め、読み込めない場合は従来の表示に戻す", async () => {
      show(long("前のタブ"));
      const old = workers[0];
      show(long("次のタブ"), undefined, "new");
      expect(old.terminate).toHaveBeenCalledOnce();
      await old.reply(1, [chunk("stale", "<h1>前のタブ</h1>")]);
      expect(host.querySelector("h1")).toBeNull();

      const current = workers[1];
      await act(async () => current.onerror?.());
      expect(current.terminate).toHaveBeenCalledOnce();
      expect(host.querySelector("h1")?.textContent).toBe("次のタブ");
    });

    it("印刷用の描画は Worker から本文が戻るまで待つ", async () => {
      show(long("印刷"));
      const ready = vi.fn();
      const result = renderAllPending(host.querySelector<HTMLElement>(".markdown-body")!).then(ready);
      await Promise.resolve();
      expect(ready).not.toHaveBeenCalled();
      await workers[0].reply(1, [chunk("body", "<h1>印刷</h1>")]);
      await result;
      expect(ready).toHaveBeenCalledOnce();
      expect(host.querySelector("h1")?.textContent).toBe("印刷");
    });

    it("解析が 300ms を超えても、描画後に保存したスクロール位置へ戻る", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
      const content = long("スクロール");
      const tab: DocTab = { id: "note", kind: "doc", path: "/note.md", content, saved: content, mode: "view" };
      try {
        const noop = () => {};
        act(() => root.render(<PreviewPane id="preview" tab={tab} initialScroll={240} onScroll={noop}
          find={{ open: false, query: "", index: 0, focus: 0 }} setFind={noop} onOutline={noop} onOpenLink={onOpenLink} />));
        const body = host.querySelector<HTMLDivElement>(".pane-body")!;
        await act(() => vi.advanceTimersByTimeAsync(500));
        expect(body.scrollTop).toBe(0);
        await workers[0].reply(1, [chunk("body", "<h1>スクロール</h1>")]);
        expect(body.scrollTop).toBe(240);
      } finally {
        vi.useRealTimers();
      }
    });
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
