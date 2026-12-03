use std::path::PathBuf;

fn main() {
    // The Windows app manifest (Common-Controls v6 dependency) must be in
    // *every* linked target, test binaries included. tauri-plugin-dialog
    // builds rfd with `common-controls-v6` and muda also imports
    // `TaskDialogIndirect` from ComCtl32 v6; without the manifest Windows
    // loads ComCtl32 v5, which lacks it, and `cargo test` aborts at startup
    // with STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139). tauri-build embeds its
    // manifest through a resource linked into binaries only, so it is turned
    // off there and the same manifest (a verbatim copy of tauri-build's
    // `windows-app-manifest.xml`) is embedded by the MSVC linker into all
    // targets instead — the workaround Tauri uses in its own build.rs for its
    // tests. (`windows_attributes` only affects Windows targets.)
    if let Err(error) = tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest()),
    ) {
        panic!("tauri-build failed: {error:#}");
    }

    // Build scripts run on the host: read the *target* from Cargo's env vars,
    // not `cfg!`.
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_os == "windows" && target_env == "msvc" {
        let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap())
            .join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
    }
}
