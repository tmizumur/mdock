import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";

export function useWindowFullscreen() {
  useEffect(() => {
    if (!isTauri()) return;

    const win = getCurrentWindow();
    const classes = document.documentElement.classList;
    let active = true;
    let request = 0;
    let unlisten: UnlistenFn | undefined;

    async function syncFullscreen() {
      if (!active) return;
      const currentRequest = ++request;
      const fullscreen = await win.isFullscreen().catch(() => undefined);
      if (active && currentRequest === request && fullscreen !== undefined) {
        classes.toggle("is-fullscreen", fullscreen);
      }
    }

    async function subscribe() {
      const stop = await win.onResized(syncFullscreen).catch(() => undefined);
      if (!active) {
        stop?.();
        return;
      }
      unlisten = stop;
      await syncFullscreen();
    }

    void subscribe();
    return () => {
      active = false;
      unlisten?.();
      classes.remove("is-fullscreen");
    };
  }, []);
}
