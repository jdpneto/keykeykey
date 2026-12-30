//! Shared construction of `reqwest` clients.
//!
//! Every outbound HTTPS request (WebDAV sync proxy, OAuth token exchange) must
//! use a client from [`client_builder`], which pins the TLS policy:
//!
//! * Crypto: rustls (>= 0.23.49) with the **`aws-lc-rs`** provider, so the
//!   hybrid post-quantum key exchange **X25519MLKEM768** is offered first
//!   (with a P-384 key share alongside, rustls's preferred classical group, so
//!   classical servers need no HelloRetryRequest). This defeats
//!   harvest-now-decrypt-later capture of WebDAV credentials and sync traffic
//!   when the server supports it. Do **not** switch back to the `ring`
//!   provider to avoid the aws-lc-sys C build: ring has no ML-KEM, so every
//!   session would be classical-only (PQC audit 2026-12-03, finding M1).
//!   Before rustls 0.23.48, dropping the `prefer-post-quantum` feature moved
//!   X25519MLKEM768 to the *end* of the group list; the tests below pin the
//!   order so a regression of that kind fails CI.
//! * Protocol: **TLS 1.3 only**. Hybrid key exchange exists only in TLS 1.3,
//!   so allowing TLS 1.2 would let a TLS 1.2-only server (or a classical
//!   downgrade attempt) take the session back to classical key exchange
//!   (audit finding L12). A server that cannot do TLS 1.3 fails with
//!   [`TLS13_REQUIRED_MESSAGE`], or with the hedged
//!   [`TLS_HANDSHAKE_FAILED_MESSAGE`] when it only sent a generic
//!   `handshake_failure` alert (see [`describe_request_error`]).
//! * Trust anchors: **only** the Mozilla root set bundled in `webpki-roots`.
//!   The OS trust store is deliberately *not* consulted, so user-installed,
//!   MDM-pushed or corporate TLS-interception CAs cannot vouch for sync or
//!   OAuth servers. This preserves the reqwest 0.12 (`rustls-tls` =
//!   `rustls-tls-webpki-roots`) behaviour; reqwest 0.13 would otherwise use
//!   `rustls-platform-verifier` (the OS store).
//!
//! reqwest is built with `rustls-no-provider`, so building a client without a
//! preconfigured TLS config would panic — never call `reqwest::Client::new()`.

use std::error::Error as StdError;
use std::sync::Arc;

use rustls::{AlertDescription, ClientConfig, PeerIncompatible, RootCertStore};

/// User-facing error for servers that cannot complete a TLS 1.3 handshake.
pub const TLS13_REQUIRED_MESSAGE: &str = "The WebDAV server must support TLS 1.3. \
KeyKeyKey Desktop only connects over TLS 1.3 (required for post-quantum key exchange), \
and this server refused it or only offered an older TLS version. \
Enable TLS 1.3 on the server or its reverse proxy, then try again.";

/// User-facing error for a generic `handshake_failure` alert, which does not
/// prove the server lacks TLS 1.3 (see [`classify_tls_failure`]).
pub const TLS_HANDSHAKE_FAILED_MESSAGE: &str = "TLS handshake failed. \
The WebDAV server may not support TLS 1.3 (KeyKeyKey Desktop only connects over TLS 1.3), \
or its certificate or hostname configuration is wrong. \
Check that the server or its reverse proxy has TLS 1.3 enabled and a valid certificate \
for this hostname, then try again.";

/// Root store containing exactly the `webpki-roots` (Mozilla) trust anchors.
fn webpki_root_store() -> RootCertStore {
    RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    }
}

/// rustls client config: aws-lc-rs provider (X25519MLKEM768 preferred),
/// TLS 1.3 only, webpki roots only.
fn tls_config(roots: RootCertStore) -> ClientConfig {
    let mut config = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .expect("aws-lc-rs provider supports TLS 1.3")
    .with_root_certificates(roots)
    .with_no_client_auth();
    // reqwest uses a preconfigured config verbatim. Only HTTP/1.1 is compiled
    // in (no `http2` feature), so advertise exactly that, as reqwest itself
    // does for HTTP/1-only clients.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config
}

/// A `reqwest::ClientBuilder` preloaded with the pinned TLS configuration.
pub fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder().tls_backend_preconfigured(tls_config(webpki_root_store()))
}

/// Find the first `rustls::Error` in an error's source chain.
///
/// `std::io::Error::source()` skips the error it wraps (it returns the
/// *inner* error's source), and hyper/reqwest hand rustls failures up inside
/// an `io::Error`, so io errors are unwrapped explicitly via `get_ref()`.
fn find_rustls_error<'a>(err: &'a (dyn StdError + 'static)) -> Option<&'a rustls::Error> {
    let mut current = Some(err);
    while let Some(e) = current {
        if let Some(tls) = e.downcast_ref::<rustls::Error>() {
            return Some(tls);
        }
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            if let Some(inner) = io.get_ref() {
                if let Some(tls) = find_rustls_error(inner) {
                    return Some(tls);
                }
            }
        }
        current = e.source();
    }
    None
}

/// A TLS failure the UI explains in its own words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TlsFailure {
    /// The server demonstrably cannot negotiate TLS 1.3 with us.
    Tls13Required,
    /// A generic `handshake_failure` alert: most likely a server without
    /// TLS 1.3, but also sent by TLS 1.3 servers with a certificate / SNI
    /// misconfiguration, so the message must not claim either for certain.
    HandshakeFailed,
}

/// Classify a rustls error into a [`TlsFailure`], if it is one.
///
/// Definitive ([`TlsFailure::Tls13Required`]):
/// * The server answered with a TLS 1.2 (or older) ServerHello, which our
///   TLS 1.3-only config refuses.
/// * The server sent a `protocol_version` alert (the RFC 8446 answer when it
///   does not support any offered version).
///
/// Hedged ([`TlsFailure::HandshakeFailed`]): the server sent a
/// `handshake_failure` alert. TLS 1.2-only stacks such as OpenSSL without
/// TLS 1.3 ignore `supported_versions`, find none of our TLS 1.3 suites
/// acceptable and fail this way — but TLS 1.3 servers send the same alert for
/// other reasons, e.g. a CDN or reverse proxy with no certificate / vhost for
/// the requested SNI.
fn classify_tls_failure(err: &rustls::Error) -> Option<TlsFailure> {
    match err {
        rustls::Error::PeerIncompatible(
            PeerIncompatible::ServerTlsVersionIsDisabledByOurConfig
            | PeerIncompatible::ServerDoesNotSupportTls12Or13
            | PeerIncompatible::SupportedVersionsExtensionRequired,
        )
        | rustls::Error::AlertReceived(AlertDescription::ProtocolVersion) => {
            Some(TlsFailure::Tls13Required)
        }
        rustls::Error::AlertReceived(AlertDescription::HandshakeFailure) => {
            Some(TlsFailure::HandshakeFailed)
        }
        _ => None,
    }
}

/// Turn a failed request into the message surfaced to the UI. TLS version
/// failures become [`TLS13_REQUIRED_MESSAGE`], generic handshake failures
/// [`TLS_HANDSHAKE_FAILED_MESSAGE`]; anything else keeps the
/// `"{context}: {err}"` form.
pub fn describe_request_error(context: &str, err: &(dyn StdError + 'static)) -> String {
    let Some(tls) = find_rustls_error(err) else {
        return format!("{context}: {err}");
    };
    match classify_tls_failure(tls) {
        Some(TlsFailure::Tls13Required) => format!("{TLS13_REQUIRED_MESSAGE} ({tls})"),
        Some(TlsFailure::HandshakeFailed) => format!("{TLS_HANDSHAKE_FAILED_MESSAGE} ({tls})"),
        None => format!("{context}: {err}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::NamedGroup;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn root_store_is_exactly_webpki_roots() {
        let roots = webpki_root_store();
        assert!(!roots.is_empty());
        assert_eq!(roots.len(), webpki_roots::TLS_SERVER_ROOTS.len());
        assert_eq!(roots.roots, webpki_roots::TLS_SERVER_ROOTS.to_vec());
    }

    #[test]
    fn tls_config_uses_aws_lc_rs_prefers_x25519mlkem768_and_http1_alpn() {
        let config = tls_config(webpki_root_store());
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
        let provider = config.crypto_provider();
        let aws_lc = rustls::crypto::aws_lc_rs::default_provider();
        assert_eq!(provider.cipher_suites.len(), aws_lc.cipher_suites.len());
        let groups: Vec<NamedGroup> = provider.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            groups.first(),
            Some(&NamedGroup::X25519MLKEM768),
            "hybrid PQ group must be preferred: {groups:?}"
        );
        assert!(groups.contains(&NamedGroup::secp384r1));
        assert!(groups.contains(&NamedGroup::X25519));
    }

    // ---- ClientHello inspection: what we actually put on the wire ----------

    struct ClientHello {
        cipher_suites: Vec<u16>,
        supported_versions: Vec<u16>,
        supported_groups: Vec<u16>,
        key_share_groups: Vec<u16>,
    }

    fn u16_at(b: &[u8], i: usize) -> u16 {
        u16::from_be_bytes([b[i], b[i + 1]])
    }

    /// Minimal ClientHello parser (enough for the fields asserted below).
    fn parse_client_hello(record: &[u8]) -> ClientHello {
        assert_eq!(record[0], 0x16, "handshake record");
        let hs = &record[5..];
        assert_eq!(hs[0], 0x01, "ClientHello");
        let mut i = 4 + 2 + 32; // handshake header, legacy_version, random
        i += 1 + hs[i] as usize; // session id
        let cs_len = u16_at(hs, i) as usize;
        let cipher_suites = (0..cs_len / 2).map(|k| u16_at(hs, i + 2 + 2 * k)).collect();
        i += 2 + cs_len;
        i += 1 + hs[i] as usize; // compression methods
        let ext_end = i + 2 + u16_at(hs, i) as usize;
        i += 2;
        let mut hello = ClientHello {
            cipher_suites,
            supported_versions: vec![],
            supported_groups: vec![],
            key_share_groups: vec![],
        };
        while i < ext_end {
            let (typ, len) = (u16_at(hs, i), u16_at(hs, i + 2) as usize);
            let data = &hs[i + 4..i + 4 + len];
            match typ {
                // supported_versions: u8 length + u16 list
                0x002b => {
                    hello.supported_versions = (0..data[0] as usize / 2)
                        .map(|k| u16_at(data, 1 + 2 * k))
                        .collect()
                }
                // supported_groups: u16 length + u16 list
                0x000a => {
                    hello.supported_groups = (0..u16_at(data, 0) as usize / 2)
                        .map(|k| u16_at(data, 2 + 2 * k))
                        .collect()
                }
                // key_share: u16 length + (group, u16 len, key) entries
                0x0033 => {
                    let mut j = 2;
                    while j < data.len() {
                        hello.key_share_groups.push(u16_at(data, j));
                        j += 4 + u16_at(data, j + 2) as usize;
                    }
                }
                _ => {}
            }
            i += 4 + len;
        }
        hello
    }

    fn client_hello_bytes() -> Vec<u8> {
        let mut conn = rustls::ClientConnection::new(
            Arc::new(tls_config(webpki_root_store())),
            "dav.example.com".try_into().unwrap(),
        )
        .unwrap();
        let mut out = Vec::new();
        conn.write_tls(&mut out).unwrap();
        out
    }

    #[test]
    fn client_hello_offers_only_tls13_with_hybrid_pq_first() {
        let hello = parse_client_hello(&client_hello_bytes());
        // TLS 1.3 is the only version offered.
        assert_eq!(hello.supported_versions, vec![0x0304]);
        // rustls lists the provider's TLS 1.2 suites too, whatever versions
        // are enabled. That is deliberate here: a TLS 1.2-only server then
        // answers with a TLS 1.2 ServerHello, which rustls refuses with a
        // precise version error (mapped to TLS13_REQUIRED_MESSAGE), instead
        // of a generic handshake_failure. The TLS 1.3 suites come first.
        assert!(
            hello
                .cipher_suites
                .first()
                .is_some_and(|cs| cs >> 8 == 0x13),
            "TLS 1.3 suites must lead: {:x?}",
            hello.cipher_suites
        );
        // No renegotiation SCSV: rustls adds it only when TLS 1.2 is enabled.
        assert!(!hello.cipher_suites.contains(&0x00ff));
        let x25519mlkem768 = u16::from(NamedGroup::X25519MLKEM768);
        let p384 = u16::from(NamedGroup::secp384r1);
        assert_eq!(hello.supported_groups.first(), Some(&x25519mlkem768));
        // Hybrid share first, plus one share for the preferred classical
        // group so classical servers need no HelloRetryRequest. rustls 0.23.49
        // made that P-384 (was X25519): stronger, and the only classical
        // curve CNSA 2.0 still lists.
        assert_eq!(hello.key_share_groups, vec![x25519mlkem768, p384]);
    }

    #[test]
    fn builds_client_without_global_crypto_provider() {
        // Must not depend on a process-wide rustls default provider; reqwest
        // with `rustls-no-provider` would panic if it fell back to one.
        let client = client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .build();
        assert!(client.is_ok());
    }

    // ---- TLS 1.3-required error mapping ------------------------------------

    #[test]
    fn classifies_tls_version_failures() {
        // Definitive: the server demonstrably cannot do TLS 1.3.
        for err in [
            rustls::Error::PeerIncompatible(
                PeerIncompatible::ServerTlsVersionIsDisabledByOurConfig,
            ),
            rustls::Error::PeerIncompatible(PeerIncompatible::ServerDoesNotSupportTls12Or13),
            rustls::Error::PeerIncompatible(PeerIncompatible::SupportedVersionsExtensionRequired),
            rustls::Error::AlertReceived(AlertDescription::ProtocolVersion),
        ] {
            assert_eq!(
                classify_tls_failure(&err),
                Some(TlsFailure::Tls13Required),
                "{err:?}"
            );
        }
        // Ambiguous: TLS 1.2-only stacks send it, but so do TLS 1.3 servers or
        // CDNs with no certificate / vhost for the requested SNI.
        assert_eq!(
            classify_tls_failure(&rustls::Error::AlertReceived(
                AlertDescription::HandshakeFailure
            )),
            Some(TlsFailure::HandshakeFailed)
        );
        for err in [
            rustls::Error::AlertReceived(AlertDescription::BadCertificate),
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
            rustls::Error::PeerIncompatible(PeerIncompatible::NoKxGroupsInCommon),
        ] {
            assert_eq!(classify_tls_failure(&err), None, "{err:?}");
        }
    }

    #[test]
    fn handshake_failed_message_is_hedged_but_mentions_tls13() {
        assert!(!TLS_HANDSHAKE_FAILED_MESSAGE.starts_with(TLS13_REQUIRED_MESSAGE));
        assert!(TLS_HANDSHAKE_FAILED_MESSAGE.contains("may not support TLS 1.3"));
        assert!(TLS_HANDSHAKE_FAILED_MESSAGE.contains("certificate"));
    }

    #[derive(Debug)]
    struct Wrapper(Box<dyn StdError + Send + Sync>);
    impl std::fmt::Display for Wrapper {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "client error (Connect)")
        }
    }
    impl StdError for Wrapper {
        fn source(&self) -> Option<&(dyn StdError + 'static)> {
            Some(&*self.0)
        }
    }

    #[test]
    fn describe_request_error_finds_rustls_error_inside_io_error() {
        // io::Error::source() would skip the rustls error; it must still be found.
        let io = std::io::Error::other(rustls::Error::AlertReceived(
            AlertDescription::ProtocolVersion,
        ));
        let wrapped = Wrapper(Box::new(io));
        let msg = describe_request_error("HTTP request failed", &wrapped);
        assert!(msg.starts_with(TLS13_REQUIRED_MESSAGE), "{msg}");
        assert!(msg.contains("TLS 1.3"));
    }

    #[test]
    fn describe_request_error_keeps_other_errors() {
        let io = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
        let wrapped = Wrapper(Box::new(io));
        assert_eq!(
            describe_request_error("HTTP request failed", &wrapped),
            "HTTP request failed: client error (Connect)"
        );
        let cert = std::io::Error::other(rustls::Error::InvalidCertificate(
            rustls::CertificateError::UnknownIssuer,
        ));
        let msg = describe_request_error("HTTP request failed", &Wrapper(Box::new(cert)));
        assert!(!msg.contains("TLS 1.3"), "{msg}");
    }

    /// Spawn a one-shot TCP server that reads the ClientHello and answers with
    /// `reply`, emulating a server that cannot speak TLS 1.3.
    fn fake_tls_server(reply: Vec<u8>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut sock, _)) = listener.accept() {
                let _ = sock.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                // Consume the whole ClientHello record (5-byte header + body)
                // so closing never resets the connection with unread data.
                let mut header = [0u8; 5];
                if sock.read_exact(&mut header).is_ok() {
                    let mut body = vec![0u8; u16_at(&header, 3) as usize];
                    let _ = sock.read_exact(&mut body);
                }
                let _ = sock.write_all(&reply);
                let _ = sock.flush();
                // Drain until the client closes (it does after the failure),
                // instead of guessing how long it needs to read the reply.
                let _ = std::io::copy(&mut sock, &mut std::io::sink());
            }
        });
        port
    }

    fn request_error_via_reqwest(port: u16) -> String {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let err = rt
            .block_on(async {
                client_builder()
                    .build()
                    .unwrap()
                    .get(format!("https://localhost:{port}/dav"))
                    .send()
                    .await
            })
            .expect_err("handshake must fail");
        describe_request_error("HTTP request failed", &err)
    }

    #[test]
    fn server_sending_protocol_version_alert_maps_to_tls13_required() {
        // TLS 1.2 record carrying a fatal protocol_version (70) alert.
        let port = fake_tls_server(vec![0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 70]);
        let msg = request_error_via_reqwest(port);
        assert!(msg.starts_with(TLS13_REQUIRED_MESSAGE), "{msg}");
    }

    #[test]
    fn server_sending_handshake_failure_alert_maps_to_hedged_tls_message() {
        // What a TLS 1.2-only OpenSSL sends when no offered suite is TLS 1.2,
        // but also what e.g. a CDN sends for an SNI it has no certificate for.
        let port = fake_tls_server(vec![0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 40]);
        let msg = request_error_via_reqwest(port);
        assert!(msg.starts_with(TLS_HANDSHAKE_FAILED_MESSAGE), "{msg}");
        assert!(!msg.starts_with(TLS13_REQUIRED_MESSAGE), "{msg}");
    }

    #[test]
    fn server_answering_with_tls12_server_hello_maps_to_tls13_required() {
        // A TLS 1.2 ServerHello (no supported_versions extension) choosing
        // TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256: refused by our TLS 1.3-only config.
        let mut body = vec![0x03, 0x03];
        body.extend_from_slice(&[0x42; 32]); // server random
        body.push(0); // empty session id
        body.extend_from_slice(&[0xc0, 0x2f]); // cipher suite
        body.push(0); // null compression
        body.extend_from_slice(&[0x00, 0x00]); // empty extensions
        let mut hs = vec![0x02, 0x00, 0x00, body.len() as u8];
        hs.extend_from_slice(&body);
        let mut record = vec![0x16, 0x03, 0x03, 0x00, hs.len() as u8];
        record.extend_from_slice(&hs);
        let port = fake_tls_server(record);
        let msg = request_error_via_reqwest(port);
        assert!(msg.starts_with(TLS13_REQUIRED_MESSAGE), "{msg}");
    }

    // ---- Live network tests (ignored by default) ---------------------------
    //
    //   cargo test -- --ignored live_

    /// Raw rustls handshake with the production config; returns the
    /// negotiated (protocol version, key-exchange group).
    fn live_handshake(host: &str) -> (rustls::ProtocolVersion, NamedGroup) {
        let mut conn = rustls::ClientConnection::new(
            Arc::new(tls_config(webpki_root_store())),
            host.to_string().try_into().unwrap(),
        )
        .unwrap();
        let mut sock = std::net::TcpStream::connect((host, 443)).unwrap();
        sock.set_read_timeout(Some(std::time::Duration::from_secs(15)))
            .unwrap();
        while conn.is_handshaking() {
            conn.complete_io(&mut sock).expect("TLS handshake failed");
        }
        (
            conn.protocol_version().expect("protocol version"),
            conn.negotiated_key_exchange_group()
                .expect("key exchange group")
                .name(),
        )
    }

    #[test]
    #[ignore]
    fn live_https_handshake_with_webpki_roots() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let status = rt.block_on(async {
            client_builder()
                .build()
                .unwrap()
                .get("https://www.rust-lang.org/")
                .send()
                .await
                .map(|r| r.status())
        });
        assert!(status.expect("TLS request failed").is_success());
    }

    /// Cloudflare's PQ test endpoint reports the negotiated group as `kex=`.
    #[test]
    #[ignore]
    fn live_cloudflare_pq_trace_reports_x25519mlkem768() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let body = rt
            .block_on(async {
                client_builder()
                    .build()
                    .unwrap()
                    .get("https://pq.cloudflareresearch.com/cdn-cgi/trace")
                    .send()
                    .await?
                    .text()
                    .await
            })
            .expect("request failed");
        assert!(body.contains("kex=X25519MLKEM768"), "{body}");
        assert!(body.contains("tls=TLSv1.3"), "{body}");
    }

    /// The reference WebDAV host (Caddy, see the audit's Appendix C).
    #[test]
    #[ignore]
    fn live_reference_webdav_host_negotiates_x25519mlkem768() {
        let (version, group) = live_handshake("cloud.davidneto.eu");
        assert_eq!(version, rustls::ProtocolVersion::TLSv1_3);
        assert_eq!(group, NamedGroup::X25519MLKEM768);
    }
}
