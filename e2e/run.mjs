// 実際のアプリ（e2e フィーチャー付きのデバッグビルド）を動かす E2E テスト。
// 「AI が書き換える → 未保存の編集 → 保存 → 再起動」を、画面とディスクの両方で確かめる。
//
//   npm run e2e            ビルドしてから実行
//   npm run e2e -- --no-build   ビルド済みのバイナリで実行
//
// 識別子を com.mdock.app.e2e に変えてビルドし、データ置き場も一時フォルダにするので、
// インストール済みの mdock の設定・ウインドウの状態・作業状態には触れない。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const identifier = "com.mdock.app.e2e";
const binary = join(repo, "src-tauri", "target", "debug", "mdock");
const log = (...args) => console.log("[e2e]", ...args);

if (process.platform !== "darwin") {
  console.error("E2E テストは macOS でだけ動きます。");
  process.exit(1);
}

if (!process.argv.includes("--no-build")) {
  log("e2e フィーチャー付きでビルドしています…");
  const build = spawnSync("npx", [
    "tauri", "build", "--debug", "--no-bundle", "--features", "e2e",
    "--config", JSON.stringify({ identifier, bundle: { createUpdaterArtifacts: false } }),
  ], { cwd: repo, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}
if (!existsSync(binary)) {
  console.error(`バイナリがありません: ${binary}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "mdock-e2e-work-"));
const config = mkdtempSync(join(tmpdir(), "mdock-e2e-config-"));
const note = join(work, "note.md");
const original = "# メモ\n\n最初の本文\n";
const aiText = "# メモ\n\n最初の本文\n\nAI が追記した段落\n";
const humanText = "人が書いた行\n";
writeFileSync(note, original);
writeFileSync(join(config, "session.json"), JSON.stringify({
  version: 4,
  root: work,
  layout: { type: "pane", id: "p0" },
  activePane: "p0",
  panes: { p0: { active: 0, tabs: [{ path: note, mode: "view", scroll: 0 }] } },
}));

const freePort = () => new Promise((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** アプリを起動し、画面で JS を実行できる窓口を返す。 */
async function launch() {
  const port = await freePort();
  const child = spawn(binary, [], {
    env: { ...process.env, MDOCK_E2E_PORT: String(port), MDOCK_E2E_CONFIG_DIR: config },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let socket;
  for (let i = 0; i < 300 && !socket; i++) {
    socket = await new Promise((resolve) => {
      const s = createConnection(port, "127.0.0.1");
      s.once("connect", () => resolve(s));
      s.once("error", () => resolve(undefined));
    });
    if (!socket) await sleep(100);
  }
  if (!socket) throw new Error("アプリの E2E 窓口につながりません");
  socket.setEncoding("utf8");
  const pending = new Map();
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf("\n")) >= 0;) {
      const reply = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  });
  let nextId = 0;
  const run = (js) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, (reply) => reply.ok ? resolve(reply.value) : reject(new Error(String(reply.value))));
    socket.write(JSON.stringify({ id, js }) + "\n");
  });
  const waitFor = async (what, js, timeout = 20000) => {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      try {
        last = await run(js);
        if (last) return last;
      } catch (e) {
        // 画面の読み込み中は eval が失敗することがある。
        last = e.message;
      }
      await sleep(150);
    }
    throw new Error(`${what}: ${timeout / 1000} 秒待っても満たされません（最後の値: ${JSON.stringify(last)}）`);
  };
  return { child, exited, socket, run, waitFor };
}

const preview = `return document.querySelector(".markdown-body")?.innerText ?? "";`;
const editor = `return document.querySelector(".cm-content")?.innerText ?? "";`;
const dirtyMarks = `return document.querySelectorAll(".tab-dirty").length;`;
const key = (k) => `window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, metaKey: true, bubbles: true, cancelable: true })); return true;`;
const disk = () => readFileSync(note, "utf8");
const expect = (what, actual, expected) => {
  if (actual !== expected) throw new Error(`${what}: ${JSON.stringify(actual)} ではなく ${JSON.stringify(expected)} のはず`);
  log("OK", what);
};

let app;
let failed = false;
try {
  app = await launch();
  await app.waitFor("前回のタブを開き直す", `${preview.replace("return ", "const t = ")}; return t.includes("最初の本文");`);
  log("OK 前回のタブを開き直す");

  // 1. AI（外部のプロセス）がファイルを書き換える → プレビューが自動で追従する
  writeFileSync(note, aiText);
  await app.waitFor("AI の書き換えがプレビューに出る", `${preview.replace("return ", "const t = ")}; return t.includes("AI が追記した段落");`);
  expect("書き換えだけでは未保存にならない", await app.run(dirtyMarks), 0);

  // 2. 編集モードで人が書き足す（まだ保存しない）
  await app.run(key("e"));
  await app.waitFor("編集モードに切り替わる", `return !!document.querySelector(".cm-content");`);
  await app.waitFor("エディタに AI の本文が入る", `${editor.replace("return ", "const t = ")}; return t.includes("AI が追記した段落");`);
  await app.run(`
    const content = document.querySelector(".cm-content");
    content.focus();
    const selection = window.getSelection();
    selection.selectAllChildren(content);
    selection.collapseToStart();
    return document.execCommand("insertText", false, ${JSON.stringify(humanText)});
  `);
  await app.waitFor("編集が未保存の印になる", `return document.querySelectorAll(".tab-dirty").length === 1;`);
  expect("保存前はディスクを書き換えない", disk(), aiText);

  // 3. ⌘S で保存する
  await app.run(key("s"));
  await app.waitFor("保存で未保存の印が消える", `return document.querySelectorAll(".tab-dirty").length === 0;`);
  expect("保存した内容がディスクにある（AI の追記と人の編集の両方）", disk(), humanText + aiText);

  // 4. 終了（⌘Q と同じ確認を通る）して起動し直す
  await sleep(600); // 作業状態の自動保存（400ms）を待つ
  await app.run(`window.__TAURI_INTERNALS__.invoke("prepare_app_exit", {}); return true;`);
  const result = await Promise.race([app.exited, sleep(15000).then(() => null)]);
  if (!result) throw new Error("終了しませんでした");
  expect("正常に終了する", result.code, 0);
  app.socket.destroy();

  app = await launch();
  await app.waitFor("再起動後に編集モードのタブを開き直す", `${editor.replace("return ", "const t = ")}; return t.includes("人が書いた行") && t.includes("AI が追記した段落");`);
  await sleep(1000);
  expect("再起動後も未保存の印はない", await app.run(dirtyMarks), 0);
  expect("再起動してもディスクは変わらない", disk(), humanText + aiText);
  log("すべて成功しました");
} catch (e) {
  failed = true;
  console.error("[e2e] 失敗:", e.message);
} finally {
  if (app && app.child.exitCode === null) {
    app.child.kill("SIGTERM");
    await Promise.race([app.exited, sleep(5000)]);
  }
  app?.socket.destroy();
  rmSync(work, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
  // e2e 用の識別子でできた WebView のデータなどを消す（インストール済みの com.mdock.app には触れない）
  for (const dir of ["Library/Application Support", "Library/Caches", "Library/WebKit", "Library/Saved Application State"]) {
    const suffix = dir.endsWith("State") ? `${identifier}.savedState` : identifier;
    rmSync(join(homedir(), dir, suffix), { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
