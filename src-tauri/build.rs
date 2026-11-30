fn main() {
    // tauri.windows.conf.json bundles cli-bin/kovra.exe (the `kovra` command line), which `npm run build:cli` writes as
    // the beforeBundleCommand of `tauri build`. tauri-build fails on a missing resource, so plain `cargo build`,
    // `cargo test` and `tauri dev` get an EMPTY placeholder here; build:cli (scripts/copy-cli.mjs) replaces it before
    // bundling and refuses to copy an empty binary.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let cli = std::path::Path::new("cli-bin/kovra.exe");
        if !cli.exists() {
            std::fs::create_dir_all("cli-bin").expect("create cli-bin");
            std::fs::write(cli, b"").expect("write the cli-bin/kovra.exe placeholder");
        }
    }
    tauri_build::build()
}
