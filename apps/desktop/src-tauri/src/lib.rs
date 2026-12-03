/// KeyKeyKey Desktop — Tauri backend.
/// Handles native OS integrations: keyring, Argon2id KDF, SQLite storage.
mod argon2_cmd;
mod biometric_cmds;
mod clipboard_cmds;
mod http_client;
mod http_proxy;
mod keychain_service;
mod keyring_cmds;
mod oauth_server;
mod storage;

use storage::AppState;
use tauri::Manager;

/// `withGlobalTauri` is off (tauri.conf.json): the frontend imports
/// `@tauri-apps/api` and never reads `window.__TAURI__`, so release builds do
/// not expose the whole API bundle as a global (audit L8). The dev-only MCP
/// bridge does read `window.__TAURI__.core.invoke` / `.event.emit` to return
/// `execute_js` results, so debug builds get this minimal shim instead.
#[cfg(debug_assertions)]
const DEV_GLOBAL_TAURI_SHIM: &str = r#"
if (!window.__TAURI__) {
  const invoke = (cmd, args = {}, options) =>
    window.__TAURI_INTERNALS__.invoke(cmd, args, options);
  window.__TAURI__ = {
    core: { invoke },
    event: { emit: (event, payload) => invoke('plugin:event|emit', { event, payload }) },
  };
}
"#;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init());

    // Dev-only automation bridge. Its default config binds 0.0.0.0, which would
    // expose execute-js on the LAN; restrict it to loopback.
    #[cfg(debug_assertions)]
    let builder = builder
        .plugin(tauri_plugin_mcp_bridge::init_with_config(
            tauri_plugin_mcp_bridge::Config::localhost_only(),
        ))
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("dev-global-tauri")
                .js_init_script(DEV_GLOBAL_TAURI_SHIM)
                .build(),
        );

    builder
        .setup(|app| {
            keychain_service::init(&app.config().identifier);
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to resolve app data dir");
            let db = storage::init_db(&app_data_dir).expect("failed to initialize database");
            app.manage(AppState {
                db: std::sync::Mutex::new(db),
                app_data_dir,
            });
            app.manage(http_proxy::ProxyState {
                client: http_client::client_builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .expect("failed to build HTTP client"),
                allowed_url_prefix: std::sync::Mutex::new(None),
            });
            app.manage(std::sync::Arc::new(oauth_server::OAuthState::new()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Storage
            storage::save_vault_header,
            storage::load_vault_header,
            storage::save_encrypted_item,
            storage::load_all_encrypted_items,
            storage::delete_encrypted_item,
            storage::is_vault_setup_complete,
            storage::set_vault_setup_complete,
            storage::save_sync_config,
            storage::load_sync_config,
            storage::delete_sync_config,
            // Keyring
            keyring_cmds::save_to_keyring,
            keyring_cmds::load_from_keyring,
            keyring_cmds::delete_from_keyring,
            // Argon2
            argon2_cmd::argon2_hash,
            // HTTP proxy (bypasses CORS for WebDAV)
            http_proxy::http_proxy,
            http_proxy::set_sync_url_prefix,
            // OAuth (loopback flow + token exchange proxy)
            oauth_server::start_oauth,
            oauth_server::await_oauth_code,
            oauth_server::oauth_token_exchange,
            oauth_server::revoke_oauth_token,
            // Biometric
            biometric_cmds::biometric_is_available,
            biometric_cmds::biometric_save_dek,
            biometric_cmds::biometric_load_dek,
            biometric_cmds::biometric_clear_dek,
            // Clipboard
            clipboard_cmds::clear_clipboard,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
