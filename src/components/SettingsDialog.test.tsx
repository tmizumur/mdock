// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { DEFAULT_SETTINGS, readSettings, SettingsProvider, type Settings } from "../lib/settings";
import SettingsDialog from "./SettingsDialog";

vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn(async () => "0.1.0") }));
vi.mock("./UpdateButton", () => ({ checkForUpdateNow: vi.fn() }));

async function withSettingsDialog(check: (container: HTMLDivElement) => void | Promise<void>, initial?: Settings) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const dialog = HTMLDialogElement.prototype;
  const methods = ["showModal", "close"] as const;
  for (const method of methods) {
    if (!dialog[method]) Object.defineProperty(dialog, method, { value: vi.fn(), configurable: true });
  }
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    const view = <SettingsDialog onClose={vi.fn()} />;
    await act(() => root.render(initial ? <SettingsProvider initial={initial}>{view}</SettingsProvider> : view));
    await check(container);
  } finally {
    await act(() => root.unmount());
    for (const method of methods) {
      if (vi.isMockFunction(dialog[method])) Reflect.deleteProperty(dialog, method);
    }
    vi.unstubAllGlobals();
  }
}

it("設定にファイルとフォルダを開くキー、タブとウインドウを閉じるキーを表示する", async () => {
  await withSettingsDialog((container) => {
    const shortcuts = [...container.querySelectorAll("nav button")]
      .find((button) => button.textContent === "ショートカット");
    expect(shortcuts).toBeDefined();
    act(() => { shortcuts?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    const rows = [...container.querySelectorAll("dt")].map((label) => [
      label.nextElementSibling?.querySelector("kbd")?.textContent,
      label.textContent,
    ]);
    expect(rows).toContainEqual(["⌘ O", "ファイルを開く"]);
    expect(rows).toContainEqual(["⌘ ⇧ O", "フォルダを開く"]);
    expect(rows).toContainEqual(["⌘ W", "タブを閉じる（タブがなければウインドウを閉じる）"]);
    expect(rows).toContainEqual(["⌘ ⇧ W", "ウインドウを閉じる"]);
  });
});

it("ネット上の画像は旧設定では押したときだけ読み込み、切り替えを保存する", async () => {
  let json = JSON.stringify({ fontSize: 17 });
  mockIPC((command, args) => {
    if (command === "load_settings") return json;
    if (command === "save_settings") json = (args as { json: string }).json;
  }, { shouldMockEvents: true });
  try {
    await withSettingsDialog(async (container) => {
      const [onClick, always] = container.querySelectorAll<HTMLButtonElement>('[aria-label="ネット上の画像"] button');
      expect(onClick.textContent).toBe("押したら読み込む（標準）");
      expect(onClick.getAttribute("aria-pressed")).toBe("true");
      expect(always.textContent).toBe("いつも読み込む");
      await act(() => always.click());
      expect(always.getAttribute("aria-pressed")).toBe("true");
      expect(await readSettings()).toMatchObject({ fontSize: 17, remoteImages: "always" });
    }, await readSettings());

    json = JSON.stringify({ remoteImages: "unknown" });
    expect((await readSettings()).remoteImages).toBe("on-click");
  } finally {
    clearMocks();
  }
});

it("ファイル設定に既定でオンの「仮のタブを使う」スイッチを表示する", async () => {
  expect(DEFAULT_SETTINGS.previewTabs).toBe(true);
  await withSettingsDialog((container) => {
    const files = [...container.querySelectorAll<HTMLButtonElement>("nav button")].find((button) => button.textContent === "ファイル");
    act(() => files?.click());
    const label = [...container.querySelectorAll("label")].find((el) => el.textContent === "仮のタブを使う");
    const control = label?.control as HTMLInputElement | undefined;
    expect(control?.getAttribute("role")).toBe("switch");
    expect(control?.checked).toBe(true);
  });
});
