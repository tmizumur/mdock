import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronUp } from "lucide-react";
import { computeDiff } from "../lib/diffClient";
import { countLines, diffLineWords, foldRows, type Cell, type Result, type Row, type WordPart } from "../lib/diffRows";
import { comparisons, type DiffScrollPosition, type DiffTab, type TabScroll } from "../lib/tabs";

type ScrollProps = { initialScroll: TabScroll; onScroll: (position: DiffScrollPosition) => void };
const ESTIMATED_ROW_HEIGHT = 19;

/** 2つのファイルの差分を表示する */
export default function DiffView({ tab, initialScroll, onScroll, onExpand }: {
  tab: DiffTab;
  onExpand: (expanded: number[]) => void;
} & ScrollProps) {
  const { leftText, rightText } = tab;
  const [completed, setCompleted] = useState<{ leftText: string; rightText: string; result: Result }>();
  const result = completed?.leftText === leftText && completed.rightText === rightText ? completed.result : undefined;
  // 再計算の間は前の差分を出したままにする（ファイルの更新でスクロール位置が先頭に戻らないように）
  const previous = !result && completed && "rows" in completed.result ? completed.result : undefined;
  const diff = result && "rows" in result ? result : previous;

  useEffect(() => {
    let active = true;
    const { promise, cancel } = computeDiff(leftText, rightText);
    const publish = (result: Result) => {
      if (active) setCompleted({ leftText, rightText, result });
    };
    void promise.then(publish, () => publish({ error: "差分を表示できませんでした" }));
    return () => {
      active = false;
      cancel();
    };
  }, [leftText, rightText]);

  const name = (p: string) => p.replace(/\\/g, "/").split("/").slice(-2).join("/");
  const labels = tab.comparison && comparisons[tab.comparison];
  return (
    <div className="diff">
      <div className="diff-head">
        <span className="diff-file del" title={tab.left}>
          {labels ? labels.left : name(tab.left)}
        </span>
        <span className="diff-stat">
          {diff && (
            <>
              <span className="add">+{diff.added}</span> <span className="del">−{diff.removed}</span>
              {!diff.added && !diff.removed && " 差分はありません"}
            </>
          )}
        </span>
        <span className="diff-file add" title={tab.right}>
          {labels ? labels.right : name(tab.right)}
        </span>
      </div>
      {diff ? (
        <DiffRows rows={diff.rows} initialScroll={initialScroll} onScroll={onScroll}
          initialExpanded={tab.expanded} onExpand={result ? onExpand : undefined} />
      ) : (
        <div className="diff-body">
          <div className="diff-status" role="status">
            {!result ? "差分を計算しています…" : "tooLarge" in result
              ? `差分が大きすぎます（合計 ${countLines(leftText) + countLines(rightText)} 行）`
              : "差分を表示できませんでした"}
          </div>
        </div>
      )}
    </div>
  );
}

function DiffRows({ rows, initialScroll, onScroll, initialExpanded, onExpand }: {
  rows: Row[];
  initialExpanded?: number[];
  onExpand?: (expanded: number[]) => void;
} & ScrollProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ rows: Row[]; position: number }>();
  // 展開状態は、差分（rows）が変わったら空に戻す
  const [state, setState] = useState<{ rows: Row[]; expanded: ReadonlySet<number> }>(() => ({ rows, expanded: new Set(initialExpanded) }));
  const expanded = useMemo(() => state.rows === rows ? state.expanded : new Set<number>(), [state, rows]);
  const items = useMemo(() => foldRows(rows, 3, expanded), [rows, expanded]);
  const { starts, ends, positions } = useMemo(() => {
    const starts: number[] = [];
    const ends: number[] = [];
    let inChange = false;
    const positions = items.map((item, index) => {
      const changed = item.type === "row" && item.row.kind !== "same";
      if (changed && !inChange) starts.push(index);
      if (changed) ends[starts.length - 1] = index;
      inChange = changed;
      return starts.length;
    });
    return { starts, ends, positions };
  }, [items]);
  const getItemKey = useCallback((index: number) => {
    const item = items[index];
    if (item.type === "fold") return `fold:${item.id}`;
    return item.row.left ? `left:${item.row.left.n}` : `right:${item.row.right?.n}`;
  }, [items]);
  const [initial] = useState(() => {
    if (typeof initialScroll === "number") return { top: initialScroll };
    const index = items.findIndex((_, i) => getItemKey(i) === initialScroll.rowKey);
    return index < 0 ? { top: initialScroll.top } : { top: index * ESTIMATED_ROW_HEIGHT, anchor: initialScroll };
  });
  const pendingAnchor = useRef(initial.anchor);
  const lastScroll = useRef<DiffScrollPosition | undefined>(undefined);
  const virtualizer = useVirtualizer({
    count: items.length,
    getItemKey,
    getScrollElement: () => scroller.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 20,
    initialOffset: initial.top,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const visible = virtualizer.range;
  const height = virtualizer.scrollRect?.height ?? 0;
  const top = virtualizer.scrollOffset ?? initial.top;
  const atEnd = height > 0 && totalSize > height && top > 0 && top + height >= totalSize - 1;
  const selected = selection?.rows === rows ? selection.position : undefined;
  const visiblePosition = visible ? positions[visible.startIndex] || Math.min(1, positions[visible.endIndex]) : 0;
  const position = selected ?? (atEnd ? starts.length : visiblePosition);
  const previous = visible && position > 0 && ends[position - 1] < visible.startIndex ? position : position - 1;

  const saveScroll = useCallback((scrollTop: number) => {
    if (pendingAnchor.current) return;
    const top = Math.max(0, scrollTop);
    const item = virtualizer.getVirtualItemForOffset(top);
    if (!item) return;
    const rowKey = String(item.key);
    const offset = Math.max(0, top - item.start);
    const last = lastScroll.current;
    if (last?.top === top && last.rowKey === rowKey && last.offset === offset) return;
    const position = { top, rowKey, offset };
    lastScroll.current = position;
    onScroll(position);
  }, [onScroll, virtualizer]);

  useLayoutEffect(() => {
    const element = scroller.current;
    // 行の計測結果が本文の高さに反映されてから、行内の位置まで戻す。
    if (!element || !height || virtualizer.getTotalSize() !== totalSize) return;
    const anchor = pendingAnchor.current;
    if (anchor) {
      const row = virtualizer.getVirtualItems().find((item) => item.key === anchor.rowKey);
      if (!row) {
        const index = items.findIndex((_, i) => getItemKey(i) === anchor.rowKey);
        if (index >= 0) {
          virtualizer.scrollToIndex(index, { align: "start" });
          return;
        }
      }
      pendingAnchor.current = undefined;
      const offset = row && anchor.offset >= row.size ? Math.max(0, row.size - 1) : anchor.offset;
      virtualizer.scrollToOffset(row ? row.start + offset : anchor.top);
    }
    saveScroll(element.scrollTop);
  }, [getItemKey, height, items, saveScroll, totalSize, virtualItems, virtualizer]);

  function jumpTo(next: number) {
    setSelection({ rows, position: next });
    virtualizer.scrollToIndex(starts[next - 1], { align: "start" });
  }

  function reportScroll(top: number) {
    // 末尾に近い変更同士は、移動先のスクロール位置が同じになることがある。
    if (selected !== undefined) {
      const target = virtualizer.getOffsetForIndex(starts[selected - 1], "start")?.[0];
      if (target !== undefined && Math.abs(top - target) > 1) setSelection(undefined);
    }
    saveScroll(top);
  }

  return (
    <>
      {starts.length > 0 && (
        <div className="diff-nav" role="group" aria-label="変更箇所の移動">
          <button type="button" className="icon-btn" aria-label="前の変更へ" title="前の変更へ"
            disabled={previous < 1} onClick={() => jumpTo(previous)}>
            <ChevronUp size={15} aria-hidden="true" />
            <span>前の変更へ</span>
          </button>
          <span className="diff-position" aria-live="polite">{position} / {starts.length}</span>
          <button type="button" className="icon-btn" aria-label="次の変更へ" title="次の変更へ"
            disabled={position >= starts.length} onClick={() => jumpTo(position + 1)}>
            <ChevronDown size={15} aria-hidden="true" />
            <span>次の変更へ</span>
          </button>
        </div>
      )}
      <div className="diff-body" ref={scroller} onScroll={(event) => reportScroll(event.currentTarget.scrollTop)}>
        <div className="diff-rows" style={{ height: totalSize }}>
          {virtualItems.map(({ index, key, start }) => {
            const item = items[index];
            if (item.type === "fold") {
              return (
                <button type="button" className="diff-fold" key={key} style={{ transform: `translateY(${start}px)` }}
                  data-index={index} ref={virtualizer.measureElement}
                  onClick={() => {
                    const next = new Set([...expanded, item.id]);
                    virtualizer.cancelScroll();
                    setSelection(undefined);
                    setState({ rows, expanded: next });
                    onExpand?.([...next]);
                  }}>
                  ⋯ {item.count} 行の変更なし
                </button>
              );
            }

            return <DiffRow key={key} row={item.row} current={positions[index] === position}
              index={index} start={start} measure={virtualizer.measureElement} />;
          })}
        </div>
      </div>
    </>
  );
}

function DiffRow({ row, current, index, start, measure }: {
  row: Row;
  current: boolean;
  index: number;
  start: number;
  measure: (element: HTMLDivElement | null) => void;
}) {
  const { left, right, kind } = row;
  const words = useMemo(() => kind === "change" && left && right ? diffLineWords(left.text, right.text) : undefined, [kind, left, right]);
  return (
    <div className="diff-row" data-kind={kind} data-current={current && kind !== "same" ? true : undefined}
      style={{ transform: `translateY(${start}px)` }} data-index={index} ref={measure}>
      <DiffLine cell={left} side="before" tone={kind === "change" || kind === "del" ? "del" : undefined} parts={words?.left} />
      <DiffLine cell={right} side="after" tone={kind === "change" || kind === "add" ? "add" : undefined} parts={words?.right} />
    </div>
  );
}

function DiffLine({ cell, side, tone, parts }: {
  cell: Cell | null;
  side: "before" | "after";
  tone?: "del" | "add";
  parts?: WordPart[];
}) {
  return (
    <div className={`diff-line ${side}${cell ? "" : " empty"}`}>
      <div className="num">{cell?.n}</div>
      <div className={`code${tone ? ` ${tone}` : ""}`}>
        {parts ? parts.map(({ text, changed }, index) => (
          changed ? <mark key={index}>{text}</mark> : <Fragment key={index}>{text}</Fragment>
        )) : cell?.text}
      </div>
    </div>
  );
}
