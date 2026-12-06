import { useEffect, useRef, useState } from "react";
import { loadMathStyles } from "../lib/markdown";
import type { MarkdownJob, MarkdownRequest, MarkdownResponse, MarkdownResult, ParsedChunk } from "../lib/markdownWorker";

const WORKER_LIMIT_MS = 15_000;

/** 同じ文書の解析は一度に一つ。処理中に届いた本文は最新のものを次に解析する。 */
export function useMarkdownWorker<T>(job: MarkdownJob | undefined, identity: string | undefined, snapshot?: T) {
  const [failed, setFailed] = useState(() => new Set<typeof identity>());
  const [completed, setCompleted] = useState<{ identity: typeof identity; source: string; result: MarkdownResult; snapshot?: T }>();
  const latest = useRef({ job, snapshot });
  const wake = useRef<() => void>(undefined);
  latest.current = { job, snapshot };
  const enabled = !!job && !failed.has(identity) && typeof Worker !== "undefined";

  useEffect(() => {
    setCompleted(undefined);
    if (!enabled) return;
    const markFailed = () => setFailed((previous) => new Set(previous).add(identity));
    let worker: Worker;
    try {
      worker = new Worker(new URL("../lib/markdown.worker.ts", import.meta.url), { type: "module" });
    } catch {
      markFailed();
      return;
    }
    let active = true;
    let nextId = 0;
    let running: { request: MarkdownRequest; snapshot?: T } | undefined;
    let submitted: MarkdownJob | undefined;
    let previous: ParsedChunk[] = [];
    let timer: number | undefined;
    const mathColor = latest.current.job?.kind === "preview"
      ? getComputedStyle(document.documentElement).getPropertyValue("--danger").trim() : undefined;
    const close = () => {
      if (!active) return;
      active = false;
      window.clearTimeout(timer);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    };
    const fail = () => {
      if (!active) return;
      close();
      markFailed();
    };
    const run = () => {
      const { job: next, snapshot } = latest.current;
      if (!active || running || !next || next === submitted) return;
      submitted = next;
      const job = next.kind === "preview" ? { ...next, mathColor } : next;
      const request = { id: ++nextId, job };
      running = { request, snapshot };
      timer = window.setTimeout(fail, WORKER_LIMIT_MS);
      try {
        worker.postMessage(request);
      } catch {
        fail();
      }
    };
    worker.onmessage = async ({ data }: MessageEvent<MarkdownResponse>) => {
      if (!active || running?.request.id !== data.id) return;
      const { request, snapshot } = running;
      if (data.kind === "error" || data.kind !== request.job.kind) {
        fail();
        return;
      }
      window.clearTimeout(timer);
      const { source } = request.job;
      let result: MarkdownResult = data;
      if (data.kind === "preview") {
        previous = [...previous.slice(0, data.reuse), ...data.chunks];
        result = { kind: "preview", chunks: previous, math: data.math };
        if (data.math) await loadMathStyles().catch((e) => console.warn("katex", e));
      }
      if (!active) return;
      setCompleted({ identity, source, result, snapshot });
      running = undefined;
      run();
    };
    worker.onerror = fail;
    worker.onmessageerror = fail;
    wake.current = run;
    run();
    return () => {
      wake.current = undefined;
      close();
    };
  }, [enabled, identity]);

  useEffect(() => { wake.current?.(); }, [job]);

  return { enabled, completed: enabled && completed?.identity === identity ? completed : undefined };
}
