use std::{collections::HashMap, sync::Mutex, time::Duration};

use tauri::{Manager, State, UriSchemeContext, UriSchemeResponder, Url, WebviewWindow, Wry};
use tauri::http::{Method, Request, Response, StatusCode, Uri, header};

const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub struct RemoteImages {
    client: reqwest::Client,
    keys: Mutex<HashMap<String, String>>,
}

impl RemoteImages {
    pub fn remove_key(&self, label: &str) {
        self.keys.lock().unwrap().remove(label);
    }

    fn authorized_url(&self, label: &str, uri: &Uri) -> Option<Url> {
        // Markdown の中に直接書かれた内部 URL からは画像を取得できないようにする。
        let keys = self.keys.lock().unwrap();
        if uri.path().strip_prefix('/')? != keys.get(label)? {
            return None;
        }
        drop(keys);
        let request = Url::parse(&uri.to_string()).ok()?;
        let (_, value) = request.query_pairs().find(|(name, _)| name == "url")?;
        let url = Url::parse(&value).ok()?;
        matches!(url.scheme(), "http" | "https").then_some(url)
    }
}

#[tauri::command]
pub fn register_remote_image_key(window: WebviewWindow, state: State<'_, RemoteImages>, key: String) {
    state.keys.lock().unwrap().insert(window.label().to_owned(), key);
}

pub fn serve(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let state = ctx.app_handle().state::<RemoteImages>();
    if request.method() == Method::GET
        && let Some(url) = state.authorized_url(ctx.webview_label(), request.uri())
    {
        let client = state.client.clone();
        tauri::async_runtime::spawn(async move {
            responder.respond(fetch_image(&client, url).await.unwrap_or_else(|| error(StatusCode::BAD_GATEWAY)));
        });
    } else {
        responder.respond(error(StatusCode::FORBIDDEN));
    }
}

fn error(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).body(Vec::new()).unwrap()
}

async fn fetch_image(client: &reqwest::Client, url: Url) -> Option<Response<Vec<u8>>> {
    let mut response = client.get(url).timeout(Duration::from_secs(20)).send().await.ok()?.error_for_status().ok()?;
    if response.content_length().is_some_and(|size| size > MAX_IMAGE_BYTES as u64) {
        return None;
    }
    let content_type = response.headers().get(header::CONTENT_TYPE).cloned()
        .unwrap_or_else(|| header::HeaderValue::from_static("application/octet-stream"));
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_owning_webview_can_request_an_http_image() {
        let state = RemoteImages::default();
        let image: Uri = "mdock-image://localhost/key?url=https%3A%2F%2Fimages.example%2Fcat.png%3Fw%3D2".parse().unwrap();
        assert!(state.authorized_url("main", &image).is_none());
        state.keys.lock().unwrap().insert("main".into(), "key".into());
        assert!(state.authorized_url("other", &image).is_none());
        assert_eq!(state.authorized_url("main", &image).unwrap().as_str(), "https://images.example/cat.png?w=2");

        let wrong_key = "mdock-image://localhost/old?url=https://images.example/cat.png".parse().unwrap();
        let file_url = "mdock-image://localhost/key?url=file:///etc/hosts".parse().unwrap();
        assert!(state.authorized_url("main", &wrong_key).is_none());
        assert!(state.authorized_url("main", &file_url).is_none());
        state.remove_key("main");
        assert!(state.authorized_url("main", &image).is_none());
    }
}
