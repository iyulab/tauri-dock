const COMMANDS: &[&str] = &["hello", "submit", "snapshot", "open_root_window"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
