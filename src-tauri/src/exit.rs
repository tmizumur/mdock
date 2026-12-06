use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, mpsc};
use std::time::Duration;
use tauri::async_runtime::{channel, spawn_blocking};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, WebviewWindow, Window};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::session_files::{self, StagedSessions};

const WINDOW_CHANGED: &str = "確認中にウインドウが変更されました。もう一度お試しください。";
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(120);
const NO_RESPONSE: &str = "ウインドウから応答がありませんでした。もう一度お試しください。";

#[derive(Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Window,
    Quit,
    Restart,
}

#[derive(serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum ExitEvent {
    Prepare { id: u32, kind: Kind },
    Resume { id: u32 },
    Error { message: String },
}

struct Waiting {
    label: String,
    reply: mpsc::Sender<bool>,
    sent: bool,
}

struct Request {
    id: u32,
    origin: String,
    kind: Kind,
    update_version: Option<String>,
    waiting: Option<Waiting>,
    window_changed: bool,
    sessions: StagedSessions,
}

enum Approval {
    Ready,
    SessionFailed(String),
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Checking(Request),
    Restart {
        id: u32,
        origin: String,
    },
    ClosingWindow(String),
    Exiting,
}

#[derive(Default)]
struct Windows {
    listeners: HashMap<String, Channel<ExitEvent>>,
    opening: usize,
    next_id: u32,
    phase: Phase,
}

impl Windows {
    fn begin(&mut self, origin: &str, kind: Kind, update_version: Option<String>) -> Option<u32> {
        if self.opening != 0 || !matches!(self.phase, Phase::Idle) {
            return None;
        }
        self.next_id += 1;
        self.phase = Phase::Checking(Request {
            id: self.next_id,
            origin: origin.into(),
            kind,
            update_version,
            waiting: None,
            window_changed: false,
            sessions: StagedSessions::default(),
        });
        Some(self.next_id)
    }

    fn wait_for(&mut self, id: u32, label: &str) -> Result<mpsc::Receiver<bool>, String> {
        let Phase::Checking(request) = &mut self.phase else {
            return Err(WINDOW_CHANGED.into());
        };
        if request.id != id || request.window_changed {
            return Err(WINDOW_CHANGED.into());
        }
        let (reply, result) = mpsc::channel();
        request.waiting = Some(Waiting {
            label: label.into(),
            reply,
            sent: false,
        });
        self.send_prepare();
        Ok(result)
    }

    fn send_prepare(&mut self) {
        let Phase::Checking(request) = &mut self.phase else {
            return;
        };
        let Some(waiting) = request.waiting.as_mut().filter(|w| !w.sent) else {
            return;
        };
        // 起動直後に閉じる操作が来ても、復元後の登録まで確認を待つ。
        if let Some(listener) = self.listeners.get(&waiting.label) {
            if listener
                .send(ExitEvent::Prepare {
                    id: request.id,
                    kind: request.kind,
                })
                .is_ok()
            {
                waiting.sent = true;
            } else {
                request.waiting = None;
            }
        }
    }

    fn register(&mut self, label: &str, handler: Channel<ExitEvent>) {
        self.page_started(label);
        self.listeners.insert(label.into(), handler);
        self.send_prepare();
    }

    fn answer(&mut self, id: u32, label: &str, approved: bool) {
        if let Phase::Checking(request) = &mut self.phase
            && request.id == id
            && let Some(waiting) = request.waiting.take_if(|w| w.sent && w.label == label)
        {
            let approved = approved
                && (request.kind != Kind::Restart
                    || request.sessions.contains(&crate::session_name(label)));
            let _ = waiting.reply.send(approved);
        }
    }

    fn window_changed(&mut self, label: &str) {
        match &mut self.phase {
            Phase::Checking(request) if request.kind != Kind::Window || request.origin == label => {
                request.window_changed = true;
                // 確認先が閉じた／再読み込みされた場合、届かなくなった返答を待たない。
                request.waiting.take_if(|w| w.label == label || !w.sent);
            }
            Phase::Restart { id, .. } => {
                let id = *id;
                self.resume(id);
            }
            _ => {}
        }
    }

    fn page_started(&mut self, label: &str) {
        if self.listeners.remove(label).is_some() {
            self.window_changed(label);
        }
    }

    fn destroyed(&mut self, label: &str) -> bool {
        self.listeners.remove(label);
        self.window_changed(label);
        if matches!(&self.phase, Phase::ClosingWindow(origin) if origin == label) {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    fn approve(
        &mut self,
        id: u32,
        last_window: bool,
        save_session: bool,
    ) -> Result<Approval, String> {
        let Phase::Checking(request) = &self.phase else {
            return Err(WINDOW_CHANGED.into());
        };
        if request.id != id || request.waiting.is_some() || request.window_changed {
            return Err(WINDOW_CHANGED.into());
        }
        if request.kind == Kind::Restart {
            request
                .sessions
                .commit()
                .map_err(|error| format!("作業状態を保存できませんでした。 {error}"))?;
            self.phase = Phase::Restart {
                id,
                origin: request.origin.clone(),
            };
        } else {
            if save_session
                && (request.kind == Kind::Quit || last_window)
                && let Err(error) = request.sessions.commit()
            {
                return Ok(Approval::SessionFailed(error));
            }
            self.phase = if request.kind == Kind::Window {
                Phase::ClosingWindow(request.origin.clone())
            } else {
                Phase::Exiting
            };
        }
        Ok(Approval::Ready)
    }

    fn restart(&mut self, id: u32, origin: &str) -> Result<(), String> {
        if !matches!(&self.phase, Phase::Restart { id: current, origin: label } if *current == id && label == origin)
        {
            return Err(WINDOW_CHANGED.into());
        }
        self.phase = Phase::Exiting;
        Ok(())
    }

    fn resume(&mut self, id: u32) -> bool {
        let current = match &self.phase {
            Phase::Checking(request) => request.id,
            Phase::Restart { id, .. } => *id,
            _ => return false,
        };
        if current != id {
            return false;
        }
        self.phase = Phase::Idle;
        self.notify_resume(id);
        true
    }

    fn notify_resume(&self, id: u32) {
        for listener in self.listeners.values() {
            let _ = listener.send(ExitEvent::Resume { id });
        }
    }
}

#[derive(Default)]
pub(super) struct ExitState(Mutex<Windows>);

impl ExitState {
    pub(super) fn opening(&self) -> Result<Opening<'_>, String> {
        let mut windows = self.0.lock().unwrap();
        if !matches!(windows.phase, Phase::Idle) {
            return Err("終了の確認中です。".into());
        }
        windows.opening += 1;
        Ok(Opening(self))
    }

    pub(super) fn page_started(&self, label: &str) {
        self.0.lock().unwrap().page_started(label);
    }

    pub(super) fn destroyed(&self, label: &str) -> bool {
        self.0.lock().unwrap().destroyed(label)
    }

    pub(super) fn exiting(&self) -> bool {
        matches!(self.0.lock().unwrap().phase, Phase::Exiting)
    }

    pub(super) fn load_session(
        &self,
        dir: &Path,
        name: &str,
        version: &str,
    ) -> Result<Option<String>, String> {
        let _guard = self.0.lock().unwrap();
        session_files::load(dir, name, version)
    }

    pub(super) fn save_session(
        &self,
        dir: &Path,
        label: &str,
        version: &str,
        json: String,
        id: Option<u32>,
    ) -> Result<(), String> {
        let mut windows = self.0.lock().unwrap();
        let name = crate::session_name(label);
        let Some(id) = id else {
            return session_files::save(dir, &name, version, &json);
        };
        if let Phase::Checking(request) = &mut windows.phase
            && request.id == id
            && request
                .waiting
                .as_ref()
                .is_some_and(|w| w.sent && w.label == label)
        {
            return request
                .sessions
                .save(dir, id, name, json, request.update_version.as_deref());
        }
        Err(WINDOW_CHANGED.into())
    }

    pub(super) fn remove_session(&self, dir: &Path, name: &str) {
        let _guard = self.0.lock().unwrap();
        let _ = session_files::remove(dir, name);
    }

    pub(super) fn save_session_scrolls(
        &self,
        dir: &Path,
        label: &str,
        json: &str,
    ) -> Result<(), String> {
        let _guard = self.0.lock().unwrap();
        session_files::save_scrolls(dir, &crate::session_name(label), json)
    }

    async fn wait_for_window(
        &self,
        id: u32,
        label: &str,
        timeout: Duration,
    ) -> Result<bool, String> {
        let reply = self.0.lock().unwrap().wait_for(id, label)?;
        // リスナーの登録前も含め、応答が途絶えたら終了を取り消す。
        match spawn_blocking(move || reply.recv_timeout(timeout))
            .await
            .map_err(|e| e.to_string())?
        {
            Ok(approved) => Ok(approved),
            Err(mpsc::RecvTimeoutError::Disconnected) => Ok(false),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(NO_RESPONSE.into()),
        }
    }

    fn finish_confirmation(&self, id: u32, result: Result<bool, String>) -> Result<bool, String> {
        if !matches!(result, Ok(true)) && !self.0.lock().unwrap().resume(id) {
            return Ok(false);
        }
        result
    }

    fn report_error(&self, label: &str, error: String) {
        let windows = self.0.lock().unwrap();
        if let Some(listener) = windows.listeners.get(label) {
            let _ = listener.send(ExitEvent::Error {
                message: format!("終了の確認に失敗しました。 {error}"),
            });
        }
    }
}

pub(super) struct Opening<'a>(&'a ExitState);

impl Drop for Opening<'_> {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().opening -= 1;
    }
}

#[tauri::command]
pub(super) fn register_exit_listener(
    window: WebviewWindow,
    state: State<ExitState>,
    handler: Channel<ExitEvent>,
) {
    state.0.lock().unwrap().register(window.label(), handler);
}

#[tauri::command]
pub(super) fn exit_window_ready(
    window: WebviewWindow,
    state: State<ExitState>,
    id: u32,
    approved: bool,
) {
    state.0.lock().unwrap().answer(id, window.label(), approved);
}

#[tauri::command]
pub(super) fn cancel_app_exit(state: State<ExitState>, id: u32) {
    state.0.lock().unwrap().resume(id);
}

#[tauri::command]
pub(super) fn relaunch_after_update(
    window: WebviewWindow,
    state: State<ExitState>,
    id: u32,
) -> Result<(), String> {
    state.0.lock().unwrap().restart(id, window.label())?;
    window.app_handle().request_restart();
    Ok(())
}

fn show_window(window: &WebviewWindow) -> tauri::Result<()> {
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

async fn proceed_without_session(window: &WebviewWindow, kind: Kind, error: String) -> bool {
    let (action, question) = if kind == Kind::Window {
        ("閉じる", "ウインドウを閉じますか？")
    } else {
        ("終了", "終了しますか？")
    };
    let title = "作業状態を保存できませんでした";
    let dialog = window
        .dialog()
        .message(format!(
            "{title}。 {error}\n次回は以前の作業状態が復元される場合があります。このまま{question}"
        ))
        .title(title)
        .buttons(MessageDialogButtons::OkCancelCustom(
            action.into(),
            "キャンセル".into(),
        ));
    #[cfg(desktop)]
    let dialog = dialog.parent(window);
    let (reply, mut answer) = channel(1);
    dialog.show(move |confirmed| {
        let _ = reply.try_send(confirmed);
    });
    answer.recv().await == Some(true)
}

async fn confirm(app: &AppHandle, id: u32, origin: &str, kind: Kind) -> Result<bool, String> {
    let state = app.state::<ExitState>();
    let result = async {
        let labels = if kind == Kind::Window {
            vec![origin.to_owned()]
        } else {
            let mut labels: Vec<_> = app.webview_windows().into_keys().collect();
            labels.sort_by_key(|label| (label != origin, label.clone()));
            labels
        };
        for label in labels {
            if kind != Kind::Window {
                let target = app.get_webview_window(&label).ok_or(WINDOW_CHANGED)?;
                show_window(&target).map_err(|e| e.to_string())?;
            }
            if !state.wait_for_window(id, &label, RESPONSE_TIMEOUT).await? {
                return Ok(false);
            }
        }
        if kind == Kind::Restart {
            let target = app.get_webview_window(origin).ok_or(WINDOW_CHANGED)?;
            show_window(&target).map_err(|e| e.to_string())?;
        }
        let last_window = kind == Kind::Window && app.webview_windows().len() == 1;
        let approval = state.0.lock().unwrap().approve(id, last_window, true)?;
        if let Approval::SessionFailed(error) = approval {
            let window = app.get_webview_window(origin).ok_or(WINDOW_CHANGED)?;
            show_window(&window).map_err(|e| e.to_string())?;
            if !proceed_without_session(&window, kind, error).await {
                return Ok(false);
            }
            state.0.lock().unwrap().approve(id, last_window, false)?;
        }
        Ok(true)
    }
    .await;

    state.finish_confirmation(id, result)
}

#[tauri::command]
pub(super) async fn prepare_app_exit(
    window: WebviewWindow,
    update_version: Option<String>,
) -> Result<Option<u32>, String> {
    let app = window.app_handle();
    let state = app.state::<ExitState>();
    let kind = if update_version.is_some() {
        Kind::Restart
    } else {
        Kind::Quit
    };
    let Some(id) = state
        .0
        .lock()
        .unwrap()
        .begin(window.label(), kind, update_version)
    else {
        return Ok(None);
    };
    let approved = confirm(app, id, window.label(), kind).await?;
    if approved && kind == Kind::Quit {
        app.exit(0);
    }
    Ok(approved.then_some(id))
}

pub(super) fn request_close(window: &Window) {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let state = app.state::<ExitState>();
    let Some(id) = state.0.lock().unwrap().begin(&label, Kind::Window, None) else {
        return;
    };
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<ExitState>();
        match confirm(&app, id, &label, Kind::Window).await {
            Ok(true) => {
                if let Err(error) = window.destroy() {
                    let mut windows = state.0.lock().unwrap();
                    windows.phase = Phase::Idle;
                    windows.notify_resume(id);
                    drop(windows);
                    state.report_error(&label, error.to_string());
                }
            }
            Ok(false) => {}
            Err(error) => state.report_error(&label, error),
        }
    });
}

// Dock の終了にも、⌘Q と同じ確認を使う。AppKit への返答はメインスレッドで行う。
pub(super) fn request_quit(app: &AppHandle, reply: Option<fn(bool)>) -> bool {
    let Some(window) = crate::focused_window(app) else {
        return false;
    };
    let label = window.label().to_owned();
    let state = app.state::<ExitState>();
    let Some(id) = state.0.lock().unwrap().begin(&label, Kind::Quit, None) else {
        return false;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = confirm(&app, id, &label, Kind::Quit).await;
        if let Err(error) = &result {
            app.state::<ExitState>().report_error(&label, error.clone());
        }
        let approved = matches!(result, Ok(true));
        if let Some(reply) = reply {
            let _ = app.run_on_main_thread(move || reply(approved));
        } else if approved {
            app.exit(0);
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text_file::tests::TempDir;
    use serde_json::{Value, json};
    use tauri::ipc::InvokeResponseBody;

    const CURRENT: &str = "0.1.0";
    const UPDATE: &str = "0.2.0";

    fn listener() -> (Channel<ExitEvent>, mpsc::Receiver<Value>) {
        let (send, receive) = mpsc::channel();
        let handler = Channel::new(move |body| {
            let InvokeResponseBody::Json(json) = body else {
                panic!("expected JSON")
            };
            send.send(serde_json::from_str(&json).unwrap()).unwrap();
            Ok(())
        });
        (handler, receive)
    }

    #[test]
    fn close_waits_for_restore_and_only_an_approved_close_can_remove_the_session() {
        let mut windows = Windows::default();
        assert!(!windows.destroyed("unexpected"));
        let id = windows.begin("restoring", Kind::Window, None).unwrap();
        let reply = windows.wait_for(id, "restoring").unwrap();
        windows.answer(id, "restoring", true);
        assert!(reply.try_recv().is_err());
        assert!(windows.approve(id, false, true).is_err());

        let (handler, events) = listener();
        windows.register("restoring", handler);
        assert_eq!(
            events.try_recv().unwrap(),
            json!({"type": "prepare", "id": id, "kind": "window"})
        );
        windows.answer(id - 1, "restoring", true);
        assert!(reply.try_recv().is_err());
        windows.answer(id, "restoring", true);
        assert!(reply.try_recv().unwrap());
        assert!(matches!(
            windows.approve(id, false, true),
            Ok(Approval::Ready)
        ));
        assert!(!windows.destroyed("other"));
        assert!(windows.destroyed("restoring"));
    }

    #[test]
    fn losing_the_window_wakes_the_waiter_and_prevents_exit() {
        let mut windows = Windows::default();
        let (handler, _events) = listener();
        windows.register("main", handler);
        let id = windows.begin("main", Kind::Quit, None).unwrap();
        let reply = windows.wait_for(id, "main").unwrap();
        windows.page_started("main");
        assert!(reply.recv().is_err());
        assert!(windows.approve(id, false, true).is_err());
        assert!(windows.resume(id));
        assert!(windows.begin("main", Kind::Quit, None).is_some());
    }

    #[test]
    fn a_missing_listener_or_reply_times_out_and_allows_retry() {
        for registered in [false, true] {
            let dir = TempDir::new();
            let state = ExitState::default();
            state
                .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
                .unwrap();
            let (handler, events) = listener();
            let id = {
                let mut windows = state.0.lock().unwrap();
                if registered {
                    windows.register("main", handler.clone());
                }
                windows.begin("main", Kind::Quit, None).unwrap()
            };
            let result =
                tauri::async_runtime::block_on(state.wait_for_window(id, "main", Duration::ZERO));
            assert_eq!(
                state.finish_confirmation(id, result),
                Err(NO_RESPONSE.into())
            );
            assert_eq!(
                state
                    .load_session(&dir.0, "session.json", CURRENT)
                    .unwrap()
                    .as_deref(),
                Some("draft")
            );

            let mut windows = state.0.lock().unwrap();
            if registered {
                assert_eq!(
                    events.try_recv().unwrap(),
                    json!({"type": "prepare", "id": id, "kind": "quit"})
                );
                assert_eq!(
                    events.try_recv().unwrap(),
                    json!({"type": "resume", "id": id})
                );
            } else {
                windows.register("main", handler);
            }
            let next = windows.begin("main", Kind::Quit, None).unwrap();
            let reply = windows.wait_for(next, "main").unwrap();
            windows.answer(id, "main", true);
            assert!(reply.try_recv().is_err());
            windows.answer(next, "main", true);
            assert!(reply.try_recv().unwrap());
        }
    }

    #[test]
    fn cancelled_or_reloaded_quit_preserves_the_first_draft() {
        for reload in [false, true] {
            let dir = TempDir::new();
            let state = ExitState::default();
            let (first, _first_events) = listener();
            let (second, _second_events) = listener();
            state
                .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
                .unwrap();
            let id = {
                let mut windows = state.0.lock().unwrap();
                windows.register("main", first);
                windows.register("second", second);
                let id = windows.begin("main", Kind::Quit, None).unwrap();
                let _reply = windows.wait_for(id, "main").unwrap();
                id
            };
            state
                .save_session(&dir.0, "main", CURRENT, "discarded".into(), Some(id))
                .unwrap();
            assert_eq!(
                state
                    .load_session(&dir.0, "session.json", CURRENT)
                    .unwrap()
                    .as_deref(),
                Some("draft")
            );
            let mut windows = state.0.lock().unwrap();
            windows.answer(id, "main", true);
            let reply = windows.wait_for(id, "second").unwrap();
            if reload {
                windows.page_started("main");
            }
            windows.answer(id, "second", reload);
            assert_eq!(reply.try_recv().unwrap(), reload);
            if reload {
                assert!(windows.approve(id, false, true).is_err());
            }
            assert!(windows.resume(id));
            drop(windows);
            assert_eq!(
                state
                    .load_session(&dir.0, "session.json", CURRENT)
                    .unwrap()
                    .as_deref(),
                Some("draft")
            );
            assert_eq!(std::fs::read_dir(&dir.0).unwrap().count(), 1);
        }
    }

    #[test]
    fn restart_commits_sessions_at_approval_and_the_updated_app_restores_them() {
        let dir = TempDir::new();
        let state = ExitState::default();
        let opening = state.opening().unwrap();
        assert!(
            state
                .0
                .lock()
                .unwrap()
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .is_none()
        );
        drop(opening);
        let (handler, _events) = listener();
        let id = {
            let mut windows = state.0.lock().unwrap();
            windows.register("main", handler);
            let id = windows
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .unwrap();
            let _reply = windows.wait_for(id, "main").unwrap();
            id
        };
        assert!(state.opening().is_err());
        state
            .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
            .unwrap();
        state
            .save_session(&dir.0, "main", CURRENT, "discarded".into(), Some(id))
            .unwrap();
        {
            let mut windows = state.0.lock().unwrap();
            windows.answer(id, "main", true);
            assert!(matches!(
                windows.approve(id, false, true),
                Ok(Approval::Ready)
            ));
        }
        assert_eq!(
            state
                .load_session(&dir.0, "session.json", CURRENT)
                .unwrap()
                .as_deref(),
            Some("draft")
        );
        assert_eq!(
            state
                .load_session(&dir.0, "session.json", UPDATE)
                .unwrap()
                .as_deref(),
            Some("discarded")
        );
        {
            let mut windows = state.0.lock().unwrap();
            assert!(windows.restart(id, "second").is_err());
            assert!(windows.restart(id - 1, "main").is_err());
            windows.restart(id, "main").unwrap();
        }
        assert!(state.exiting());
        assert!(!state.destroyed("main"));
        state
            .save_session(&dir.0, "main", UPDATE, "new edit".into(), None)
            .unwrap();
        assert_eq!(
            state
                .load_session(&dir.0, "session.json", UPDATE)
                .unwrap()
                .as_deref(),
            Some("new edit")
        );
    }

    #[test]
    fn a_cancelled_install_keeps_the_draft_recoverable_on_the_current_version() {
        let dir = TempDir::new();
        let state = ExitState::default();
        let (handler, _events) = listener();
        let id = {
            let mut windows = state.0.lock().unwrap();
            windows.register("main", handler);
            let id = windows
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .unwrap();
            let _reply = windows.wait_for(id, "main").unwrap();
            id
        };
        state
            .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
            .unwrap();
        state
            .save_session(&dir.0, "main", CURRENT, "discarded".into(), Some(id))
            .unwrap();
        {
            let mut windows = state.0.lock().unwrap();
            windows.answer(id, "main", true);
            assert!(matches!(
                windows.approve(id, false, true),
                Ok(Approval::Ready)
            ));
            assert!(windows.resume(id));
            assert!(windows.restart(id, "main").is_err());
            assert!(
                windows
                    .begin("main", Kind::Restart, Some(UPDATE.into()))
                    .is_some()
            );
        }
        assert_eq!(
            ExitState::default()
                .load_session(&dir.0, "session.json", CURRENT)
                .unwrap()
                .as_deref(),
            Some("draft")
        );
    }

    #[test]
    fn a_failed_commit_before_install_leaves_the_draft_and_allows_retry() {
        let dir = TempDir::new();
        let state = ExitState::default();
        let (handler, _events) = listener();
        let id = {
            let mut windows = state.0.lock().unwrap();
            windows.register("main", handler);
            let id = windows
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .unwrap();
            let _reply = windows.wait_for(id, "main").unwrap();
            id
        };
        state
            .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
            .unwrap();
        state
            .save_session(&dir.0, "main", CURRENT, "discarded".into(), Some(id))
            .unwrap();
        std::fs::create_dir(dir.0.join("exit-sessions.json")).unwrap();
        let result = {
            let mut windows = state.0.lock().unwrap();
            windows.answer(id, "main", true);
            let result = windows.approve(id, false, true);
            assert!(windows.restart(id, "main").is_err());
            result.map(|_| true)
        };
        let error = state.finish_confirmation(id, result).unwrap_err();
        assert!(error.contains("作業状態を保存できませんでした"));
        assert_eq!(
            state
                .load_session(&dir.0, "session.json", CURRENT)
                .unwrap()
                .as_deref(),
            Some("draft")
        );
        assert!(
            state
                .0
                .lock()
                .unwrap()
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .is_some()
        );
    }

    #[test]
    fn a_failed_session_write_blocks_restart() {
        let dir = TempDir::new();
        let state = ExitState::default();
        let (handler, _events) = listener();
        let (id, reply) = {
            let mut windows = state.0.lock().unwrap();
            windows.register("main", handler);
            let id = windows
                .begin("main", Kind::Restart, Some(UPDATE.into()))
                .unwrap();
            (id, windows.wait_for(id, "main").unwrap())
        };
        std::fs::create_dir(dir.0.join("exit-sessions.json")).unwrap();
        assert!(
            state
                .save_session(&dir.0, "main", CURRENT, "session".into(), Some(id))
                .is_err()
        );
        let mut windows = state.0.lock().unwrap();
        windows.answer(id, "main", true);
        assert!(!reply.try_recv().unwrap());
        assert!(windows.restart(id, "main").is_err());
        assert!(windows.resume(id));
    }

    #[test]
    fn a_failed_commit_keeps_the_draft_and_needs_separate_approval_to_quit() {
        let dir = TempDir::new();
        let state = ExitState::default();
        let (handler, _events) = listener();
        let id = {
            let mut windows = state.0.lock().unwrap();
            windows.register("main", handler);
            let id = windows.begin("main", Kind::Quit, None).unwrap();
            let _reply = windows.wait_for(id, "main").unwrap();
            id
        };
        state
            .save_session(&dir.0, "main", CURRENT, "draft".into(), None)
            .unwrap();
        state
            .save_session(&dir.0, "main", CURRENT, "discarded".into(), Some(id))
            .unwrap();
        std::fs::create_dir(dir.0.join("exit-sessions.json")).unwrap();
        {
            let mut windows = state.0.lock().unwrap();
            windows.answer(id, "main", true);
            assert!(matches!(
                windows.approve(id, false, true),
                Ok(Approval::SessionFailed(_))
            ));
        }
        assert!(!state.exiting());
        assert_eq!(
            state
                .load_session(&dir.0, "session.json", CURRENT)
                .unwrap()
                .as_deref(),
            Some("draft")
        );
        assert!(matches!(
            state.0.lock().unwrap().approve(id, false, false),
            Ok(Approval::Ready)
        ));
        assert!(state.exiting());
        assert_eq!(
            std::fs::read_to_string(dir.0.join("session.json")).unwrap(),
            "draft"
        );
    }
}
