#[cfg(target_os = "macos")]
fn main() {
    agent_desk_lib::window_smoke::run();
}
#[cfg(not(target_os = "macos"))]
fn main() {
    println!("native window lifecycle is macOS-only");
}
