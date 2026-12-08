import { useEffect, useMemo, useState } from "react";
import { type Entry, isSameFile, norm } from "../lib/api";
import { findTreeRevealTarget } from "../lib/fileTree";

export function useTreeRevealTarget(root: string | null, entries: Entry[], request: { path: string } | null) {
  const target = useMemo(() => request ? findTreeRevealTarget(root, entries, request.path) : undefined, [root, entries, request]);
  const [confirmed, setConfirmed] = useState<typeof target>();
  const path = request?.path;
  const exact = path !== undefined && target !== undefined && norm(path) === norm(target.path);

  useEffect(() => {
    if (!path || !target || exact) return;
    let cancelled = false;
    void isSameFile(path, target.path).catch(() => false).then((same) => {
      if (!cancelled && same) setConfirmed(target);
    });
    return () => { cancelled = true; };
  }, [path, target, exact]);

  return exact || confirmed === target ? target : undefined;
}
