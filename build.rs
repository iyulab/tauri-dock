const COMMANDS: &[&str] = &[
    "hello",
    "submit",
    "snapshot",
    "open_root_window",
    "window_at",
    "relay",
    "list_root_windows",
    "destroy_window",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
