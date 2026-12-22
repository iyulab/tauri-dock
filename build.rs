const COMMANDS: &[&str] = &[
    "hello",
    "submit",
    "snapshot",
    "switch_workspace",
    "forget_workspace",
    "open_root_window",
    "window_at",
    "relay",
    "list_root_windows",
    "destroy_window",
    "close_ack",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
