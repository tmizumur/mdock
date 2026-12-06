// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffTab } from "../lib/tabs";
import DiffView from "./DiffView";

vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const { useVirtualizer } = await importOriginal<typeof import("@tanstack/react-virtual")>();
  const viewport = { width: 500, height: 190 };
  function useVirtualizerWithLayout(options: Parameters<typeof useVirtualizer<HTMLDivElement, HTMLElement>>[0]) {
    return useVirtualizer({
      ...options,
      initialRect: viewport,
      observeElementRect: (_instance, report) => report(viewport),
      measureElement: () => 19,
      scrollToFn: (offset, { adjustments = 0 }, { scrollElement }) => {
        if (!scrollElement) return;
        const rows = scrollElement.querySelector<HTMLElement>(".diff-rows");
        const max = Math.max(0, Number.parseFloat(rows?.style.height ?? "0") - viewport.height);
        scrollElement.scrollTop = Math.min(offset + adjustments, max);
      },
    });
  }
  return { useVirtualizer: useVirtualizerWithLayout };
});

describe("差分表示", () => {
  let host: HTMLDivElement;
  let view: Root;
  const onScroll = vi.fn<(top: number) => void>();
  const onExpand = vi.fn<(expanded: number[]) => void>();

  function show(leftText: string, rightText: string, initialScroll = 0, expanded?: number[]) {
    const tab: DiffTab = { id: "diff", kind: "diff", left: "/w/left.md", right: "/w/right.md", leftText, rightText, expanded };
    act(() => view.render(<DiffView tab={tab} initialScroll={initialScroll} onScroll={onScroll} onExpand={onExpand} />));
  }

  async function finishCalculation() {
    await act(() => vi.runOnlyPendingTimersAsync());
  }

  beforeEach(() => {
    onScroll.mockClear();
    onExpand.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("Worker", undefined);
    vi.useFakeTimers();
    host = document.body.appendChild(document.createElement("div"));
    view = createRoot(host);
  });

  afterEach(() => {
    act(() => view.unmount());
    host.remove();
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
    const body = () => host.querySelector<HTMLDivElement>(".diff-body")!;
    show("", right, 380);
    expect(body().scrollTop).toBe(0);
    await finishCalculation();
    expect(body().scrollTop).toBe(380);

    act(() => {
      body().scrollTop = 1330;
      body().dispatchEvent(new Event("scroll"));
    });
    expect(onScroll).toHaveBeenCalledWith(1330);
    act(() => view.render(null));
    show("", right, onScroll.mock.lastCall![0]);
    await finishCalculation();
    expect(body().scrollTop).toBe(1330);
    expect(host.querySelector('.diff-row[data-index="70"]')).not.toBeNull();
  });

  it("差分を開き直すと、展開した共通行までのスクロール位置が戻る", async () => {
    const same = Array.from({ length: 100 }, (_, index) => `共通 ${index + 1}\n`).join("");
    const left = `変更前\n${same}末尾の変更前\n`;
    const right = `変更後\n${same}末尾の変更後\n`;
    const body = () => host.querySelector<HTMLDivElement>(".diff-body")!;
    show(left, right);
    await finishCalculation();
    act(() => host.querySelector<HTMLButtonElement>(".diff-fold")!.click());

    const position = 19 * 70;
    act(() => {
      body().scrollTop = position;
      body().dispatchEvent(new Event("scroll"));
    });
    expect(onExpand).toHaveBeenCalledWith([4]);
    expect(onScroll).toHaveBeenCalledWith(position);
    act(() => view.render(null));

    show(left, right, onScroll.mock.lastCall![0], onExpand.mock.lastCall![0]);
    await finishCalculation();
    expect(host.querySelector(".diff-fold")).toBeNull();
    expect(body().scrollTop).toBe(position);
    expect(host.querySelector('.diff-row[data-index="70"]')?.textContent).toContain("共通 70");
  });
});
