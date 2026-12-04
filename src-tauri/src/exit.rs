use std::collections::HashMap;
use std::sync::Mutex;
use tauri::async_runtime::{Receiver, Sender, channel};
use tauri::ipc::Channel;
use tauri::{Manager, State, WebviewWindow};

const WINDOW_CHANGED: &str = "確認中にウインドウが変更されました。もう一度お試しください。";

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Checking {
        waiting: Option<(String, Sender<bool>)>,
        window_changed: bool,
    },
    Restart(String),
    Exiting,
}

#[derive(Default)]
struct Windows {
    listeners: HashMap<String, Channel<&'static str>>,
    opening: usize,
    phase: Phase,
}

impl Windows {
    fn begin(&mut self) -> bool {
        if self.opening != 0 || !matches!(self.phase, Phase::Idle) {
            return false;
        }
        self.phase = Phase::Checking {
            waiting: None,
            window_changed: false,
        };
        true
    }

    fn wait_for(&mut self, label: &str) -> Result<Receiver<bool>, String> {
        let Phase::Checking {
            waiting,
            window_changed: false,
        } = &mut self.phase
        else {
            return Err(WINDOW_CHANGED.into());
        };
        let (reply, result) = channel(1);
        *waiting = Some((label.to_owned(), reply));
        Ok(result)
    }

    fn answer(&mut self, label: &str, approved: bool) {
        if let Phase::Checking { waiting, .. } = &mut self.phase
            && let Some((_, reply)) = waiting.take_if(|(current, _)| current == label)
        {
            let _ = reply.try_send(approved);
        }
    }

    fn window_changed(&mut self, label: &str) {
        if let Phase::Checking {
            waiting,
            window_changed,
        } = &mut self.phase
        {
            *window_changed = true;
            // 確認先が閉じた／再読み込みされた場合、届かなくなった返答を待たない。
            waiting.take_if(|(current, _)| current == label);
        }
    }

    fn approve(&mut self, origin: &str, restart: bool) -> Result<(), String> {
        if !matches!(
            self.phase,
            Phase::Checking {
                waiting: None,
                window_changed: false
            }
        ) {
            return Err(WINDOW_CHANGED.into());
        }
        self.phase = if restart {
            Phase::Restart(origin.into())
        } else {
            Phase::Exiting
        };
        Ok(())
    }

    fn resume(&mut self) {
        for listener in self.listeners.values() {
            let _ = listener.send("resume");
        }
        self.phase = Phase::Idle;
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

    pub(super) fn destroyed(&self, label: &str) -> bool {
        let mut windows = self.0.lock().unwrap();
        windows.listeners.remove(label);
        windows.window_changed(label);
        if matches!(&windows.phase, Phase::Restart(origin) if origin == label) {
            windows.resume();
        }
        matches!(windows.phase, Phase::Exiting)
    }

    pub(super) fn allow_exit(&self, code: Option<i32>) -> bool {
        let mut windows = self.0.lock().unwrap();
        if matches!(windows.phase, Phase::Restart(_)) && code == Some(tauri::RESTART_EXIT_CODE) {
            windows.phase = Phase::Exiting;
        }
        matches!(windows.phase, Phase::Exiting)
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
    handler: Channel<&'static str>,
) {
    let mut windows = state.0.lock().unwrap();
    let label = window.label();
    windows.window_changed(label);
    windows.listeners.insert(label.to_owned(), handler);
}

#[tauri::command]
pub(super) fn exit_window_ready(window: WebviewWindow, state: State<ExitState>, approved: bool) {
    state.0.lock().unwrap().answer(window.label(), approved);
}

#[tauri::command]
pub(super) fn cancel_app_exit(window: WebviewWindow, state: State<ExitState>) {
    let mut windows = state.0.lock().unwrap();
    if matches!(&windows.phase, Phase::Restart(origin) if origin == window.label()) {
        windows.resume();
    }
}

fn show_window(window: &WebviewWindow) -> tauri::Result<()> {
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

#[tauri::command]
pub(super) async fn prepare_app_exit(window: WebviewWindow, restart: bool) -> Result<bool, String> {
    let app = window.app_handle();
    let state = app.state::<ExitState>();
    if !state.0.lock().unwrap().begin() {
        return Ok(false);
    }
    let result = async {
        let mut labels: Vec<_> = app.webview_windows().into_keys().collect();
        labels.sort_by_key(|label| (label != window.label(), label.clone()));
        for label in labels {
            let (handler, mut reply) = {
                let mut windows = state.0.lock().unwrap();
                let handler = windows.listeners.get(&label).cloned().ok_or(
                    "ウインドウの準備ができていません。少し待ってからもう一度お試しください。",
                )?;
                (handler, windows.wait_for(&label)?)
            };
            let target = app.get_webview_window(&label).ok_or(WINDOW_CHANGED)?;
            show_window(&target).map_err(|e| e.to_string())?;
            handler.send("prepare").map_err(|e| e.to_string())?;
            if !reply.recv().await.ok_or(WINDOW_CHANGED)? {
                return Ok(false);
            }
        }
        if restart {
            show_window(&window).map_err(|e| e.to_string())?;
        }
        state.0.lock().unwrap().approve(window.label(), restart)?;
        Ok(true)
    }
    .await;

    if matches!(result, Ok(true)) {
        if !restart {
            app.exit(0);
        }
    } else {
        state.0.lock().unwrap().resume();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_for_each_window_and_resumes_on_cancel() {
        let mut windows = Windows::default();
        assert!(windows.begin());
        assert!(!windows.begin());
        let mut reply = windows.wait_for("first").unwrap();
        windows.answer("second", true);
        assert!(reply.try_recv().is_err());
        windows.answer("first", true);
        assert!(reply.try_recv().unwrap());
        let mut reply = windows.wait_for("second").unwrap();
        windows.answer("second", false);
        assert!(!reply.try_recv().unwrap());
        windows.resume();
        assert!(windows.begin());
    }

    #[test]
    fn losing_the_window_wakes_the_waiter_and_prevents_exit() {
        let mut windows = Windows::default();
        windows.begin();
        let mut reply = windows.wait_for("first").unwrap();
        windows.window_changed("first");
        assert!(reply.blocking_recv().is_none());
        assert!(windows.approve("main", true).is_err());
    }

    #[test]
    fn window_creation_and_restart_cannot_overlap() {
        let state = ExitState::default();
        let opening = state.opening().unwrap();
        assert!(!state.0.lock().unwrap().begin());
        drop(opening);
        assert!(state.0.lock().unwrap().begin());
        assert!(state.opening().is_err());
        state.0.lock().unwrap().approve("main", true).unwrap();
        assert!(state.opening().is_err());
        assert!(!state.allow_exit(None));
        assert!(state.allow_exit(Some(tauri::RESTART_EXIT_CODE)));
        assert!(state.destroyed("main"));
    }
}
