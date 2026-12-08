use std::ffi::{c_char, c_void};
use std::io;
use std::mem::transmute;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

use crate::exit::{self, ExitState};

type Object = *mut c_void;
type Sel = *const c_void;
#[cfg(target_arch = "aarch64")]
type ObjcBool = bool;
#[cfg(target_arch = "x86_64")]
type ObjcBool = i8;

#[cfg(target_arch = "aarch64")]
fn objc_bool(value: bool) -> ObjcBool {
    value
}

#[cfg(target_arch = "x86_64")]
fn objc_bool(value: bool) -> ObjcBool {
    i8::from(value)
}

// NSApplicationTerminateReply (NSUInteger)
const TERMINATE_CANCEL: usize = 0;
const TERMINATE_NOW: usize = 1;
const TERMINATE_LATER: usize = 2;
static APP: OnceLock<AppHandle> = OnceLock::new();

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[link(name = "objc")]
unsafe extern "C" {
    fn sel_registerName(name: *const c_char) -> Sel;
    fn objc_getClass(name: *const c_char) -> Object;
    fn object_getClass(object: Object) -> Object;
    fn class_addMethod(
        class: Object,
        selector: Sel,
        implementation: extern "C" fn(Object, Sel, Object) -> usize,
        types: *const c_char,
    ) -> ObjcBool;
    fn objc_msgSend();
}

fn shared_application() -> io::Result<Object> {
    if unsafe { libc::pthread_main_np() } == 0 {
        return Err(io::Error::other(
            "macOS のアプリはメインスレッドで取得してください。",
        ));
    }
    // +[NSApplication sharedApplication] は Tao が初期化したインスタンスを返す。
    let application = unsafe {
        let send: unsafe extern "C" fn(Object, Sel) -> Object =
            transmute(objc_msgSend as unsafe extern "C" fn());
        send(
            objc_getClass(c"NSApplication".as_ptr()),
            sel_registerName(c"sharedApplication".as_ptr()),
        )
    };
    if application.is_null() {
        return Err(io::Error::other("macOS のアプリを取得できませんでした。"));
    }
    Ok(application)
}

pub(super) fn install(app: &AppHandle) -> io::Result<()> {
    // Tao がデリゲートを作った後、イベントループ開始前に実行する。
    // Tao のデリゲートを維持し、未実装の終了確認メソッドだけを追加する。
    let application = shared_application()?;
    unsafe {
        let get_delegate: unsafe extern "C" fn(Object, Sel) -> Object =
            transmute(objc_msgSend as unsafe extern "C" fn());
        let set_delegate: unsafe extern "C" fn(Object, Sel, Object) =
            transmute(objc_msgSend as unsafe extern "C" fn());
        let delegate = get_delegate(application, sel_registerName(c"delegate".as_ptr()));
        if delegate.is_null() {
            return Err(io::Error::other("macOS のアプリデリゲートがありません。"));
        }
        let added = class_addMethod(
            object_getClass(delegate),
            sel_registerName(c"applicationShouldTerminate:".as_ptr()),
            should_terminate,
            c"Q@:@".as_ptr(),
        );
        if added == objc_bool(false) {
            return Err(io::Error::other("macOS の終了確認を登録できませんでした。"));
        }
        APP.set(app.clone())
            .map_err(|_| io::Error::other("macOS の終了確認は登録済みです。"))?;
        // AppKit が追加したメソッドを認識するよう、Tao が所有する同じデリゲートを登録し直す。
        let setter = sel_registerName(c"setDelegate:".as_ptr());
        set_delegate(application, setter, std::ptr::null_mut());
        set_delegate(application, setter, delegate);
    }
    Ok(())
}

extern "C" fn should_terminate(_delegate: Object, _selector: Sel, _sender: Object) -> usize {
    let Some(app) = APP.get() else {
        return TERMINATE_CANCEL;
    };
    if app.state::<ExitState>().exiting() || app.webview_windows().is_empty() {
        return TERMINATE_NOW;
    }
    if exit::request_quit(app, Some(reply)) {
        TERMINATE_LATER
    } else {
        TERMINATE_CANCEL
    }
}

fn reply(approved: bool) {
    // run_on_main_thread から AppKit に返答する。
    let Ok(application) = shared_application() else {
        return;
    };
    unsafe {
        let send: unsafe extern "C" fn(Object, Sel, ObjcBool) =
            transmute(objc_msgSend as unsafe extern "C" fn());
        send(
            application,
            sel_registerName(c"replyToApplicationShouldTerminate:".as_ptr()),
            objc_bool(approved),
        );
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn shared_application_requires_the_main_thread() {
        std::thread::spawn(|| {
            let error = super::shared_application().unwrap_err();
            assert!(error.to_string().contains("メインスレッド"));
        })
        .join()
        .unwrap();
    }
}
