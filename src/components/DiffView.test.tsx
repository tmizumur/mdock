// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffScrollPosition, DiffTab, TabScroll } from "../lib/tabs";
import styles from "../styles.css?raw";
import DiffView from "./DiffView";

const viewport = vi.hoisted(() => ({ width: 600, height: 190 }));

vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const { useVirtualizer } = await importOriginal<typeof import("@tanstack/react-virtual")>();
  function useVirtualizerWithLayout(options: Parameters<typeof useVirtualizer<HTMLDivElement, HTMLElement>>[0]) {
    return useVirtualizer({
      ...options,
      useFlushSync: false,
      initialRect: viewport,
      observeElementRect: (_instance, report) => report(viewport),
      measureElement: (element) => {
        const heights = [...element.querySelectorAll(".code")].map((line) =>
          19 * Math.max(1, Math.ceil((line.textContent?.length ?? 0) / 40)));
        return viewport.width <= 560 && element.dataset.kind === "change"
          ? heights[0] + heights[1] : Math.max(19, ...heights);
      },
      scrollToFn: (offset, { adjustments = 0 }, { scrollElement }) => {
        if (!scrollElement) return;
        const max = scrollElement.scrollHeight - scrollElement.clientHeight;
        const top = Math.min(offset + adjustments, max);
        if (top !== scrollElement.scrollTop) {
          scrollElement.scrollTop = top;
          queueMicrotask(() => scrollElement.dispatchEvent(new Event("scroll")));
        }
      },
    });
  }
  return { useVirtualizer: useVirtualizerWithLayout };
});

describe("差分表示", () => {
  let host: HTMLDivElement;
  let view: Root;
  const onScroll = vi.fn<(position: DiffScrollPosition) => void>();
  const onExpand = vi.fn<(expanded: number[]) => void>();
  const body = () => host.querySelector<HTMLDivElement>(".diff-body")!;
  const position = () => host.querySelector(".diff-position")?.textContent;
  const previous = () => host.querySelector<HTMLButtonElement>('button[aria-label="前の変更へ"]')!;
  const next = () => host.querySelector<HTMLButtonElement>('button[aria-label="次の変更へ"]')!;

  function scrollTo(top: number) {
    act(() => {
      body().scrollTop = top;
      body().dispatchEvent(new Event("scroll"));
    });
  }

  function show(leftText: string, rightText: string, initialScroll: TabScroll = 0, expanded?: number[]) {
    const tab: DiffTab = { id: "diff", kind: "diff", left: "/w/left.md", right: "/w/right.md", leftText, rightText, expanded };
    act(() => view.render(<DiffView tab={tab} initialScroll={initialScroll} onScroll={onScroll} onExpand={onExpand} />));
  }

  async function finishCalculation() {
    await act(() => vi.runOnlyPendingTimersAsync());
  }

  beforeEach(() => {
    viewport.width = 600;
    onScroll.mockClear();
    onExpand.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("Worker", undefined);
    vi.useFakeTimers();
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(viewport.height);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      const rows = this.querySelector<HTMLElement>(".diff-rows");
      return Math.max(viewport.height, Number.parseFloat(rows?.style.height ?? "0"));
    });
    host = document.body.appendChild(document.createElement("div"));
    view = createRoot(host);
  });

  afterEach(() => {
    act(() => view.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("計算中もヘッダーを表示し、完了後に差分と追加・削除数を表示する", async () => {
    show("残る\n削除 1\n削除 2\n", "残る\n追加 1\n");
    expect(host.querySelector(".diff-head")?.textContent).toContain("left.md");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("差分を計算しています…");

    await finishCalculation();
    expect(host.querySelector(".diff-row .code.del")?.textContent).toBe("削除 1");
    expect(host.querySelector(".diff-row .code.add")?.textContent).toBe("追加 1");
    expect(host.querySelector(".diff-stat .add")?.textContent).toBe("+1");
    expect(host.querySelector(".diff-stat .del")?.textContent).toBe("−2");
  });

  it("変更なしの帯をクリックで展開し、入力が変わると折りたたみに戻す", async () => {
    const same = Array.from({ length: 10 }, (_, index) => `共通 ${index + 1}\n`).join("");
    show(`前の先頭\n${same}前の末尾\n`, `先頭\n${same}末尾\n`);
    await finishCalculation();

    const fold = host.querySelector<HTMLButtonElement>("button.diff-fold");
    expect(fold?.textContent).toContain("4 行の変更なし");
    expect(host.textContent).not.toContain("共通 5");
    act(() => fold?.click());
    expect(host.querySelector("button.diff-fold")).toBeNull();
    expect(host.textContent).toContain("共通 5");

    show(`前の先頭\n${same}前の末尾\n`, `次の先頭\n${same}末尾\n`);
    await finishCalculation();
    expect(host.querySelector("button.diff-fold")?.textContent).toContain("4 行の変更なし");
    expect(host.textContent).not.toContain("共通 5");
  });

  it("連続する変更をまとめ、展開した共通行の先へ移動する", async () => {
    const same = Array.from({ length: 70 }, (_, index) => `共通 ${index + 1}\n`).join("");
    show(`先頭の変更前\n追加の削除\n${same}中ほどの変更前\n区切り\n末尾の削除\n`,
      `先頭の変更後\n${same}中ほどの変更後\n区切り\n`);
    await finishCalculation();

    expect(position()).toBe("1 / 3");
    expect(previous().disabled).toBe(true);
    expect(host.querySelectorAll(".diff-row[data-current]")).toHaveLength(2);
    act(() => host.querySelector<HTMLButtonElement>(".diff-fold")!.click());
    expect(host.textContent).not.toContain("中ほどの変更前");
    expect(position()).toBe("1 / 3");

    await act(async () => next().click());
    expect(position()).toBe("2 / 3");
    expect(body().scrollTop).toBeGreaterThan(1000);
    expect(onScroll).toHaveBeenLastCalledWith(expect.objectContaining({ top: body().scrollTop }));
    expect(host.querySelector(".diff-row[data-current] .code.del")?.textContent).toBe("中ほどの変更前");

    await act(async () => next().click());
    expect(position()).toBe("3 / 3");
    expect(next().disabled).toBe(true);
    expect(host.querySelector(".diff-row[data-current] .code.del")?.textContent).toBe("末尾の削除");

    await act(async () => previous().click());
    expect(position()).toBe("2 / 3");
    await act(async () => previous().click());
    expect(position()).toBe("1 / 3");
    expect(body().scrollTop).toBe(0);
  });

  it("共通行を展開して選択中の変更が画面外に出たら、スクロールイベントなしで位置を見直す", async () => {
    const common = Array.from({ length: 30 }, (_, index) => `共通 ${index + 1}\n`).join("");
    show(`先頭の変更前\n${common}末尾の変更前\n`, `先頭の変更後\n${common}末尾の変更後\n`);
    await finishCalculation();

    await act(async () => next().click());
    expect(position()).toBe("2 / 2");
    expect(body().scrollTop).toBe(0);
    const scroll = vi.fn();
    body().addEventListener("scroll", scroll);

    await act(async () => host.querySelector<HTMLButtonElement>(".diff-fold")!.click());
    expect(scroll).not.toHaveBeenCalled();
    expect(body().scrollTop).toBe(0);
    expect(position()).toBe("1 / 2");
    expect(next().disabled).toBe(false);

    await act(async () => next().click());
    expect(position()).toBe("2 / 2");
    expect(body().scrollTop).toBeGreaterThan(0);
  });

  it("末尾の共通行を展開して先頭の変更を通り過ぎても、その変更に戻れる", async () => {
    const common = Array.from({ length: 30 }, (_, index) => `共通 ${index + 1}\n`).join("");
    show(`上限は10件\n認証は必要\n${common}`, `上限は12件\n認証は不要\n${common}`);
    await finishCalculation();
    act(() => host.querySelector<HTMLButtonElement>(".diff-fold")!.click());

    scrollTo(19);
    expect(previous().disabled).toBe(true);
    scrollTo(body().scrollHeight - body().clientHeight);
    expect(position()).toBe("1 / 1");
    expect(previous().disabled).toBe(false);

    await act(async () => previous().click());
    expect(body().scrollTop).toBe(0);
    expect(previous().disabled).toBe(true);
  });

  it("復元したスクロール位置と手動スクロールに合わせて位置を表示する", async () => {
    const text = (prefix: string) => Array.from({ length: 20 }, (_, index) => `${prefix} ${index}\n共通 ${index}\n`).join("");
    show(text("変更前"), text("変更後"), 19 * 20);
    await finishCalculation();
    expect(position()).toBe("11 / 20");

    await act(async () => next().click());
    expect(position()).toBe("12 / 20");
    scrollTo(19 * 8);
    expect(position()).toBe("5 / 20");
    scrollTo(body().scrollHeight - body().clientHeight);
    expect(position()).toBe("20 / 20");
    expect(next().disabled).toBe(true);
  });

  it("折り返しが多く先頭の変更が画面外にあるとき、その変更へ移動できる", async () => {
    const common = "長い共通行".repeat(100);
    show(`${common}\n変更前\n`, `${common}\n変更後\n`);
    await finishCalculation();
    expect(position()).toBe("0 / 1");

    await act(async () => next().click());
    expect(position()).toBe("1 / 1");
    expect(next().disabled).toBe(true);
    expect(body().scrollTop).toBeGreaterThan(0);
    expect(host.querySelector(".diff-row[data-current] .code.add")?.textContent).toBe("変更後");
  });

  it("直前に挿入された行があっても、書き換わった語を強調して元のテキストを保つ", async () => {
    const left = "  上限は10件です。認証は必要です。\t";
    const right = "  上限は12件です。認証は不要です。\t";
    const inserted = "以下の設定を確認してください。";
    show(`${left}\n共通\n削除する行\n`, `${inserted}\n${right}\n共通\n`);
    await finishCalculation();

    const before = host.querySelector(".diff-row[data-kind=change] .code.del");
    const after = host.querySelector(".diff-row[data-kind=change] .code.add");
    expect(before?.textContent).toBe(left);
    expect(after?.textContent).toBe(right);
    expect([...before!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["10", "必要"]);
    expect([...after!.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual(["12", "不要"]);
    expect(host.querySelector(".diff-row[data-kind=add] .code.add")?.textContent).toBe(inserted);
    expect(host.querySelector(".diff-row[data-kind=add] mark")).toBeNull();
    expect(host.querySelector(".diff-row[data-kind=del] mark")).toBeNull();
  });

  it("狭い差分ペインでは一列に切り替え、重複した共通行と空欄を隠す", async () => {
    show("変更前\n共通 1\n削除\n共通 2\n", "変更後\n共通 1\n共通 2\n追加\n");
    await finishCalculation();

    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = styles;
    try {
      // jsdom では実幅を変えられないので、コンテナクエリと、セレクターが選ぶ行を確かめる。
      const rules = [...style.sheet!.cssRules];
      const wide = rules.find((rule) => rule instanceof CSSStyleRule && rule.selectorText === ".diff-row") as CSSStyleRule;
      const compact = rules.find((rule) => rule instanceof CSSContainerRule && rule.conditionText === "diff (max-width: 560px)") as CSSContainerRule;
      const compactRules = [...compact.cssRules] as CSSStyleRule[];
      expect(wide.style.gridTemplateColumns).toBe("repeat(2, minmax(0px, 1fr))");
      expect(compactRules.find((rule) => rule.selectorText === ".diff-row")?.style.gridTemplateColumns).toBe("minmax(0px, 1fr)");

      const hidden = compactRules.find((rule) => rule.style.display === "none")!.selectorText;
      const lines = [...host.querySelectorAll(".diff-line")].filter((line) => !line.matches(hidden));
      expect(lines.map((line) => line.querySelector(".code")?.textContent)).toEqual(["変更前", "変更後", "共通 1", "削除", "共通 2", "追加"]);
    } finally {
      style.remove();
    }
  });

  it("高さの小さい差分ペインではファイル名と移動操作を同じヘッダー行に置く", () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = styles;
    try {
      const sheet = [...style.sheet!.cssRules];
      const paneRule = sheet.find((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && rule.selectorText === ".pane:has(.diff)");
      expect(paneRule?.style.getPropertyValue("container")).toBe("diff-pane / size");
      const compact = sheet.find((rule): rule is CSSContainerRule =>
        rule instanceof CSSContainerRule && rule.conditionText.startsWith("diff-pane (max-height:"));
      expect(compact).toBeDefined();
      const rules = [...compact!.cssRules] as CSSStyleRule[];
      const ruleFor = (selector: string) => rules.find((rule) => rule.selectorText === selector)?.style;
      expect(ruleFor(".pane-header")?.display).toBe("none");
      expect(ruleFor(".diff")?.gridTemplateAreas).toBe('"header navigation" "body body"');
      expect(ruleFor(".diff-head")?.gridArea).toBe("header");
      expect(ruleFor(".diff-nav")?.gridArea).toBe("navigation");
      expect(ruleFor(".diff-body")?.gridArea).toBe("body");
    } finally {
      style.remove();
    }
  });

  it("上限に達する入力には案内を表示する", async () => {
    show("", "\n".repeat(20_000));
    await finishCalculation();

    expect(host.querySelector('[role="status"]')?.textContent).toBe("差分が大きすぎます（合計 20000 行）");
    expect(host.querySelector(".diff-row")).toBeNull();
  });

  it("左右が同じなら差分がないことを表示する", async () => {
    show("共通\n", "共通\n");
    await finishCalculation();
    expect(host.querySelector(".diff-stat")?.textContent).toContain("差分はありません");
    expect(host.querySelectorAll(".diff-row")).toHaveLength(1);
    expect(position()).toBeUndefined();
  });

  it("計算中に入力が変わると最後の入力だけを表示する", async () => {
    show("変更前\n", "古い内容\n");
    show("変更前\n", "新しい内容\n");
    await finishCalculation();
    expect(host.querySelector(".diff-row .code.add")?.textContent).toBe("新しい内容");
    expect(host.textContent).not.toContain("古い内容");
  });

  it("ファイルが更新されて再計算する間も前の差分を出したままにする", async () => {
    show("共通\n", "古い内容\n");
    await finishCalculation();
    const body = host.querySelector(".diff-body");

    show("共通\n", "新しい内容\n");
    expect(host.querySelector(".diff-body")).toBe(body);
    expect(host.textContent).toContain("古い内容");
    expect(host.querySelector('[role="status"]')).toBeNull();

    await finishCalculation();
    expect(host.querySelector(".diff-body")).toBe(body);
    expect(host.querySelector(".diff-row .code.add")?.textContent).toBe("新しい内容");
  });

  it("スクロール位置を記録し、開き直した差分の計算が終わったら復元する", async () => {
    const right = "追加行\n".repeat(100);
    show("", right, 380);
    expect(body().scrollTop).toBe(0);
    await finishCalculation();
    expect(body().scrollTop).toBe(380);

    scrollTo(1330);
    expect(onScroll).toHaveBeenLastCalledWith({ top: 1330, rowKey: "right:71", offset: 0 });
    act(() => view.render(null));
    show("", right, onScroll.mock.lastCall![0]);
    await finishCalculation();
    expect(body().scrollTop).toBe(1330);
    expect(host.querySelector('.diff-row[data-index="70"]')).not.toBeNull();
  });

  it("一列表示でタブを切り替えると、新旧二段の変更行の途中まで戻る", async () => {
    viewport.width = 500;
    const text = (label: string) => Array.from({ length: 100 }, (_, index) => `${label} ${index + 1}\n共通 ${index + 1}\n`).join("");
    const left = text("変更前");
    const right = text("変更後");
    const row = () => host.querySelector<HTMLDivElement>('.diff-row[data-index="20"]')!;
    const rowTop = () => Number.parseFloat(row().style.transform.slice("translateY(".length));
    show(left, right);
    await finishCalculation();

    expect(rowTop()).toBe((38 + 19) * 10);
    scrollTo(rowTop() + 25);
    const saved = onScroll.mock.lastCall![0];
    expect(saved).toEqual({ top: 595, rowKey: "left:21", offset: 25 });
    act(() => view.render(<div>別のタブ</div>));
    show(left, right, saved);
    await finishCalculation();

    expect(row().querySelector(".code.add")?.textContent).toBe("変更後 11");
    expect(body().scrollTop - rowTop()).toBe(25);
  });

  it("差分を開き直すと、展開した共通行までのスクロール位置が戻る", async () => {
    const same = Array.from({ length: 100 }, (_, index) => `共通 ${index + 1}\n`).join("");
    const left = `変更前\n${same}末尾の変更前\n`;
    const right = `変更後\n${same}末尾の変更後\n`;
    show(left, right);
    await finishCalculation();
    act(() => host.querySelector<HTMLButtonElement>(".diff-fold")!.click());

    const top = 19 * 70;
    scrollTo(top);
    expect(onExpand).toHaveBeenCalledWith([4]);
    expect(onScroll).toHaveBeenLastCalledWith({ top, rowKey: "left:71", offset: 0 });
    act(() => view.render(null));

    show(left, right, onScroll.mock.lastCall![0], onExpand.mock.lastCall![0]);
    await finishCalculation();
    expect(host.querySelector(".diff-fold")).toBeNull();
    expect(body().scrollTop).toBe(top);
    expect(host.querySelector('.diff-row[data-index="70"]')?.textContent).toContain("共通 70");
  });
});
