import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loadReadVersion, rememberReadVersion, type ReadVersionWrite } from "../lib/api";
import { activeTab, isDirty } from "../lib/tabs";
import type { Workspace } from "../lib/workspace";

const MAX_VERSION_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const canStore = (text: string) => text.length <= MAX_VERSION_BYTES && encoder.encode(text).length <= MAX_VERSION_BYTES;

const readVersionMessages = {
  stored: "前回読んだ版がありません。",
  too_large: "ファイルが大きすぎるため、前回読んだ版を記録できません（上限は UTF-8 で 1 MiB です）。",
  write_failed: "前回読んだ版を記録できませんでした。",
};
const readFailure = (error: unknown) => typeof error === "string" ? error : "前回読んだ版を読み込めませんでした。";
export type PreviousReadVersion = { text: string } | { message: string };
type Reading = { text: string; write: Promise<ReadVersionWrite>; previous: Promise<PreviousReadVersion> };
const fromWrite = ({ previous, status, notice }: ReadVersionWrite): PreviousReadVersion => previous !== null
  ? { text: previous } : { message: notice ?? readVersionMessages[status] };

async function recordVersion(path: string, text: string, viewedAt: number): Promise<ReadVersionWrite> {
  if (!canStore(text)) {
    try {
      return { previous: await loadReadVersion(path), status: "too_large" };
    } catch (error) {
      return { previous: null, status: "too_large", notice: readFailure(error) };
    }
  }
  try {
    return await rememberReadVersion(path, text, viewedAt);
  } catch (error) {
    console.warn("read version", error);
    const previous = await loadReadVersion(path).catch(() => null);
    return { previous: previous === text ? null : previous, status: "write_failed" };
  }
}

export function useReadVersions(ready: boolean, ws: Workspace, onError: (message: string) => void) {
  const [focused, setFocused] = useState(() => document.hasFocus());
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  const readings = useRef(new Map<string, Reading>());
  const shown = useRef(new Map<string, "doc" | "diff">());
  const lastWrite = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const win = getCurrentWindow();
    let active = true;
    let focusEvent = false;
    const unlisten = win.onFocusChanged(({ payload }) => {
      focusEvent = true;
      if (active) setFocused(payload);
    });
    void unlisten.then(() => win.isFocused()).then((value) => {
      if (active && !focusEvent && typeof value === "boolean") setFocused(value);
    }).catch(() => {});
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    const panes = Object.values(ws.panes);
    const open = new Set(panes.flatMap((p) => p.tabs.flatMap((t) => t.kind === "doc" ? [t.path] : [])));
    for (const path of readings.current.keys()) if (!open.has(path)) readings.current.delete(path);

    const nextShown = new Map<string, "doc" | "diff">();
    if (focused && visible) {
      for (const pane of panes) {
        const tab = activeTab(pane);
        if (tab?.kind === "diff" && tab.comparison === "previous" && !nextShown.has(tab.right)) {
          nextShown.set(tab.right, "diff");
        }
        if (tab?.kind !== "doc" || tab.restore || tab.readError || tab.deleted) continue;
        nextShown.set(tab.path, "doc");
        if (tab.externalReadError || isDirty(tab)) continue;
        const last = readings.current.get(tab.path);
        if (last?.text === tab.saved) {
          if (!shown.current.has(tab.path)) {
            const previous = last.write.then((result) => result.status === "stored" ? { text: last.text } : fromWrite(result));
            readings.current.set(tab.path, { ...last, previous });
          }
          continue;
        }
        const viewedAt = Date.now();
        const text = tab.saved;
        const write = lastWrite.current.then(() => recordVersion(tab.path, text, viewedAt)).then((result) => {
          if (result.notice) onError(result.notice);
          return result;
        });
        lastWrite.current = write;
        // 閲覧中は比較元を保つ。非表示の間に変わった場合は、その直前に記録された版を使う。
        const previous = last && shown.current.get(tab.path) === "doc"
          ? last.previous.then(async (base) => {
            if ("text" in base) return base;
            if ((await last.write).status === "stored") return { text: last.text };
            const result = await write;
            return result.previous !== null || result.status !== "stored" ? fromWrite(result) : base;
          })
          : write.then(fromWrite);
        readings.current.set(tab.path, { text, write, previous });
      }
    }
    shown.current = nextShown;
  }, [ready, ws, focused, visible, onError]);

  const previousVersion = async (path: string, current: string): Promise<PreviousReadVersion> => {
    const last = readings.current.get(path);
    if (last && (shown.current.get(path) === "doc" || last.text === current)) {
      const base = await last.previous;
      if (!("text" in base) && last.text !== current && (await last.write).status === "stored") return { text: last.text };
      return base;
    }
    await lastWrite.current;
    try {
      const previous = await loadReadVersion(path);
      return fromWrite({ previous, status: canStore(current) ? "stored" : "too_large" });
    } catch (error) {
      return { message: readFailure(error) };
    }
  };

  return { previousVersion, flush: useCallback(() => lastWrite.current, []) };
}
