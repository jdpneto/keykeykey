/// Loopback OAuth server for OAuth provider sign-in.
///
/// Binds a one-shot HTTP server on `127.0.0.1:<random-port>`, waits for
/// the OAuth provider's redirect, extracts the authorization code, and forwards
/// it to the frontend through a `tokio::sync::oneshot` channel.
use std::io::{Read, Write};
use std::net::TcpListener;
use tauri::State;
use tokio::sync::Mutex;

/// Shared state that carries the oneshot receiver between the two Tauri commands.
pub struct OAuthState {
    receiver: Mutex<Option<tokio::sync::oneshot::Receiver<String>>>,
    port: Mutex<Option<u16>>,
}

impl OAuthState {
    pub fn new() -> Self {
        Self {
            receiver: Mutex::new(None),
            port: Mutex::new(None),
        }
    }
}

/// Start the loopback OAuth server.
///
/// Returns the port number so the frontend can construct the redirect URI
/// (`http://127.0.0.1:<port>`) before opening the browser.
#[tauri::command]
pub async fn start_oauth(
    expected_state: String,
    bind_port: Option<u16>,
    oauth: State<'_, std::sync::Arc<OAuthState>>,
) -> Result<u16, String> {
    let addr = format!("127.0.0.1:{}", bind_port.unwrap_or(0));
    let listener = TcpListener::bind(&addr).map_err(|e| format!("Failed to bind: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to get local addr: {e}"))?
        .port();

    let (tx, rx) = tokio::sync::oneshot::channel::<String>();

    // Store the receiver and port so `await_oauth_code` can retrieve them.
    {
        let mut guard = oauth.receiver.lock().await;
        *guard = Some(rx);
    }
    {
        let mut guard = oauth.port.lock().await;
        *guard = Some(port);
    }

    // Spawn a blocking thread that waits for exactly one connection.
    std::thread::spawn(move || {
        // Ensure we always send *something* so the receiver never hangs.
        let send = |code: String| {
            let _ = tx.send(code);
        };

        let stream = match listener.accept() {
            Ok((stream, _addr)) => stream,
            Err(_) => {
                send(String::new());
                return;
            }
        };

        handle_connection(stream, &expected_state, send);
    });

    Ok(port)
}

/// Wait (up to 120 s) for the OAuth authorization code.
#[tauri::command]
pub async fn await_oauth_code(
    oauth: State<'_, std::sync::Arc<OAuthState>>,
) -> Result<String, String> {
    let rx = {
        let mut guard = oauth.receiver.lock().await;
        guard
            .take()
            .ok_or_else(|| "No pending OAuth flow".to_string())?
    };

    let timeout_result = tokio::time::timeout(std::time::Duration::from_secs(120), rx).await;

    let code = match timeout_result {
        Err(_) => {
            // Timeout — send dummy connection to unblock the accept() thread
            if let Some(p) = oauth.port.lock().await.take() {
                let _ = std::net::TcpStream::connect(format!("127.0.0.1:{p}"));
            }
            return Err("OAuth timed out after 120 seconds".to_string());
        }
        Ok(Err(_)) => return Err("OAuth channel closed unexpectedly".to_string()),
        Ok(Ok(c)) => c,
    };

    if code.is_empty() {
        return Err("OAuth failed: no authorization code received".to_string());
    }

    Ok(code)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn handle_connection(
    mut stream: std::net::TcpStream,
    expected_state: &str,
    send: impl FnOnce(String),
) {
    let mut buf = [0u8; 4096];
    let n = match stream.read(&mut buf) {
        Ok(n) => n,
        Err(_) => {
            send(String::new());
            return;
        }
    };
    let request = String::from_utf8_lossy(&buf[..n]);

    let (code, state) = parse_oauth_redirect(&request);

    let (status, body) =
        if let (Some(code), true) = (code, state.as_deref() == Some(expected_state)) {
            send(code);
            (
                "200 OK",
                "<html><body><h1>Sign-in complete! You can close this tab.</h1></body></html>",
            )
        } else {
            send(String::new());
            (
                "400 Bad Request",
                "<html><body><h1>Sign-in failed. Please try again.</h1></body></html>",
            )
        };

    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}

/// Extract `code` and `state` query parameters from the first line of an HTTP
/// GET request (e.g. `GET /?code=abc&state=xyz HTTP/1.1`).
fn parse_oauth_redirect(request: &str) -> (Option<String>, Option<String>) {
    let first_line = match request.lines().next() {
        Some(l) => l,
        None => return (None, None),
    };

    // Expected format: "GET /path?query HTTP/1.1"
    let path = match first_line.split_whitespace().nth(1) {
        Some(p) => p,
        None => return (None, None),
    };

    let query = match path.split_once('?') {
        Some((_, q)) => q,
        None => return (None, None),
    };

    let mut code = None;
    let mut state = None;

    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            match key {
                "code" => code = Some(urldecode(value)),
                "state" => state = Some(urldecode(value)),
                _ => {}
            }
        }
    }

    (code, state)
}

/// Minimal percent-decoding (covers the characters Google may encode in the
/// authorization code / state values).
fn urldecode(s: &str) -> String {
    let mut result = String::with_capacity(s.len());
    let mut chars = s.bytes();
    while let Some(b) = chars.next() {
        match b {
            b'%' => {
                let hi = chars.next().unwrap_or(b'0');
                let lo = chars.next().unwrap_or(b'0');
                let byte = hex_val(hi) << 4 | hex_val(lo);
                result.push(byte as char);
            }
            b'+' => result.push(' '),
            _ => result.push(b as char),
        }
    }
    result
}

fn hex_val(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        b'A'..=b'F' => b - b'A' + 10,
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Token exchange proxy (bypasses CORS for OAuth token endpoints)
// ---------------------------------------------------------------------------

/// Allowed OAuth token endpoint prefixes. Only these hosts are reachable.
const ALLOWED_TOKEN_HOSTS: &[&str] = &[
    "https://oauth2.googleapis.com/",
    "https://api.dropboxapi.com/",
    "https://login.microsoftonline.com/",
];

/// Proxy a POST request to an OAuth token endpoint from Rust, bypassing browser
/// CORS restrictions. Only allows requests to known OAuth provider hosts.
#[tauri::command]
pub async fn oauth_token_exchange(
    url: String,
    body: String,
    origin: Option<String>,
) -> Result<OAuthTokenResponse, String> {
    // Validate the URL is an allowed OAuth endpoint
    if !ALLOWED_TOKEN_HOSTS
        .iter()
        .any(|prefix| url.starts_with(prefix))
    {
        return Err(format!("URL not allowed for OAuth token exchange: {url}"));
    }

    let client = crate::http_client::client_builder()
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    let mut builder = client
        .post(&url)
        .header("Content-Type", "application/x-www-form-urlencoded");

    // Microsoft SPA type requires an Origin header for token redemption.
    // Only allow http://localhost:<port> origins to prevent arbitrary header injection.
    if let Some(origin_val) = &origin {
        if !origin_val.starts_with("http://localhost:") {
            return Err(format!(
                "Invalid origin for OAuth token exchange: {origin_val}"
            ));
        }
        builder = builder.header("Origin", origin_val.as_str());
    }

    let res = builder
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Token exchange request failed: {e}"))?;

    let status = res.status().as_u16();
    let response_body = res
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {e}"))?;

    Ok(OAuthTokenResponse {
        status,
        body: response_body,
    })
}

#[derive(serde::Serialize)]
pub struct OAuthTokenResponse {
    pub status: u16,
    pub body: String,
}

// ---------------------------------------------------------------------------
// Grant revocation (disconnecting a legacy OAuth sync provider)
// ---------------------------------------------------------------------------

/// Providers whose grant is revoked on disconnect. A closed set: the webview
/// never supplies a URL, only one of these names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RevokeProvider {
    GoogleDrive,
    Dropbox,
}

/// Endpoints used by [`revoke_grant`]; fixed in production, local in tests.
struct RevocationEndpoints {
    google_revoke: String,
    dropbox_token: String,
    dropbox_revoke: String,
}

impl RevocationEndpoints {
    /// The providers' real endpoints (same values as core's
    /// `GOOGLE_ENDPOINTS.revokeEndpoint` / `DROPBOX_ENDPOINTS`).
    fn production() -> Self {
        Self {
            google_revoke: "https://oauth2.googleapis.com/revoke".into(),
            dropbox_token: "https://api.dropboxapi.com/oauth2/token".into(),
            dropbox_revoke: "https://api.dropboxapi.com/2/auth/token/revoke".into(),
        }
    }
}

fn form(pairs: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

async fn post_ok(builder: reqwest::RequestBuilder, what: &str) -> Result<String, String> {
    let res = builder
        .send()
        .await
        .map_err(|e| crate::http_client::describe_request_error(what, &e))?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("{what}: HTTP {}", status.as_u16()));
    }
    Ok(body)
}

/// Revoke a provider grant given its refresh token.
///
/// * Google: POST the refresh token to the revocation endpoint (form body);
///   revoking a refresh token revokes the whole grant.
/// * Dropbox: `/2/auth/token/revoke` only accepts an *access* token (as a
///   bearer), so the refresh token is first traded for one; revoking it also
///   disables the refresh token behind it. (Sending the refresh token as the
///   bearer, as the webview used to, is rejected by Dropbox.)
async fn revoke_grant(
    client: &reqwest::Client,
    endpoints: &RevocationEndpoints,
    provider: RevokeProvider,
    refresh_token: &str,
    client_id: &str,
) -> Result<(), String> {
    const FORM: &str = "application/x-www-form-urlencoded";
    match provider {
        RevokeProvider::GoogleDrive => {
            let req = client
                .post(&endpoints.google_revoke)
                .header("Content-Type", FORM)
                .body(form(&[("token", refresh_token)]));
            post_ok(req, "Revocation request failed").await?;
        }
        RevokeProvider::Dropbox => {
            let req = client
                .post(&endpoints.dropbox_token)
                .header("Content-Type", FORM)
                .body(form(&[
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh_token),
                    ("client_id", client_id),
                ]));
            let body = post_ok(req, "Token refresh before revocation failed").await?;
            let access_token = serde_json::from_str::<serde_json::Value>(&body)
                .ok()
                .and_then(|v| v.get("access_token")?.as_str().map(str::to_owned))
                .ok_or("Token refresh before revocation returned no access token")?;
            let req = client
                .post(&endpoints.dropbox_revoke)
                .bearer_auth(access_token);
            post_ok(req, "Revocation request failed").await?;
        }
    }
    Ok(())
}

/// Revoke a legacy OAuth sync grant (Google Drive / Dropbox) on disconnect.
///
/// The webview cannot do this itself: its CSP (`connect-src 'self' ipc:
/// http://ipc.localhost`) blocks direct `fetch` to provider APIs. Only the
/// fixed provider endpoints in [`RevocationEndpoints::production`] are
/// reachable. Callers treat failures as best-effort.
#[tauri::command]
pub async fn revoke_oauth_token(
    provider: RevokeProvider,
    refresh_token: String,
    client_id: String,
) -> Result<(), String> {
    let client = crate::http_client::client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    revoke_grant(
        &client,
        &RevocationEndpoints::production(),
        provider,
        &refresh_token,
        &client_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_valid_redirect() {
        let req = "GET /?code=4%2FABC&state=xyz123 HTTP/1.1\r\nHost: 127.0.0.1\r\n";
        let (code, state) = parse_oauth_redirect(req);
        assert_eq!(code.as_deref(), Some("4/ABC"));
        assert_eq!(state.as_deref(), Some("xyz123"));
    }

    #[test]
    fn parse_missing_params() {
        let req = "GET / HTTP/1.1\r\n";
        let (code, state) = parse_oauth_redirect(req);
        assert!(code.is_none());
        assert!(state.is_none());
    }

    #[test]
    fn urldecode_basic() {
        assert_eq!(urldecode("hello+world"), "hello world");
        assert_eq!(urldecode("4%2Fabc"), "4/abc");
        assert_eq!(urldecode("no%20spaces"), "no spaces");
    }

    // ---- Grant revocation ---------------------------------------------------

    /// A request as seen by [`fake_http_server`].
    #[derive(Debug)]
    struct Seen {
        request_line: String,
        headers: Vec<(String, String)>,
        body: String,
    }

    impl Seen {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        }
    }

    /// Plain-http server answering one request per canned `(status, body)`
    /// reply, in order, and reporting what it received.
    fn fake_http_server(
        replies: Vec<(u16, &'static str)>,
    ) -> (String, std::sync::mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for (status, reply) in replies {
                let Ok((mut sock, _)) = listener.accept() else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                let head_end = loop {
                    let n = sock.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.split("\r\n");
                let request_line = lines.next().unwrap_or_default().to_string();
                let headers: Vec<(String, String)> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
                    .collect();
                let len = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.parse::<usize>().ok())
                    .unwrap_or(0);
                while buf.len() < head_end + len {
                    let n = sock.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
                let _ = tx.send(Seen {
                    request_line,
                    headers,
                    body,
                });
                let _ = write!(
                    sock,
                    "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
            }
        });
        (base, rx)
    }

    fn endpoints_at(base: &str) -> RevocationEndpoints {
        RevocationEndpoints {
            google_revoke: format!("{base}/revoke"),
            dropbox_token: format!("{base}/oauth2/token"),
            dropbox_revoke: format!("{base}/2/auth/token/revoke"),
        }
    }

    fn revoke_against(
        base: &str,
        provider: RevokeProvider,
        refresh_token: &str,
        client_id: &str,
    ) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let client = crate::http_client::client_builder().build().unwrap();
        rt.block_on(revoke_grant(
            &client,
            &endpoints_at(base),
            provider,
            refresh_token,
            client_id,
        ))
    }

    #[test]
    fn production_revocation_endpoints_are_fixed_https_provider_urls() {
        let e = RevocationEndpoints::production();
        assert_eq!(e.google_revoke, "https://oauth2.googleapis.com/revoke");
        assert_eq!(e.dropbox_token, "https://api.dropboxapi.com/oauth2/token");
        assert_eq!(
            e.dropbox_revoke,
            "https://api.dropboxapi.com/2/auth/token/revoke"
        );
    }

    #[test]
    fn revoke_provider_accepts_only_revocable_providers() {
        let parse = |s: &str| serde_json::from_str::<RevokeProvider>(s);
        assert_eq!(
            parse("\"google-drive\"").unwrap(),
            RevokeProvider::GoogleDrive
        );
        assert_eq!(parse("\"dropbox\"").unwrap(), RevokeProvider::Dropbox);
        for bad in ["\"onedrive\"", "\"webdav\"", "\"https://evil.example\""] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn google_revocation_posts_the_refresh_token_as_a_form() {
        let (base, seen) = fake_http_server(vec![(200, "{}")]);
        revoke_against(
            &base,
            RevokeProvider::GoogleDrive,
            "1//g+ref/tok",
            "g-client",
        )
        .unwrap();
        let req = seen.recv().unwrap();
        assert_eq!(req.request_line, "POST /revoke HTTP/1.1");
        assert_eq!(
            req.header("content-type"),
            Some("application/x-www-form-urlencoded")
        );
        assert_eq!(req.body, "token=1%2F%2Fg%2Bref%2Ftok");
    }

    #[test]
    fn google_revocation_reports_a_rejected_token() {
        let (base, _seen) = fake_http_server(vec![(400, r#"{"error":"invalid_token"}"#)]);
        let err = revoke_against(&base, RevokeProvider::GoogleDrive, "t", "c").unwrap_err();
        assert!(err.contains("400"), "{err}");
    }

    #[test]
    fn dropbox_revocation_trades_the_refresh_token_then_revokes_the_access_token() {
        let (base, seen) = fake_http_server(vec![
            (200, r#"{"access_token":"sl.access","token_type":"bearer"}"#),
            (200, "null"),
        ]);
        revoke_against(&base, RevokeProvider::Dropbox, "dbx-refresh", "dbx-client").unwrap();

        let token = seen.recv().unwrap();
        assert_eq!(token.request_line, "POST /oauth2/token HTTP/1.1");
        assert_eq!(
            token.header("content-type"),
            Some("application/x-www-form-urlencoded")
        );
        assert_eq!(
            token.body,
            "grant_type=refresh_token&refresh_token=dbx-refresh&client_id=dbx-client"
        );

        let revoke = seen.recv().unwrap();
        assert_eq!(revoke.request_line, "POST /2/auth/token/revoke HTTP/1.1");
        assert_eq!(revoke.header("authorization"), Some("Bearer sl.access"));
        // Dropbox RPC endpoints reject a form Content-Type; send no body.
        assert_eq!(revoke.header("content-type"), None);
        assert_eq!(revoke.body, "");
    }

    #[test]
    fn dropbox_revocation_stops_when_the_refresh_token_is_already_invalid() {
        let (base, seen) = fake_http_server(vec![(400, r#"{"error":"invalid_grant"}"#)]);
        let err = revoke_against(&base, RevokeProvider::Dropbox, "dead", "c").unwrap_err();
        assert!(err.contains("400"), "{err}");
        seen.recv().unwrap();
        assert!(seen
            .recv_timeout(std::time::Duration::from_millis(200))
            .is_err());
    }
}
