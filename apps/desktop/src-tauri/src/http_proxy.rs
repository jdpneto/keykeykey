//! HTTP proxy commands for WebDAV sync.
//!
//! Tauri's webview runs in a browser context where cross-origin fetch() calls
//! are subject to CORS. WebDAV servers typically don't support CORS preflight,
//! so we proxy HTTP requests through Rust where there are no CORS restrictions.
//!
//! Security: All requests are validated against a configured URL prefix (set when
//! sync is configured) and must share its origin. HTTPS is enforced here too,
//! not only in TS (plain http only to localhost / 127.0.0.1 / [::1]), URLs
//! with credentials are refused, and RFC 1918 / link-local / IPv6 ULA / cloud
//! metadata addresses are blocked to prevent SSRF attacks — including IPv6
//! literals that embed such an IPv4 address (IPv4-mapped / -compatible,
//! NAT64 `64:ff9b::/96`, 6to4 `2002::/16`). Only **IP-literal** hosts are
//! checked: a hostname is never resolved here, so one that resolves into a
//! blocked range is not refused. (Resolving and blocking would break existing
//! users whose WebDAV server is a LAN name such as `nas.local`.) TLS itself (aws-lc-rs, TLS 1.3 only, X25519MLKEM768 first) is
//! pinned in `http_client.rs`.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;
use tauri::State;
use url::{Host, Url};

/// Shared state for the HTTP proxy — holds a reusable reqwest client
/// and the allowed URL prefix for SSRF protection.
pub struct ProxyState {
    pub client: reqwest::Client,
    pub allowed_url_prefix: Mutex<Option<String>>,
}

#[derive(Deserialize)]
pub struct HttpProxyRequest {
    pub url: String,
    pub method: String,
    pub headers: std::collections::HashMap<String, String>,
    /// Base64-encoded body (for PUT requests with binary data)
    pub body_b64: Option<String>,
    /// Plain text body (for PUT requests with JSON)
    pub body_text: Option<String>,
}

#[derive(Serialize)]
pub struct HttpProxyResponse {
    pub status: u16,
    pub headers: std::collections::HashMap<String, String>,
    pub body_b64: String,
    pub body_text: String,
}

/// Returns true if the IP address is in a blocked range (RFC 1918, link-local,
/// cloud metadata). Localhost (127.0.0.0/8, ::1) is allowed for development.
fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            // Allow localhost (127.0.0.0/8) for development
            if octets[0] == 127 {
                return false;
            }
            // Block RFC 1918 private ranges
            if octets[0] == 10 {
                return true;
            }
            if octets[0] == 172 && (16..=31).contains(&octets[1]) {
                return true;
            }
            if octets[0] == 192 && octets[1] == 168 {
                return true;
            }
            // Block link-local (169.254.0.0/16) — includes cloud metadata 169.254.169.254
            if octets[0] == 169 && octets[1] == 254 {
                return true;
            }
            false
        }
        IpAddr::V6(v6) => {
            // Allow ::1 (localhost)
            if v6.is_loopback() {
                return false;
            }
            // Block unique-local (fc00::/7) and link-local (fe80::/10)
            let segments = v6.segments();
            if segments[0] & 0xfe00 == 0xfc00 {
                return true;
            }
            if segments[0] & 0xffc0 == 0xfe80 {
                return true;
            }
            // IPv6 addresses that carry an IPv4 address reach that IPv4 host
            // (directly, via a NAT64 gateway or a 6to4 relay), so judge them
            // by the embedded address.
            match embedded_ipv4(&v6) {
                Some(v4) => is_blocked_ip(IpAddr::V4(v4)),
                None => false,
            }
        }
    }
}

/// The IPv4 address embedded in an IPv6 literal, for the encodings that
/// route to it:
/// * `::ffff:a.b.c.d` (IPv4-mapped) and `::a.b.c.d` (deprecated
///   IPv4-compatible) — [`Ipv6Addr::to_ipv4`] covers both;
/// * NAT64 `64:ff9b::/96` (RFC 6052 well-known prefix) and the local-use
///   `64:ff9b:1::/48` (RFC 8215) with the common /96 layout — last 32 bits;
/// * 6to4 `2002::/16` (RFC 3056) — bits 16..48.
fn embedded_ipv4(v6: &Ipv6Addr) -> Option<Ipv4Addr> {
    if let Some(v4) = v6.to_ipv4() {
        return Some(v4);
    }
    let seg = v6.segments();
    let from_segments = |hi: u16, lo: u16| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo));
    let nat64_wkp = seg[..6] == [0x64, 0xff9b, 0, 0, 0, 0];
    let nat64_local = seg[..3] == [0x64, 0xff9b, 1];
    if nat64_wkp || nat64_local {
        return Some(from_segments(seg[6], seg[7]));
    }
    if seg[0] == 0x2002 {
        return Some(from_segments(seg[1], seg[2]));
    }
    None
}

/// Shown when a URL is not https (or plain http to loopback) or carries
/// credentials. Mirrors core's `normalizeAndValidateBaseUrl` message.
const HTTPS_REQUIRED_MESSAGE: &str =
    "WebDAV sync requires HTTPS for security. Use https:// or http://localhost for local development.";

/// Plain `http://` is only acceptable to the local machine: `localhost`,
/// `127.0.0.1` or `[::1]`. (Local LAN testing against an http WebDAV server
/// needs a temporary bypass here too — see "Local Network Testing" in
/// CLAUDE.md; never commit it.)
fn is_plain_http_allowed(host: &Host<&str>) -> bool {
    match host {
        Host::Domain(domain) => domain.eq_ignore_ascii_case("localhost"),
        Host::Ipv4(v4) => *v4 == Ipv4Addr::LOCALHOST,
        Host::Ipv6(v6) => *v6 == Ipv6Addr::LOCALHOST,
    }
}

/// Checks every proxied URL (prefix, request, redirect target) must pass on
/// its own: https only (http only for loopback), no userinfo, and an IP
/// literal host must not be in a blocked range.
///
/// The host is matched via `Url::host()`, not `host_str()`: the latter keeps
/// the brackets of IPv6 literals (`[fe80::1]`), which never parse as an
/// `IpAddr`, so IPv6 hosts used to skip `is_blocked_ip` entirely.
fn validate_target(parsed: &Url) -> Result<(), String> {
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HTTPS_REQUIRED_MESSAGE.to_string());
    }
    let host = match (parsed.scheme(), parsed.host()) {
        ("https", Some(host)) => host,
        ("http", Some(host)) if is_plain_http_allowed(&host) => host,
        _ => return Err(HTTPS_REQUIRED_MESSAGE.to_string()),
    };
    let ip = match host {
        Host::Domain(_) => None,
        Host::Ipv4(v4) => Some(IpAddr::V4(v4)),
        Host::Ipv6(v6) => Some(IpAddr::V6(v6)),
    };
    if let Some(ip) = ip {
        if is_blocked_ip(ip) {
            return Err(format!("Blocked address: {ip}"));
        }
    }
    Ok(())
}

/// Parse and validate a sync URL prefix (used by `set_sync_url_prefix`).
fn validate_prefix(prefix: &str) -> Result<Url, String> {
    let parsed = Url::parse(prefix).map_err(|_| HTTPS_REQUIRED_MESSAGE.to_string())?;
    validate_target(&parsed)?;
    Ok(parsed)
}

/// Same scheme, host and (effective) port.
fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host() == b.host()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Validate a URL against the allowed prefix and blocked IP ranges.
fn validate_url(url_str: &str, allowed_prefix: &Option<String>) -> Result<(), String> {
    // Must have an allowed prefix configured
    let prefix = allowed_prefix
        .as_ref()
        .ok_or("HTTP proxy not configured — set a sync URL first")?;

    if !url_str.starts_with(prefix.as_str()) {
        return Err(format!("URL not allowed: must start with {}", prefix));
    }

    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid URL: {e}"))?;
    validate_target(&parsed)?;

    // A bare-origin prefix ("https://dav.example.com") is also a string prefix
    // of "https://dav.example.com.evil.net/…" — require the same origin.
    let prefix_parsed = validate_prefix(prefix)?;
    if !same_origin(&parsed, &prefix_parsed) {
        return Err(format!("URL not allowed: must start with {}", prefix));
    }

    Ok(())
}

/// Validate that a redirect URL targets the same host+port as the allowed prefix.
/// HTTPS to HTTP downgrades are blocked before headers are replayed.
/// Cross-host redirects are blocked to prevent SSRF and credential leakage.
fn validate_redirect_origin(url_str: &str, allowed_prefix: &Option<String>) -> Result<(), String> {
    let prefix = allowed_prefix
        .as_ref()
        .ok_or("HTTP proxy not configured — set a sync URL first")?;

    let redirect_parsed = Url::parse(url_str).map_err(|e| format!("Invalid redirect URL: {e}"))?;
    let prefix_parsed = Url::parse(prefix).map_err(|e| format!("Invalid prefix URL: {e}"))?;

    if prefix_parsed.scheme() == "https" && redirect_parsed.scheme() == "http" {
        return Err(
            "HTTPS to HTTP redirect blocked: the WebDAV server redirected to plain \
                    HTTP. Check its reverse proxy configuration so HTTPS is used end-to-end."
                .to_string(),
        );
    }

    if redirect_parsed.host() != prefix_parsed.host()
        || redirect_parsed.port() != prefix_parsed.port()
    {
        return Err(format!(
            "Redirect to different host blocked: {} vs {}",
            redirect_parsed.host_str().unwrap_or("unknown"),
            prefix_parsed.host_str().unwrap_or("unknown"),
        ));
    }

    // Same scheme/userinfo/SSRF checks as the initial request.
    validate_target(&redirect_parsed).map_err(|e| format!("Redirect blocked: {e}"))
}

/// Maximum number of redirects to follow manually.
const MAX_REDIRECTS: u8 = 5;

#[tauri::command]
pub async fn http_proxy(
    state: State<'_, ProxyState>,
    req: HttpProxyRequest,
) -> Result<HttpProxyResponse, String> {
    // Validate URL against allowlist and blocked ranges
    let allowed_prefix = { state.allowed_url_prefix.lock().unwrap().clone() };
    validate_url(&req.url, &allowed_prefix)?;

    let method = req
        .method
        .parse::<reqwest::Method>()
        .map_err(|e| format!("Invalid method: {e}"))?;

    let body_bytes: Option<Vec<u8>> = if let Some(b64) = &req.body_b64 {
        Some(
            STANDARD
                .decode(b64)
                .map_err(|e| format!("Invalid base64 body: {e}"))?,
        )
    } else {
        req.body_text.as_ref().map(|text| text.as_bytes().to_vec())
    };

    let mut current_url = req.url.clone();
    let mut current_method = method;
    let mut redirects: u8 = 0;

    loop {
        let mut builder = state.client.request(current_method.clone(), &current_url);

        // Preserve original headers only after redirect validation blocks cross-host
        // redirects and HTTPS to HTTP downgrades.
        for (key, value) in &req.headers {
            builder = builder.header(key.as_str(), value.as_str());
        }

        if let Some(ref body) = body_bytes {
            builder = builder.body(body.clone());
        }

        // TLS version failures become a clear "server must support TLS 1.3".
        let response = builder
            .send()
            .await
            .map_err(|e| crate::http_client::describe_request_error("HTTP request failed", &e))?;

        let status = response.status().as_u16();

        // Follow redirects manually to preserve Authorization header
        if (301..=308).contains(&status) && redirects < MAX_REDIRECTS {
            if let Some(location) = response.headers().get("location") {
                let location_str = location
                    .to_str()
                    .map_err(|e| format!("Invalid redirect location: {e}"))?;

                // Resolve relative URLs against the current URL
                let next_url = if location_str.starts_with("http://")
                    || location_str.starts_with("https://")
                {
                    location_str.to_string()
                } else {
                    let base =
                        Url::parse(&current_url).map_err(|e| format!("Invalid base URL: {e}"))?;
                    base.join(location_str)
                        .map_err(|e| format!("Invalid redirect URL: {e}"))?
                        .to_string()
                };

                // Validate redirect target before replaying headers on the next request.
                validate_redirect_origin(&next_url, &allowed_prefix)?;

                current_url = next_url;
                // 307/308 preserve method; others convert to GET
                if status != 307 && status != 308 {
                    current_method = reqwest::Method::GET;
                }
                redirects += 1;
                continue;
            }
        }

        // Collect response headers
        let mut resp_headers = std::collections::HashMap::new();
        for (name, value) in response.headers() {
            if let Ok(v) = value.to_str() {
                resp_headers.insert(name.as_str().to_string(), v.to_string());
            }
        }

        let bytes = response
            .bytes()
            .await
            .map_err(|e| format!("Failed to read response body: {e}"))?;

        let body_text = match String::from_utf8(bytes.to_vec()) {
            Ok(s) => s,
            Err(e) => String::from_utf8_lossy(e.as_bytes()).to_string(),
        };
        let body_b64 = STANDARD.encode(&bytes);

        return Ok(HttpProxyResponse {
            status,
            headers: resp_headers,
            body_b64,
            body_text,
        });
    }
}

/// Validate a prefix and compute the new proxy allowlist. An invalid prefix
/// clears the allowlist (fail closed) and returns the validation error.
fn apply_url_prefix(slot: &Mutex<Option<String>>, prefix: Option<String>) -> Result<(), String> {
    let validated = match prefix {
        Some(p) => validate_prefix(&p).map(|_| Some(p)),
        None => Ok(None),
    };
    let mut guard = slot.lock().unwrap();
    match validated {
        Ok(p) => {
            *guard = p;
            Ok(())
        }
        Err(e) => {
            *guard = None;
            Err(e)
        }
    }
}

/// Set the allowed URL prefix for the HTTP proxy.
/// Call this when sync is configured to restrict which URLs the proxy can reach.
/// Pass None to block all requests. The prefix itself must be https (or http
/// to loopback), carry no credentials and not name a blocked IP; otherwise the
/// proxy is left with no prefix and an error is returned.
#[tauri::command]
pub fn set_sync_url_prefix(
    state: State<'_, ProxyState>,
    prefix: Option<String>,
) -> Result<(), String> {
    apply_url_prefix(&state.allowed_url_prefix, prefix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_rfc1918_10() {
        assert!(is_blocked_ip("10.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("10.255.255.255".parse().unwrap()));
    }

    #[test]
    fn blocks_rfc1918_172() {
        assert!(is_blocked_ip("172.16.0.1".parse().unwrap()));
        assert!(is_blocked_ip("172.31.255.255".parse().unwrap()));
        assert!(!is_blocked_ip("172.15.0.1".parse().unwrap()));
        assert!(!is_blocked_ip("172.32.0.1".parse().unwrap()));
    }

    #[test]
    fn blocks_rfc1918_192() {
        assert!(is_blocked_ip("192.168.0.1".parse().unwrap()));
        assert!(is_blocked_ip("192.168.255.255".parse().unwrap()));
    }

    #[test]
    fn blocks_link_local() {
        assert!(is_blocked_ip("169.254.0.1".parse().unwrap()));
        assert!(is_blocked_ip("169.254.169.254".parse().unwrap()));
    }

    #[test]
    fn allows_localhost() {
        assert!(!is_blocked_ip("127.0.0.1".parse().unwrap()));
        assert!(!is_blocked_ip("127.0.0.2".parse().unwrap()));
    }

    #[test]
    fn allows_public_ips() {
        assert!(!is_blocked_ip("8.8.8.8".parse().unwrap()));
        assert!(!is_blocked_ip("93.184.216.34".parse().unwrap()));
    }

    #[test]
    fn validate_url_requires_prefix() {
        let result = validate_url("https://example.com", &None);
        assert!(result.is_err());
    }

    #[test]
    fn validate_url_enforces_prefix() {
        let prefix = Some("https://dav.example.com/vault".to_string());
        assert!(validate_url("https://dav.example.com/vault/file", &prefix).is_ok());
        assert!(validate_url("https://evil.com/vault", &prefix).is_err());
    }

    #[test]
    fn validate_url_blocks_metadata() {
        let prefix = Some("https://169.254.169.254".to_string());
        let result = validate_url("https://169.254.169.254/latest/meta-data", &prefix);
        assert!(result.unwrap_err().contains("Blocked address"));
    }

    #[test]
    fn validate_url_allows_localhost() {
        let prefix = Some("http://localhost:8080".to_string());
        assert!(validate_url("http://localhost:8080/dav", &prefix).is_ok());
    }

    #[test]
    fn validate_redirect_origin_allows_same_host_https_redirect() {
        let prefix = Some("https://dav.example.com/remote.php/dav".to_string());

        let result =
            validate_redirect_origin("https://dav.example.com/remote.php/dav/files", &prefix);

        assert!(result.is_ok());
    }

    #[test]
    fn validate_redirect_origin_allows_http_to_https_upgrade() {
        let prefix = Some("http://dav.example.com/remote.php/dav".to_string());

        let result = validate_redirect_origin("https://dav.example.com/remote.php/dav", &prefix);

        assert!(result.is_ok());
    }

    #[test]
    fn validate_redirect_origin_blocks_https_to_http_downgrade() {
        let prefix = Some("https://dav.example.com/remote.php/dav".to_string());

        let result = validate_redirect_origin("http://dav.example.com/remote.php/dav", &prefix);

        assert!(result
            .unwrap_err()
            .contains("HTTPS to HTTP redirect blocked"));
    }

    // ---- L14: scheme / userinfo / IPv6 enforcement in Rust -----------------

    fn target(url: &str) -> Result<(), String> {
        validate_target(&Url::parse(url).unwrap())
    }

    #[test]
    fn blocks_ipv6_ula_link_local_and_mapped_private_v4() {
        for ip in [
            "fc00::1",
            "fd12:3456:789a::1",
            "fe80::1",
            "febf::1",
            "::ffff:10.0.0.1",
            "::ffff:192.168.1.1",
            "::ffff:169.254.169.254",
            // IPv4-compatible (deprecated) form of 169.254.169.254 / 10.0.0.1
            "::a9fe:a9fe",
            "::10.0.0.1",
            // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
            "64:ff9b::a9fe:a9fe",
            "64:ff9b::c0a8:101",
            "64:ff9b::172.16.0.1",
            // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215), /96 embedding
            "64:ff9b:1::a9fe:a9fe",
            // 6to4 2002::/16 (RFC 3056): IPv4 in bits 16..48
            "2002:a9fe:a9fe::",
            "2002:c0a8:0101::1",
            "2002:0a00:0001:1234::1",
        ] {
            assert!(is_blocked_ip(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "::1",
            "2606:4700::1",
            "fec0::1",
            "::ffff:8.8.8.8",
            "::808:808",
            "64:ff9b::808:808",
            "2002:0808:0808::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!is_blocked_ip(ip.parse().unwrap()), "{ip}");
        }
    }

    #[test]
    fn ipv6_literal_hosts_are_checked_against_blocked_ranges() {
        // host_str() would return "[fd00::1]", which never parsed as an IpAddr.
        for url in [
            "https://[fd00::1]/dav",
            "https://[fe80::1]/dav",
            "https://[::ffff:192.168.1.10]/dav",
            "https://[::ffff:a9fe:a9fe]/latest/meta-data",
            "https://[64:ff9b::a9fe:a9fe]/latest/meta-data",
            "https://[64:ff9b::c0a8:101]/dav",
            "https://[::a9fe:a9fe]/latest/meta-data",
            "https://[2002:a9fe:a9fe::]/latest/meta-data",
        ] {
            assert!(
                target(url).unwrap_err().contains("Blocked address"),
                "{url}"
            );
        }
        assert!(target("https://[2606:4700::1111]/dav").is_ok());
        assert!(target("http://[::1]:8080/dav").is_ok());
    }

    #[test]
    fn validate_url_blocks_ipv6_literal_prefix_and_request() {
        let prefix = Some("https://[fd00::1]/dav".to_string());
        let result = validate_url("https://[fd00::1]/dav/vault.enc", &prefix);
        assert!(result.unwrap_err().contains("Blocked address"));
    }

    #[test]
    fn requires_https_except_loopback() {
        for url in [
            "http://dav.example.com/dav",
            "http://8.8.8.8/dav",
            "http://127.0.0.2/dav",
            "http://localhost.example.com/dav",
            "ftp://dav.example.com/dav",
            "ws://localhost/dav",
            "file:///etc/passwd",
        ] {
            assert_eq!(target(url).unwrap_err(), HTTPS_REQUIRED_MESSAGE, "{url}");
        }
        for url in [
            "https://dav.example.com/dav",
            "http://localhost:8080/dav",
            "http://LOCALHOST:8080/dav",
            "http://127.0.0.1:8080/dav",
            "http://[::1]:8080/dav",
        ] {
            assert!(target(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn rejects_userinfo() {
        for url in [
            "https://user:pass@dav.example.com/dav",
            "https://user@dav.example.com/dav",
            "https://:pass@dav.example.com/dav",
            "http://user:pass@localhost:8080/dav",
        ] {
            assert_eq!(target(url).unwrap_err(), HTTPS_REQUIRED_MESSAGE, "{url}");
        }
    }

    #[test]
    fn validate_url_rejects_http_to_non_loopback_even_if_prefix_matches() {
        let prefix = Some("http://dav.example.com".to_string());
        assert_eq!(
            validate_url("http://dav.example.com/vault.enc", &prefix).unwrap_err(),
            HTTPS_REQUIRED_MESSAGE
        );
    }

    #[test]
    fn validate_url_requires_same_origin_as_prefix() {
        let prefix = Some("https://dav.example.com".to_string());
        assert!(validate_url("https://dav.example.com/vault.enc", &prefix).is_ok());
        // String-prefix matches that are a different host or port.
        assert!(validate_url("https://dav.example.com.evil.net/x", &prefix).is_err());
        assert!(validate_url("https://dav.example.com:8443/x", &prefix).is_err());
        assert!(validate_url("https://dav.example.com@evil.net/x", &prefix).is_err());
    }

    #[test]
    fn validate_url_allows_explicit_default_port_prefix() {
        let prefix = Some("https://dav.example.com:443/dav".to_string());
        assert!(validate_url("https://dav.example.com:443/dav/x", &prefix).is_ok());
    }

    #[test]
    fn set_prefix_accepts_valid_and_clears() {
        let slot = Mutex::new(None);
        let p = "https://cloud.example.com/remote.php/dav/files/u".to_string();
        assert!(apply_url_prefix(&slot, Some(p.clone())).is_ok());
        assert_eq!(*slot.lock().unwrap(), Some(p));
        assert!(apply_url_prefix(&slot, None).is_ok());
        assert_eq!(*slot.lock().unwrap(), None);
    }

    #[test]
    fn set_prefix_rejects_invalid_and_fails_closed() {
        for bad in [
            "http://dav.example.com/dav",
            "https://user:pw@dav.example.com/dav",
            "https://[fe80::1]/dav",
            "https://192.168.1.10/dav",
            "not a url",
            "javascript:alert(1)",
        ] {
            let slot = Mutex::new(Some("https://dav.example.com".to_string()));
            assert!(
                apply_url_prefix(&slot, Some(bad.to_string())).is_err(),
                "{bad}"
            );
            assert_eq!(*slot.lock().unwrap(), None, "{bad} must clear the prefix");
        }
    }

    #[test]
    fn validate_redirect_origin_checks_ipv6_and_userinfo() {
        let prefix = Some("https://dav.example.com/dav".to_string());
        assert!(validate_redirect_origin("https://user:pw@dav.example.com/dav", &prefix).is_err());
        // Same-host IPv6 literal redirects are still SSRF-checked.
        let v6 = Some("https://[fd00::1]/dav".to_string());
        assert!(validate_redirect_origin("https://[fd00::1]/dav/x", &v6)
            .unwrap_err()
            .contains("Blocked address"));
    }
}
