fn main() {
    // The app's own commands, so a capability can grant them to the hub's page.
    let commands: &'static [&'static str] = if std::env::var_os("CARGO_FEATURE_NATIVE_WINDOW_TESTS").is_some() {
        &["desk_notify", "desk_notify_permission", "desk_startup", "desk_message_take", "desk_take_dropped_image", "desk_window_action", "desk_window_probe"]
    } else {
        &["desk_notify", "desk_notify_permission", "desk_startup", "desk_message_take", "desk_take_dropped_image", "desk_window_action"]
    };
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(commands),
    ))
    .expect("tauri build");
}
