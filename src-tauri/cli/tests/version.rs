//! The CLI ships inside the app's installer and prints its own version (`kovra --version`): a release bump of the app
//! (tauri.conf.json) must bump kovra-cli too.

#[test]
fn the_cli_version_is_the_app_version() {
    let conf_path = concat!(env!("CARGO_MANIFEST_DIR"), "/../tauri.conf.json");
    let conf: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(conf_path).unwrap()).unwrap();
    assert_eq!(conf["version"].as_str(), Some(env!("CARGO_PKG_VERSION")), "src-tauri/cli/Cargo.toml version != tauri.conf.json version");
}
