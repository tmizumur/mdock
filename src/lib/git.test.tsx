// @vitest-environment jsdom

import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGitStatus } from "./git";

const status = { branch: "main", entries: [], modified: 2, added: 1 };
const readStatus = vi.fn();
let host: HTMLElement;
let root: Root;

function Harness() {
  const git = useGitStatus("/work", true, true);
  return <output>{git.branch} {git.modified} {git.added}</output>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  readStatus.mockReset().mockResolvedValue(status);
  mockIPC((command, args) => command === "git_status" ? readStatus(args) : undefined, { shouldMockEvents: true });
  mockWindows("main");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = () => act(async () => root.render(<Harness />));
const change = () => act(() => emit("fs-change", { paths: ["/work/.git/index"], rescan: false }));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it("単発の通知は 80ms 後に反映し、100ms ごとの通知が続く間は約 1 秒おきにまとめる", async () => {
  await show();
  expect(host.textContent).toBe("main 2 1");
  expect(readStatus).toHaveBeenCalledOnce();
  await change();
  await advance(79);
  expect(readStatus).toHaveBeenCalledOnce();
  await advance(1);
  expect(readStatus).toHaveBeenCalledTimes(2);

  await advance(1000);
  readStatus.mockClear();
  for (let i = 0; i < 30; i++) {
    await change();
    await advance(100);
  }
  expect(readStatus).toHaveBeenCalledTimes(3);
  readStatus.mockResolvedValue({ ...status, modified: 3 });
  await advance(1000);
  expect(readStatus).toHaveBeenCalledTimes(4);
  expect(host.textContent).toBe("main 3 1");
  await advance(2000);
  expect(readStatus).toHaveBeenCalledTimes(4);
});

it("長い読み直しの間も重ねて起動せず、通知が続いていれば完了から 1 秒空ける", async () => {
  let finish!: (value: typeof status) => void;
  readStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await show();
  await change();
  await advance(150);
  await change();
  await advance(1500);
  expect(readStatus).toHaveBeenCalledOnce();

  await act(async () => finish(status));
  await advance(999);
  expect(readStatus).toHaveBeenCalledOnce();
  await advance(1);
  expect(readStatus).toHaveBeenCalledTimes(2);
  await advance(1000);
  expect(readStatus).toHaveBeenCalledTimes(2);
});
