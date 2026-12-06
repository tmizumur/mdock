// @vitest-environment jsdom

import type { Channel } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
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
import { useLiveReload } from "./useLiveReload";
import { usePersist, useRestoreSession } from "./useSession";
import { useWorkspace } from "./useWorkspace";

vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn() }));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));

const openFolder = vi.fn();
const folder = { openFolder, root: null, rootRef: { current: null }, treeRef: { current: [] }, folderLoadRef: { current: null }, setTree: vi.fn() };
const download = vi.fn(async () => {});
const install = vi.fn(async () => {});
const relaunch = vi.fn();
const destroy = vi.fn();
const quit = vi.fn();
const registerListener = vi.fn();
const answerExit = vi.fn();
const cancelExit = vi.fn();
const readDocument = vi.fn<(path: string) => Promise<void> | undefined>();
const writeDocument = vi.fn();
const writeSession = vi.fn();
const writeScrolls = vi.fn();
const commitSessions = vi.fn();
const windows = new Map<HTMLElement, Root>();

const channels = new Map<string, Channel<ExitEvent>>();
const saved = new Map<string, string>();
const staged = new Map<string, string>();
const savedScrolls = new Map<string, string>();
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
  useLiveReload(session.ready, folder, workspace);
  const { exiting, scheduleScrollPersist } = usePersist(session, folder, workspace, setError);
  const tab = activeTab(workspace.ws.panes.p0);
  return (
    <>
      <main inert={exiting}>
        {updater && <UpdateButton />}
        <output>{tab?.kind === "doc" ? tab.content : ""}</output>
        <span data-position>{tab && JSON.stringify(workspace.scrolls.current.get(tab.id))}</span>
        <button onClick={() => {
          if (!tab) return;
          workspace.scrolls.current.set(tab.id, tab.kind === "doc" ? 240 : { top: 240, rowKey: "left:10", offset: 12 });
          scheduleScrollPersist();
        }}>スクロール</button>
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
      case "load_session_scrolls":
        return savedScrolls.get(currentWindow) ?? null;
      case "save_session_scrolls": {
        const { json } = args as { json: string };
        writeScrolls(currentWindow, json);
        savedScrolls.set(currentWindow, json);
        break;
      }
      case "read_text": {
        const info = { text: "保存済み", encoding: "UTF-8", bom: false, lossy: false, diskStamp: { mtime: 1, size: 12 } };
        return readDocument((args as { path: string }).path)?.then(() => info) ?? info;
      }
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
  savedScrolls.clear();
  clearMocks();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["doc", "diff"] as const)("%s のスクロールだけでは下書きのファイルを書き直さず、次回も位置を復元する", async (kind) => {
  sessionFor("main", "保存しておく下書き");
  const s = JSON.parse(saved.get("main")!) as Session;
  s.panes.p0.tabs.push({ kind: "diff", left: "/left.md", right: "/right.md", scroll: 0 });
  s.panes.p0.active = kind === "doc" ? 0 : 1;
  saved.set("main", JSON.stringify(s));
  const view = await mount("main");
  await act(() => vi.advanceTimersByTimeAsync(40));
  await act(() => vi.advanceTimersByTimeAsync(400));
  const before = saved.get("main");
  const position = kind === "doc" ? 240 : { top: 240, rowKey: "left:10", offset: 12 };
  const positions = kind === "doc" ? [position, 0] : [0, position];
  expect(before).toContain("保存しておく下書き");
  expect(writeSession).toHaveBeenCalledOnce();

  await click(view, "スクロール");
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(writeSession).toHaveBeenCalledOnce();
  expect(saved.get("main")).toBe(before);
  expect(writeScrolls).toHaveBeenCalledOnce();
  expect(JSON.parse(savedScrolls.get("main")!)).toEqual({ key: JSON.parse(before!).scrollKey, panes: { p0: positions } });
  await unmount(view);
  const restored = await mount("main");
  expect(restored.querySelector("[data-position]")?.textContent).toBe(JSON.stringify(position));
});

it("タブ構成が違うときは以前の位置を流用せず、終了時には最新の位置を含める", async () => {
  sessionFor("main");
  const s = JSON.parse(saved.get("main")!) as Session;
  s.scrollKey = "new-order";
  s.panes.p0.tabs[0].scroll = 30;
  saved.set("main", JSON.stringify(s));
  savedScrolls.set("main", JSON.stringify({ key: "old-order", panes: { p0: [900] } }));
  const view = await mount("main");
  expect(view.querySelector("[data-position]")?.textContent).toBe("30");
  await click(view, "スクロール");
  let result!: Promise<boolean>;
  await act(async () => { result = request("quit", "main"); });

  expect(await result).toBe(true);
  expect(JSON.parse(staged.get("main")!).panes.p0.tabs[0].scroll).toBe(240);
  expect(JSON.parse(staged.get("main")!)).not.toHaveProperty("scrollKey");
  expect(writeScrolls).not.toHaveBeenCalled();
});

it("初回の作業状態の保存が失敗しても、以前のキーでスクロール位置を保存できる", async () => {
  sessionFor("main", "保存しておく下書き");
  const s = JSON.parse(saved.get("main")!) as Session;
  s.scrollKey = "previous";
  const original = JSON.stringify({ ...s, panes: { p0: { active: 1, tabs: [null, ...s.panes.p0.tabs] } } });
  saved.set("main", original);
  savedScrolls.set("main", JSON.stringify({ key: s.scrollKey, panes: { p0: [null, 75] } }));
  writeSession.mockImplementationOnce(() => { throw new Error("書き込み権限がありません"); });
  const view = await mount("main");
  expect(view.querySelector("[data-position]")?.textContent).toBe("75");

  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(view.querySelector("[role=status]")?.textContent).toContain("作業状態を保存できませんでした");
  await click(view, "スクロール");
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(writeSession).toHaveBeenCalledOnce();
  expect(saved.get("main")).toBe(original);
  expect(JSON.parse(savedScrolls.get("main")!)).toEqual({ key: s.scrollKey, panes: { p0: [null, 240] } });

  await unmount(view);
  const restored = await mount("main");
  expect(restored.querySelector("[data-position]")?.textContent).toBe("240");
  await act(() => vi.advanceTimersByTimeAsync(400));
  const savedKey = (JSON.parse(saved.get("main")!) as Session).scrollKey;
  expect(savedKey).toBeTruthy();
  expect(savedKey).not.toBe(s.scrollKey);
  await click(restored, "スクロール");
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(JSON.parse(savedScrolls.get("main")!)).toEqual({ key: savedKey, panes: { p0: [240] } });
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

  it("復元待ちの下書きに通知が続いても保存して終了できる", async () => {
    sessionFor("main");
    const s = JSON.parse(saved.get("main")!) as Session;
    const path = "/pending.md";
    s.panes.p0.tabs.push({ path, scroll: 0, mode: "edit", draft: "裏の下書き", draftBase: "保存済み" });
    saved.set("main", JSON.stringify(s));
    let finishRead!: () => void;
    readDocument.mockImplementation((p) => p === path ? new Promise((resolve) => { finishRead = resolve; }) : undefined);
    writeDocument.mockReturnValue({ mtime: 2, size: 12 });
    const view = await mount("main");
    let result!: Promise<boolean>;
    await act(async () => { result = request("quit", "main"); });
    await click(view, "保存");
    expect(readDocument).toHaveBeenCalledWith(path);

    const notify = () => act(() => emit("fs-change", { paths: [path], rescan: false }));
    await notify();
    await act(async () => finishRead());
    expect(writeDocument).not.toHaveBeenCalled();
    await notify();
    await act(async () => finishRead());
    expect(writeDocument).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path, content: "裏の下書き" }));
    expect(readDocument.mock.calls.filter(([p]) => p === path)).toHaveLength(3);
    expect(answerExit).toHaveBeenCalledWith(requestId, true);
    expect(await result).toBe(true);
    expect(staged.get("main")).not.toContain('"draft"');
    await act(async () => finishRead());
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
