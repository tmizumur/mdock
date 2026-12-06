// @vitest-environment jsdom

import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { ask } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUnsavedDialog } from "../components/Dialogs";
import UpdateButton from "../components/UpdateButton";
import type { ExitEvent, ExitRequest } from "../lib/api";
import { activeTab, receiveDocText, type Session } from "../lib/tabs";
import { usePersist, useRestoreSession } from "./useSession";
import { useWorkspace } from "./useWorkspace";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));

const openFolder = vi.fn();
const folder = { openFolder, root: null, rootRef: { current: null } };
const download = vi.fn(async () => {});
const install = vi.fn(async () => {});
const relaunch = vi.fn();
const destroy = vi.fn();
const quit = vi.fn();
const registerListener = vi.fn();
const answerExit = vi.fn();
const cancelExit = vi.fn();
const writeDocument = vi.fn();
const writeSession = vi.fn();
const commitSessions = vi.fn();
const windows = new Map<HTMLElement, Root>();

const channels = new Map<string, Channel<ExitEvent>>();
const saved = new Map<string, string>();
const staged = new Map<string, string>();
let currentWindow: string;
let requestId: number;
let onReply: (approved: boolean) => void;
let onCancel: () => void;

function send(label: string, message: ExitEvent) {
  currentWindow = label;
  channels.get(label)!.onmessage(message);
}

// Tauri との境界で確認を順番に送り、画面から実際に返った結果で次の操作を決める。
function request(kind: ExitRequest["kind"], ...labels: string[]) {
  const id = ++requestId;
  return new Promise<boolean>((resolve) => {
    function next() {
      const label = labels.shift();
      if (label) send(label, { type: "prepare", id, kind });
      else {
        if (kind === "window") destroy();
        if (kind === "quit") quit();
        resolve(true);
      }
    }
    onCancel = () => {
      staged.clear();
      for (const label of channels.keys()) send(label, { type: "resume", id });
      resolve(false);
    };
    onReply = (approved) => {
      if (approved) next();
      else onCancel();
    };
    next();
  });
}

function Harness({ updater }: { updater: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const { ask, dialog } = useUnsavedDialog();
  const workspace = useWorkspace(ask, setError);
  const session = useRestoreSession(folder, workspace);
  const { exiting } = usePersist(session, folder, workspace, setError);
  const tab = activeTab(workspace.ws.panes.p0);
  return (
    <>
      <main inert={exiting}>
        {updater && <UpdateButton />}
        <output>{tab?.kind === "doc" ? tab.content : ""}</output>
        <button onClick={() => workspace.updateActiveTab("p0", (t) => t.kind === "doc" ? { ...t, content: "最後の自動保存以降の下書き" } : t)}>編集</button>
        <button onClick={() => workspace.updateActiveTab("p0", (t) => t.kind === "doc" ? { ...t, bom: true, savedBom: false } : t)}>BOM を編集</button>
        <button onClick={() => workspace.updateActiveTab("p0", (t) => t.kind === "doc" ? receiveDocText(t, {
          text: t.saved, bom: false, encoding: "UTF-8", lossy: false, diskStamp: { mtime: 2, size: 12 },
        }) : t)}>監視で更新</button>
        {error && <p role="status">{error}</p>}
      </main>
      {dialog}
    </>
  );
}

function sessionFor(label: string, draft?: string) {
  const session: Session = {
    version: 4,
    root: null,
    layout: { type: "pane", id: "p0" },
    activePane: "p0",
    panes: { p0: { active: 0, tabs: [{ path: `/${label}.md`, scroll: 0, mode: "edit", draft, draftBase: "保存済み" }] } },
  };
  saved.set(label, JSON.stringify(session));
}

async function mount(label: string, updater = false) {
  currentWindow = label;
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  windows.set(node, root);
  await act(async () => root.render(<Harness updater={updater} />));
  return node;
}

async function unmount(node: HTMLElement) {
  await act(() => windows.get(node)!.unmount());
  node.remove();
  windows.delete(node);
}

async function click(node: HTMLElement, text: string) {
  const button = [...node.querySelectorAll("button")].find((b) => b.textContent === text);
  if (!button) throw new Error(`「${text}」ボタンが見つかりません`);
  await act(async () => button.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.resetAllMocks();
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
  requestId = 0;
  mockIPC((command, args) => {
    switch (command) {
      case "register_exit_listener":
        registerListener();
        channels.set(currentWindow, (args as { handler: Channel<ExitEvent> }).handler);
        break;
      case "load_session":
        return saved.get(currentWindow) ?? null;
      case "read_text":
        return { text: "保存済み", encoding: "UTF-8", bom: false, lossy: false, diskStamp: { mtime: 1, size: 12 } };
      case "write_text":
        return writeDocument(args);
      case "save_session": {
        const { json, requestId } = args as { json: string; requestId?: number };
        writeSession(currentWindow, requestId);
        (requestId === undefined ? saved : staged).set(currentWindow, json);
        break;
      }
      case "exit_window_ready": {
        const { id, approved } = args as { id: number; approved: boolean };
        if (id === requestId) {
          answerExit(id, approved);
          onReply(approved);
        }
        break;
      }
      case "cancel_app_exit":
        expect(args).toEqual({ id: requestId });
        cancelExit(requestId);
        onCancel();
        break;
      case "prepare_app_exit":
        expect(args).toEqual({ updateVersion: "0.2.0" });
        return request("restart", currentWindow).then((approved) => {
          if (!approved) return null;
          try {
            commitSessions();
            return requestId;
          } catch (error) {
            onCancel();
            throw error;
          }
        });
      case "relaunch_after_update":
        return relaunch(args);
    }
  }, { shouldMockEvents: true });
  mockWindows("main", "second");
});

afterEach(async () => {
  for (const node of windows.keys()) await unmount(node);
  channels.clear();
  saved.clear();
  staged.clear();
  clearMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ウインドウを閉じる・終了する・更新して再起動する", () => {
  it("赤いボタンから閉じるとき文書を保存できなければ、ウインドウと下書きを残す", async () => {
    sessionFor("second", "編集中の下書き");
    const view = await mount("second");
    writeDocument.mockImplementation(() => { throw { code: "permission_denied" }; });
    let result!: Promise<boolean>;
    await act(async () => { result = request("window", "second"); });
    await click(view, "保存");

    expect(await result).toBe(false);
    expect(writeDocument).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    expect(view.querySelector("output")?.textContent).toBe("編集中の下書き");
    expect(view.querySelector("[role=status]")?.textContent).toContain("保存できませんでした");
    expect(view.querySelector("main")?.hasAttribute("inert")).toBe(false);
  });

  it("2枚目で終了を取り消すと、確認中に再読み込みした1枚目にも下書きが復元される", async () => {
    sessionFor("main", "自動保存した下書き");
    sessionFor("second", "2枚目の下書き");
    const first = await mount("main");
    const second = await mount("second");
    await click(first, "編集");
    let result!: Promise<boolean>;
    await act(async () => { result = request("quit", "main", "second"); });
    await click(first, "保存しない");
    expect(staged.get("main")).toBeDefined();
    expect(staged.get("main")).not.toContain('"draft"');
    expect(second.querySelector("dialog[open]")).toBeTruthy();

    await unmount(first);
    const restored = await mount("main");
    currentWindow = "second";
    await click(second, "キャンセル");

    expect(await result).toBe(false);
    expect(quit).not.toHaveBeenCalled();
    expect(restored.querySelector("output")?.textContent).toBe("最後の自動保存以降の下書き");
    expect(restored.querySelector("main")?.hasAttribute("inert")).toBe(false);
  });

  it.each([["window", "閉じる"], ["quit", "終了"]] as const)("%sで作業状態を書けないときは終了するかを選べる", async (kind, okLabel) => {
    sessionFor("main");
    const view = await mount("main");
    writeSession.mockImplementation(() => { throw new Error("書き込み権限がありません"); });
    vi.mocked(ask).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    let result!: Promise<boolean>;
    await act(async () => { result = request(kind, "main"); });
    expect(await result).toBe(false);
    expect(destroy).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(view.querySelector("dialog")).toBeNull();
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("作業状態を保存できませんでした"), expect.objectContaining({ okLabel }));

    await act(async () => { result = request(kind, "main"); });
    expect(await result).toBe(true);
    expect(kind === "window" ? destroy : quit).toHaveBeenCalledOnce();
  });

  it("更新前にセッションを書けなければインストールも再起動もしない", async () => {
    sessionFor("main");
    vi.mocked(check).mockResolvedValue({ version: "0.2.0", currentVersion: "0.1.0", download, install } as unknown as Update);
    writeSession.mockImplementation((_label, id) => {
      if (id !== undefined) throw new Error("書き込み権限がありません");
    });
    const view = await mount("main", true);
    await click(view, "v0.2.0 に更新");
    await click(view, "更新して再起動");

    expect(download).toHaveBeenCalledOnce();
    expect(writeSession).toHaveBeenNthCalledWith(1, "main", undefined);
    expect(writeSession).toHaveBeenNthCalledWith(2, "main", requestId);
    expect(commitSessions).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(view.querySelector("[role=status]")?.textContent).toContain("作業状態を保存できませんでした");
    expect(view.querySelector("main")?.hasAttribute("inert")).toBe(false);
  });

  it("セッションを確定してから更新をインストールして再起動する", async () => {
    sessionFor("main");
    vi.mocked(check).mockResolvedValue({ version: "0.2.0", currentVersion: "0.1.0", download, install } as unknown as Update);
    const view = await mount("main", true);
    await click(view, "v0.2.0 に更新");
    await click(view, "更新して再起動");

    expect(download).toHaveBeenCalledBefore(writeSession);
    expect(writeSession).toHaveBeenCalledBefore(commitSessions);
    expect(commitSessions).toHaveBeenCalledBefore(install);
    expect(install).toHaveBeenCalledBefore(relaunch);
    expect(relaunch).toHaveBeenCalledExactlyOnceWith({ id: requestId });
  });

  it.each(["確定", "インストール"] as const)("%sに失敗すると再起動せず、確定前の下書きを保持する", async (step) => {
    sessionFor("main", "自動保存した下書き");
    vi.mocked(check).mockResolvedValue({ version: "0.2.0", currentVersion: "0.1.0", download, install } as unknown as Update);
    const failure = new Error(`${step}に失敗しました`);
    if (step === "確定") commitSessions.mockImplementationOnce(() => { throw failure; });
    else install.mockRejectedValueOnce(failure);
    const view = await mount("main", true);
    await click(view, "編集");
    await click(view, "v0.2.0 に更新");
    await click(view, "更新して再起動");
    await click(view, "保存しない");

    expect(commitSessions).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledTimes(step === "確定" ? 0 : 1);
    expect(cancelExit).toHaveBeenCalledTimes(step === "確定" ? 0 : 1);
    expect(relaunch).not.toHaveBeenCalled();
    expect(saved.get("main")).toContain("最後の自動保存以降の下書き");
    expect(view.querySelector("output")?.textContent).toBe("最後の自動保存以降の下書き");
    expect(view.querySelector(".update-error")?.textContent).toContain(failure.message);
    expect(view.querySelector("main")?.hasAttribute("inert")).toBe(false);
  });

  it("自動保存に失敗すると画面に知らせ、次の編集では再試行する", async () => {
    sessionFor("main", "自動保存した下書き");
    writeSession.mockImplementationOnce(() => { throw new Error("書き込み権限がありません"); });
    const view = await mount("main");
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(view.querySelector("[role=status]")?.textContent).toContain("作業状態を保存できませんでした");
    expect(saved.get("main")).toContain("自動保存した下書き");
    await click(view, "編集");
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(saved.get("main")).toContain("最後の自動保存以降の下書き");
  });

  it("終了リスナーの登録に失敗しても再登録して確認を受け取れる", async () => {
    sessionFor("main", "編集中の下書き");
    registerListener.mockImplementationOnce(() => { throw new Error("登録エラー"); });
    const view = await mount("main");
    expect(view.querySelector("[role=status]")?.textContent).toContain("終了の確認を準備できませんでした");
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(registerListener).toHaveBeenCalledTimes(2);
    let result!: Promise<boolean>;
    await act(async () => { result = request("quit", "main"); });
    await click(view, "キャンセル");
    expect(await result).toBe(false);
  });

  it("返答も取り消しの送信も失敗しても、期限切れの後で終了を再試行できる", async () => {
    sessionFor("main", "編集中の下書き");
    const view = await mount("main");
    const disconnected = () => { throw new Error("通信エラー"); };
    answerExit.mockImplementationOnce(disconnected);
    cancelExit.mockImplementationOnce(disconnected);
    let result!: Promise<boolean>;
    await act(async () => { result = request("quit", "main"); });
    await click(view, "保存しない");
    expect(answerExit).toHaveBeenCalledWith(requestId, true);
    expect(cancelExit).toHaveBeenCalledWith(requestId);
    await act(async () => { onCancel(); });
    expect(await result).toBe(false);
    expect(saved.get("main")).toContain("編集中の下書き");
    await act(async () => { result = request("quit", "main"); });
    await click(view, "保存しない");
    expect(await result).toBe(true);
  });

  it("確認中に期限が切れたらダイアログを閉じ、下書きを残して次の確認を開ける", async () => {
    sessionFor("main", "編集中の下書き");
    const view = await mount("main");
    await act(async () => { void request("quit", "main"); });
    expect(view.querySelector("dialog[open]")).toBeTruthy();
    await act(async () => { onCancel(); });
    expect(view.querySelector("dialog")).toBeNull();
    expect(view.querySelector("output")?.textContent).toBe("編集中の下書き");
    expect(view.querySelector("main")?.hasAttribute("inert")).toBe(false);
    await act(async () => { void request("quit", "main"); });
    expect(view.querySelector("dialog[open]")).toBeTruthy();
    await click(view, "キャンセル");
  });

  it.each([
    ["監視で更新", true], ["編集", false], ["BOM を編集", false],
  ] as const)("確認中に「%s」が起きた後の下書きが一致するときだけ破棄する", async (change, approved) => {
    sessionFor("main", "編集中の下書き");
    const view = await mount("main");
    let result!: Promise<boolean>;
    await act(async () => { result = request("quit", "main"); });
    await click(view, change);
    await click(view, "保存しない");
    expect(await result).toBe(approved);
    if (approved) {
      expect(staged.get("main")).toBeDefined();
      expect(staged.get("main")).not.toContain('"draft"');
    } else {
      expect(quit).not.toHaveBeenCalled();
      expect(view.querySelector("[role=status]")?.textContent).toContain("確認中に未保存の変更がありました");
    }
  });
});
