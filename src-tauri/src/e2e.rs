//! 実際のアプリを動かす E2E テスト用の仕組み。`e2e` フィーチャーを付けてビルドしたときだけ入る。
//! 配布版（フィーチャーなし）には含まれない。
//!
//! 環境変数 `MDOCK_E2E_PORT` があると、127.0.0.1 のそのポートで待ち受ける。
//! テストは 1 行に 1 つの JSON `{"id":1,"js":"..."}` を送り、アプリは main ウインドウで
//! その JS（async 関数の本文）を実行して、結果を `{"id":1,"ok":true,"value":...}` の 1 行で返す。
//! 結果は画面側から `e2e-result` イベントで受け取るので、新しいコマンドや権限は要らない。

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Listener, Manager};

type Waiters = Arc<Mutex<HashMap<u64, Sender<serde_json::Value>>>>;

#[derive(serde::Deserialize)]
struct Request {
    id: u64,
    js: String,
}

/// テスト用のデータ置き場。インストール済みのアプリの設定に触れないよう、テストが指定した場所を使う。
pub fn config_dir_override() -> Option<std::path::PathBuf> {
    std::env::var_os("MDOCK_E2E_CONFIG_DIR").map(Into::into)
}

pub fn start(app: &AppHandle) {
    let Some(port) = std::env::var("MDOCK_E2E_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
    else {
        return;
    };
    let waiters: Waiters = Arc::default();
    let on_result = waiters.clone();
    app.listen_any("e2e-result", move |event| {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
            return;
        };
        let Some(id) = value.get("id").and_then(|v| v.as_u64()) else {
            return;
        };
        if let Some(tx) = on_result.lock().unwrap().remove(&id) {
            let _ = tx.send(value);
        }
    });
    let listener = TcpListener::bind(("127.0.0.1", port)).expect("E2E: ポートを開けません");
    let app = app.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            let waiters = waiters.clone();
            std::thread::spawn(move || {
                let mut out = stream.try_clone().expect("E2E: 接続を複製できません");
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    let reply = match serde_json::from_str::<Request>(&line) {
                        Ok(req) => run(&app, &waiters, req),
                        Err(e) => serde_json::json!({ "ok": false, "value": e.to_string() }),
                    };
                    if writeln!(out, "{reply}").is_err() {
                        break;
                    }
                }
            });
        }
    });
}

fn run(app: &AppHandle, waiters: &Waiters, req: Request) -> serde_json::Value {
    let id = req.id;
    let fail = |message: &str| serde_json::json!({ "id": id, "ok": false, "value": message });
    let Some(window) = app.get_webview_window("main") else {
        return fail("main ウインドウがありません");
    };
    let (tx, rx) = channel();
    waiters.lock().unwrap().insert(id, tx);
    // 結果は JSON にして返す。例外もテスト側に伝える。
    let script = format!(
        r#"(async () => {{
  const send = (ok, value) => window.__TAURI_INTERNALS__.invoke("plugin:event|emit", {{ event: "e2e-result", payload: {{ id: {id}, ok, value }} }});
  try {{ send(true, await (async () => {{ {js} }})() ?? null); }}
  catch (e) {{ send(false, String(e && e.stack || e)); }}
}})();"#,
        js = req.js
    );
    if let Err(e) = window.eval(&script) {
        waiters.lock().unwrap().remove(&id);
        return fail(&e.to_string());
    }
    match rx.recv_timeout(Duration::from_secs(30)) {
        Ok(value) => value,
        Err(_) => {
            waiters.lock().unwrap().remove(&id);
            fail("30 秒以内に結果が返りませんでした")
        }
    }
}
