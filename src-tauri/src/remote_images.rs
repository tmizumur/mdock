use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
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
        (is_http_url(&url) && is_public_host(&url)).then_some(url)
    }
}

/// ネットに公開されたアドレスか。ループバック・社内（プライベート）・リンクローカル・
/// 共有アドレス・マルチキャスト・予約済みなどは、画像の取得先にしない。
fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            !(v4.is_unspecified()
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || a == 0
                || (a == 100 && (64..128).contains(&b)) // 共有アドレス（CGN）100.64.0.0/10
                || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24
                || (a == 198 && (18..20).contains(&b)) // ベンチマーク用 198.18.0.0/15
                || a >= 240) // 予約済み 240.0.0.0/4
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let seg = v6.segments();
            // NAT64（64:ff9b::/96）は埋め込まれた IPv4 で判断する
            if seg[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                let [_, _, _, _, _, _, hi, lo] = seg;
                return is_public_ip(IpAddr::V4(Ipv4Addr::new(
                    (hi >> 8) as u8,
                    hi as u8,
                    (lo >> 8) as u8,
                    lo as u8,
                )));
            }
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (seg[0] & 0xfe00) == 0xfc00 // ユニークローカル fc00::/7
                || (seg[0] & 0xffc0) == 0xfe80 // リンクローカル fe80::/10
                || (seg[0] & 0xffc0) == 0xfec0 // サイトローカル fec0::/10
                || (seg[0] == 0x2001 && seg[1] == 0x0db8) // 文書用 2001:db8::/32
                || seg[..6] == [0, 0, 0, 0, 0, 0]) // IPv4 互換アドレス ::/96
        }
    }
}

/// URL のホストが、取りに行ってよい宛先か。IP を直接書いたものはここで判断し、
/// 名前は接続のときに [`PublicOnlyResolver`] が解決後のアドレスで判断する。
fn is_public_host(url: &Url) -> bool {
    // URL の解析で、10 進や 16 進で書いた IPv4（2130706433、0x7f.1 など）も
    // 普通の形（127.0.0.1）にそろっている。IPv6 は [] で囲まれている。
    let Some(host) = url.host_str() else {
        return false;
    };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return is_public_ip(ip);
    }
    let name = host.trim_end_matches('.').to_ascii_lowercase();
    !name.is_empty() && name != "localhost" && !name.ends_with(".localhost")
}

/// 名前を解決し、公開アドレスだけを返す。リダイレクト先や、あとで名前の向き先が
/// 社内のアドレスに変わった場合（DNS リバインディング）も、実際に接続するアドレスで防ぐ。
struct PublicOnlyResolver;

impl Resolve for PublicOnlyResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addrs = tauri::async_runtime::spawn_blocking(move || {
                (host.as_str(), 0)
                    .to_socket_addrs()
                    .map(|a| a.collect::<Vec<_>>())
            })
            .await??;
            let public = public_addrs(addrs);
            if public.is_empty() {
                return Err("画像の取得先が公開されたアドレスではありません".into());
            }
            Ok(Box::new(public.into_iter()) as Addrs)
        })
    }
}

fn public_addrs(addrs: Vec<SocketAddr>) -> Vec<SocketAddr> {
    addrs.into_iter().filter(|a| is_public_ip(a.ip())).collect()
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
    previous <= MAX_REDIRECTS && is_http_url(to) && is_public_host(to)
}

fn image_client(timeout: Duration) -> reqwest::ClientBuilder {
    // アップデーターと同じ暗号プロバイダーを画像取得でも初期化する。
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .tls_backend_rustls()
        .timeout(timeout)
        .referer(false)
        // プロキシを通すと宛先の名前解決がプロキシ側になり、社内のアドレスを防げないため使わない
        .no_proxy()
        .dns_resolver(Arc::new(PublicOnlyResolver))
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
    use std::str::FromStr;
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
    fn rejects_loopback_private_and_reserved_addresses() {
        for blocked in [
            "0.0.0.0",
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "192.0.0.1",
            "192.0.2.1",
            "198.18.0.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::127.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "2001:db8::1",
        ] {
            assert!(!is_public_ip(blocked.parse().unwrap()), "{blocked}");
        }
        for allowed in [
            "1.1.1.1",
            "93.184.216.34",
            "172.32.0.1",
            "100.128.0.1",
            "2606:4700::1111",
            "::ffff:8.8.8.8",
            "64:ff9b::808:808",
        ] {
            assert!(is_public_ip(allowed.parse().unwrap()), "{allowed}");
        }
    }

    #[test]
    fn refuses_internal_hosts_before_and_after_redirects() {
        let state = RemoteImages::default();
        state
            .keys
            .lock()
            .unwrap()
            .insert("main".into(), "key".into());
        for target in [
            "http://127.0.0.1/a.png",
            "http://localhost:8080/a.png",
            "http://LOCALHOST./a.png",
            "http://admin.localhost/a.png",
            "http://[::1]/a.png",
            "http://[::ffff:7f00:1]/a.png",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.5/a.png",
            "http://192.168.1.1/a.png",
            "http://2130706433/a.png",
            "http://0x7f.1/a.png",
        ] {
            let uri: Uri =
                Url::parse_with_params("mdock-image://localhost/key", &[("url", target)])
                    .unwrap()
                    .as_str()
                    .parse()
                    .unwrap();
            assert!(state.authorized_url("main", &uri).is_none(), "{target}");
            assert!(!can_redirect(&Url::parse(target).unwrap(), 1), "{target}");
        }
        assert!(can_redirect(
            &Url::parse("https://8.8.8.8/a.png").unwrap(),
            1
        ));
    }

    #[test]
    fn resolver_keeps_only_public_addresses() {
        let addrs: Vec<SocketAddr> = ["127.0.0.1:0", "10.0.0.1:0", "93.184.216.34:0", "[::1]:0"]
            .iter()
            .map(|a| a.parse().unwrap())
            .collect();
        assert_eq!(
            public_addrs(addrs),
            vec!["93.184.216.34:0".parse::<SocketAddr>().unwrap()]
        );
        let local = block_on(PublicOnlyResolver.resolve(Name::from_str("localhost").unwrap()));
        assert!(local.is_err());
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
