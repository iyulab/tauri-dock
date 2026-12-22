use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

// Environment variables the end-to-end tests use; none of them has to be set to run the example.
//
// - DOCK_EXAMPLE_DEBUG_PORT opens the DevTools protocol on that port (WebView2 on Windows), which is how the tests
//   drive the windows. Every window of an app must be given the same browser arguments.
// - DOCK_EXAMPLE_PROFILE_DIR gives every window of the app that WebView2 profile directory (Windows) instead of the
//   app's default one. WebView2 processes that outlive an app keep their profile in use, and a later app with other
//   browser arguments cannot start in it, so the tests give each launch a profile of its own.
// - DOCK_EXAMPLE_STATE_FILE keeps the workspace in that file between runs. Without it the example keeps the workspace in
//   `workspace.json` in its data directory, as a real app would with `Builder::persist("workspace.json")`.
// - DOCK_EXAMPLE_NO_PERSIST (with no state file) keeps nothing between runs: every start is the default layout. The
//   end-to-end tests set it so that they neither depend on nor leave behind a layout in the data directory.
// - DOCK_EXAMPLE_NAMED_DIR keeps named workspaces in that directory instead of `workspaces` in the data directory.
// - DOCK_EXAMPLE_SNAPSHOT_EVERY asks a window for a snapshot after that many operations.
// - DOCK_EXAMPLE_SNAPSHOT_IDLE_MS asks a window for a snapshot after operations have stopped for that many milliseconds.
// - DOCK_EXAMPLE_CLOSE_TIMEOUT_MS shortens how long a window for an extra root has to take up a request to close it.
// - DOCK_EXAMPLE_GRACE_MS shortens how long a root may be without a window before it is put right.
#[cfg(windows)]
fn with_debug_port<'a, R: Runtime>(builder: WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    let builder = match std::env::var("DOCK_EXAMPLE_DEBUG_PORT") {
        Ok(port) => builder.additional_browser_args(&format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}")),
        Err(_) => builder,
    };
    match std::env::var("DOCK_EXAMPLE_PROFILE_DIR") {
        Ok(dir) => builder.data_directory(dir.into()),
        Err(_) => builder,
    }
}

#[cfg(not(windows))]
fn with_debug_port<'a, R: Runtime>(builder: WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    builder
}

/// For the end-to-end tests: asks the window with this label to close, as its close button would.
#[tauri::command]
fn request_close<R: Runtime>(app: AppHandle<R>, label: String) -> Result<(), String> {
    app.get_webview_window(&label).ok_or("no such window")?.close().map_err(|e| e.to_string())
}

fn main() {
    // every window runs the same page; the grace period reaches it in the query string
    let page = match std::env::var("DOCK_EXAMPLE_GRACE_MS") {
        Ok(ms) => format!("index.html?grace={ms}"),
        Err(_) => "index.html".to_owned(),
    };
    let mut dock = tauri_plugin_dock::Builder::new().primary("main").window_url(page.clone()).window(with_debug_port);
    if let Ok(file) = std::env::var("DOCK_EXAMPLE_STATE_FILE") {
        dock = dock.persist_to(file);
    } else if std::env::var_os("DOCK_EXAMPLE_NO_PERSIST").is_none() {
        // like a real app: the layout is kept in the app's data directory and the next run starts from it
        dock = dock.persist("workspace.json");
    }
    dock = match std::env::var("DOCK_EXAMPLE_NAMED_DIR") {
        Ok(dir) => dock.named_workspaces_in(dir),
        Err(_) => dock.named_workspaces("workspaces"),
    };
    if let Some(every) = std::env::var("DOCK_EXAMPLE_SNAPSHOT_EVERY").ok().and_then(|v| v.parse().ok()) {
        dock = dock.snapshot_every(every);
    }
    if let Some(ms) = std::env::var("DOCK_EXAMPLE_SNAPSHOT_IDLE_MS").ok().and_then(|v| v.parse().ok()) {
        dock = dock.snapshot_idle(std::time::Duration::from_millis(ms));
    }
    if let Some(ms) = std::env::var("DOCK_EXAMPLE_CLOSE_TIMEOUT_MS").ok().and_then(|v| v.parse().ok()) {
        dock = dock.close_timeout(std::time::Duration::from_millis(ms));
    }
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![request_close])
        .plugin(dock.build())
        .setup(move |app| {
            let handle = app.handle();
            with_debug_port(WebviewWindowBuilder::new(handle, "main", WebviewUrl::App(page.clone().into())).title("tauri-dock example").inner_size(960.0, 640.0)).build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run the example");
}
