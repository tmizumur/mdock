import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { norm } from "./api";

/** M: 変更 / A: 新規（ステージ済み） / U: 未追跡 / C: 競合 / I: 無視 */
export type GitMark = "M" | "A" | "U" | "C" | "I";
type GitEntry = { path: string; mark: GitMark; dir: boolean };

type GitStatus = { branch: string; entries: GitEntry[]; modified: number; added: number };
const gitStatus = (root: string, includeEntries: boolean, includeCounts: boolean) => invoke<GitStatus | null>("git_status", { root, includeEntries, includeCounts });

/** フォルダに付ける色の強さ（中に複数の状態があるときは強いほう） */
const RANK: Record<GitMark, number> = { I: 0, U: 1, A: 2, M: 3, C: 4 };

export type GitLookup = {
  /** ファイル・フォルダの状態。フォルダは「中に変更を含む」ときも返す（folder: true） */
  get: (path: string) => { mark: GitMark; folder: boolean } | undefined;
};

const EMPTY: GitLookup = { get: () => undefined };

function buildLookup(root: string, list: GitEntry[]): GitLookup {
  const base = norm(root).replace(/\/$/, "");
  const files = new Map<string, GitMark>();
  /** 未追跡・無視されたフォルダ（中身もすべて同じ） */
  const whole = new Map<string, GitMark>();
  /** 変更を含むフォルダ */
  const parents = new Map<string, GitMark>();
  for (const e of list) {
    const p = norm(e.path);
    (e.dir ? whole : files).set(p, e.mark);
    if (e.mark === "I") continue;
    for (let d = p.slice(0, p.lastIndexOf("/")); d.length > base.length; d = d.slice(0, d.lastIndexOf("/"))) {
      const cur = parents.get(d);
      if (cur && RANK[cur] >= RANK[e.mark]) break; // 上のフォルダも同じかそれより強い印が付いている
      parents.set(d, e.mark);
    }
  }
  return {
    get(path) {
      const p = norm(path);
      const own = files.get(p) ?? whole.get(p);
      if (own) return { mark: own, folder: false };
      // 未追跡・無視されたフォルダの中
      if (whole.size) {
        for (let d = p.slice(0, p.lastIndexOf("/")); d.length > base.length; d = d.slice(0, d.lastIndexOf("/"))) {
          const m = whole.get(d);
          if (m) return { mark: m, folder: false };
        }
      }
      const m = parents.get(p);
      return m ? { mark: m, folder: true } : undefined;
    },
  };
}

const REFRESH_DELAY_MS = 80;
const BURST_INTERVAL_MS = 1000;

/** ファイルの変更が続く間は読み直しをまとめ、前回の完了から 1 秒空ける。.git の変更も対象。 */
export function useGitStatus(root: string | null, enabled: boolean, counts: boolean) {
  const [status, setStatus] = useState<(GitStatus & { root: string }) | null>(null);

  useEffect(() => {
    if (!root) return;
    let alive = true;
    let running = false;
    let lastChange = -Infinity;
    let lastFinish = -Infinity;
    let changeAt = Infinity;
    let focusAt = Infinity;
    let burst = false;
    let timer: number | undefined;
    const run = async () => {
      changeAt = Infinity;
      focusAt = Infinity;
      burst = false;
      running = true;
      try {
        const status = await gitStatus(root, enabled, counts);
        // 前と同じ結果なら置き換えない（ツリーを描き直さない）
        if (alive)
          setStatus((prev) =>
            status && prev?.root === root && prev.branch === status.branch && prev.modified === status.modified && prev.added === status.added && JSON.stringify(prev.entries) === JSON.stringify(status.entries)
              ? prev
              : status && { root, ...status },
          );
      } catch (e) {
        console.warn("git status", e);
      } finally {
        running = false;
        lastFinish = Date.now();
        if (alive) arm();
      }
    };
    const arm = () => {
      window.clearTimeout(timer);
      const nextChange = burst ? Math.max(changeAt, lastFinish + BURST_INTERVAL_MS) : changeAt;
      const next = Math.min(nextChange, focusAt);
      if (!running && Number.isFinite(next)) timer = window.setTimeout(run, Math.max(0, next - Date.now()));
    };
    const onChange = () => {
      const now = Date.now();
      const continued = now - lastChange < BURST_INTERVAL_MS;
      lastChange = now;
      if (!Number.isFinite(changeAt) || (continued && !burst)) {
        changeAt = Math.min(changeAt, now + REFRESH_DELAY_MS);
        burst = continued;
        arm();
      }
    };
    run();
    // ウィンドウに戻ってきたときも確認する（取りこぼし対策）
    const uns = [listen("fs-change", onChange), getCurrentWindow().onFocusChanged(({ payload }) => {
      if (!payload) return;
      focusAt = Math.min(focusAt, Date.now() + REFRESH_DELAY_MS);
      arm();
    })];
    return () => {
      alive = false;
      window.clearTimeout(timer);
      uns.forEach((u) => u.then((f) => f()));
    };
  }, [root, enabled, counts]);

  return useMemo(() => ({
    branch: status?.root === root ? status.branch : null,
    modified: status?.root === root ? status.modified : 0,
    added: status?.root === root ? status.added : 0,
    lookup: enabled && status?.root === root ? buildLookup(status.root, status.entries) : EMPTY,
  }), [status, root, enabled]);
}
