use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::Duration,
};

use tauri::http::{Method, Request, Response, StatusCode, Uri, header};
use tauri::{Manager, State, UriSchemeContext, UriSchemeResponder, Url, WebviewWindow, Wry};

const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;
const MAX_REDIRECTS: usize = 10;
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct RemoteImages {
    client: OnceLock<Option<reqwest::Client>>,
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
        is_http_url(&url).then_some(url)
    }
}

#[tauri::command]
pub fn register_remote_image_key(
    window: WebviewWindow,
    state: State<'_, RemoteImages>,
    key: String,
) {
    state
        .keys
        .lock()
        .unwrap()
        .insert(window.label().to_owned(), key);
}

pub fn serve(
    ctx: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let state = ctx.app_handle().state::<RemoteImages>();
    if request.method() == Method::GET
        && let Some(url) = state.authorized_url(ctx.webview_label(), request.uri())
    {
        let app = ctx.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            let state = app.state::<RemoteImages>();
            let client = state
                .client
                .get_or_init(|| image_client(FETCH_TIMEOUT).build().ok());
            let response = match client {
                Some(client) => fetch_image(client, url).await,
                None => None,
            };
            responder.respond(response.unwrap_or_else(|| error(StatusCode::BAD_GATEWAY)));
        });
    } else {
        responder.respond(error(StatusCode::FORBIDDEN));
    }
}

fn error(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).body(Vec::new()).unwrap()
}

fn is_http_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn can_redirect(to: &Url, previous: usize) -> bool {
    previous <= MAX_REDIRECTS && is_http_url(to)
}

fn image_client(timeout: Duration) -> reqwest::ClientBuilder {
    // アップデーターと同じ暗号プロバイダーを画像取得でも初期化する。
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .tls_backend_rustls()
        .timeout(timeout)
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if can_redirect(attempt.url(), attempt.previous().len()) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
}

async fn fetch_image(client: &reqwest::Client, url: Url) -> Option<Response<Vec<u8>>> {
    let response = client.get(url).send().await.ok()?;
    image_response(response, MAX_IMAGE_BYTES).await
}

async fn image_response(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Option<Response<Vec<u8>>> {
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > max_bytes as u64)
    {
        return None;
    }
    let content_type = response.headers().get(header::CONTENT_TYPE)?.clone();
    let media_type = content_type.to_str().ok()?.split(';').next()?.trim();
    let (kind, subtype) = media_type.split_once('/')?;
    if !kind.eq_ignore_ascii_case("image")
        || subtype.is_empty()
        || !subtype
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if chunk.len() > max_bytes - bytes.len() {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .body(bytes)
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use reqwest::dns::{Name, Resolve, Resolving};
    use tauri::async_runtime::{block_on, spawn_blocking};

    #[test]
    fn only_the_owning_webview_can_request_an_http_image() {
        let state = RemoteImages::default();
        let image: Uri =
            "mdock-image://localhost/key?url=https%3A%2F%2Fimages.example%2Fcat.png%3Fw%3D2"
                .parse()
                .unwrap();
        assert!(state.authorized_url("main", &image).is_none());
        state
            .keys
            .lock()
            .unwrap()
            .insert("main".into(), "key".into());
        assert!(state.authorized_url("other", &image).is_none());
        assert_eq!(
            state.authorized_url("main", &image).unwrap().as_str(),
            "https://images.example/cat.png?w=2"
        );

        let wrong_key = "mdock-image://localhost/old?url=https://images.example/cat.png"
            .parse()
            .unwrap();
        let file_url = "mdock-image://localhost/key?url=file:///etc/hosts"
            .parse()
            .unwrap();
        assert!(state.authorized_url("main", &wrong_key).is_none());
        assert!(state.authorized_url("main", &file_url).is_none());
        state.remove_key("main");
        assert!(state.authorized_url("main", &image).is_none());
    }

    #[test]
    fn only_follows_http_redirects_within_the_limit() {
        let http = Url::parse("http://images.example/cat.png").unwrap();
        let https = Url::parse("https://images.example/cat.png").unwrap();
        let file = Url::parse("file:///tmp/cat.png").unwrap();
        assert!(can_redirect(&http, 1));
        assert!(can_redirect(&https, MAX_REDIRECTS));
        assert!(!can_redirect(&https, MAX_REDIRECTS + 1));
        assert!(!can_redirect(&file, 1));

        let stopped = Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, file.as_str())
            .header(header::CONTENT_TYPE, "image/png")
            .body("body")
            .unwrap();
        assert!(block_on(image_response(stopped.into(), 16)).is_none());
    }

    #[test]
    fn accepts_only_image_content_types() {
        for content_type in [
            None,
            Some("text/html"),
            Some("application/octet-stream"),
            Some("image/"),
            Some("image/png, text/html"),
        ] {
            let mut response = Response::builder();
            if let Some(content_type) = content_type {
                response = response.header(header::CONTENT_TYPE, content_type);
            }
            let response = response.body("body").unwrap().into();
            assert!(
                block_on(image_response(response, 16)).is_none(),
                "{content_type:?}"
            );
        }

        let response = Response::builder()
            .header(header::CONTENT_TYPE, "Image/SVG+XML; charset=utf-8")
            .body("<svg/>")
            .unwrap()
            .into();
        let image = block_on(image_response(response, 16)).unwrap();
        assert_eq!(
            image.headers()[header::CONTENT_TYPE],
            "Image/SVG+XML; charset=utf-8"
        );
        assert_eq!(image.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(image.body(), b"<svg/>");
    }

    #[test]
    fn caps_bodies_with_and_without_a_known_length() {
        let image = |body: reqwest::Body| -> reqwest::Response {
            Response::builder()
                .header(header::CONTENT_TYPE, "image/png")
                .body(body)
                .unwrap()
                .into()
        };
        let with_length = image("12345".into());
        assert_eq!(with_length.content_length(), Some(5));
        assert!(block_on(image_response(with_length, 4)).is_none());

        for (body, accepted) in [("12345", false), ("1234", true)] {
            let stream = reqwest::Response::from(Response::new(body)).bytes_stream();
            let without_length = image(reqwest::Body::wrap_stream(stream));
            assert_eq!(without_length.content_length(), None);
            assert_eq!(
                block_on(image_response(without_length, 4)).is_some(),
                accepted
            );
        }
    }

    #[test]
    fn https_client_enforces_the_timeout_without_connecting() {
        struct SlowDns;

        impl Resolve for SlowDns {
            fn resolve(&self, _: Name) -> Resolving {
                Box::pin(async {
                    spawn_blocking(|| std::thread::sleep(Duration::from_millis(250))).await?;
                    Err(std::io::Error::other("fake DNS returned no addresses").into())
                })
            }
        }

        let client = image_client(Duration::from_millis(20))
            .no_proxy()
            .dns_resolver(Arc::new(SlowDns))
            .build()
            .unwrap();
        let error = block_on(async { client.get("https://images.invalid/cat.png").send().await })
            .unwrap_err();
        assert!(error.is_timeout(), "{error:?}");
    }
}
