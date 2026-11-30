// @vitest-environment jsdom

import { getCurrentWindow } from "@tauri-apps/api/window";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useWindowFullscreen } from "./useWindowFullscreen";

const { isFullscreen, onResized } = vi.hoisted(() => ({
  isFullscreen: vi.fn<() => Promise<boolean>>(),
  onResized: vi.fn<(handler: () => void) => Promise<() => void>>(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({ isFullscreen, onResized })),
}));

let view: Root;
const classes = document.documentElement.classList;

function Harness() {
  useWindowFullscreen();
  return null;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  view = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(() => view.unmount());
  vi.unstubAllGlobals();
});

it("Tauri 外ではウィンドウ API を呼ばない", async () => {
  await act(() => view.render(<Harness />));
  expect(getCurrentWindow).not.toHaveBeenCalled();
  expect(classes.contains("is-fullscreen")).toBe(false);
});

it("初期状態とリサイズ後の全画面状態を反映し、解除時にリスナーとクラスを片付ける", async () => {
  vi.stubGlobal("isTauri", true);
  const unlisten = vi.fn();
  onResized.mockResolvedValue(unlisten);
  isFullscreen.mockResolvedValue(true);

  await act(() => view.render(<Harness />));
  expect(classes.contains("is-fullscreen")).toBe(true);

  const resized = onResized.mock.calls[0][0];
  isFullscreen.mockResolvedValue(false);
  await act(() => resized());
  expect(classes.contains("is-fullscreen")).toBe(false);

  isFullscreen.mockResolvedValue(true);
  await act(() => resized());
  expect(classes.contains("is-fullscreen")).toBe(true);

  await act(() => view.render(null));
  expect(unlisten).toHaveBeenCalledOnce();
  expect(classes.contains("is-fullscreen")).toBe(false);
});

it("登録完了前にアンマウントしてもリスナーを解除する", async () => {
  vi.stubGlobal("isTauri", true);
  const unlisten = vi.fn();
  let finishRegistration!: (stop: () => void) => void;
  onResized.mockReturnValue(new Promise((resolve) => { finishRegistration = resolve; }));

  await act(() => view.render(<Harness />));
  await act(() => view.render(null));
  await act(() => finishRegistration(unlisten));

  expect(unlisten).toHaveBeenCalledOnce();
  expect(isFullscreen).not.toHaveBeenCalled();
});
