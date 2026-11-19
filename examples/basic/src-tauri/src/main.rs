use tauri::{AppHandle, Runtime, WebviewUrl, WebviewWindowBuilder};

// Set `DOCK_EXAMPLE_DEBUG_PORT` to open the DevTools protocol on that port (WebView2 on Windows), which is how the
// end-to-end tests drive the windows. Every window of an app must be given the same browser arguments.
#[cfg(windows)]
fn with_debug_port<'a, R: Runtime>(builder: WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    match std::env::var("DOCK_EXAMPLE_DEBUG_PORT") {
        Ok(port) => builder.additional_browser_args(&format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --remote-debugging-port={port}")),
        Err(_) => builder,
    }
}

#[cfg(not(windows))]
fn with_debug_port<'a, R: Runtime>(builder: WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    builder
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dock::Builder::new().primary("main").window_url("index.html").window(with_debug_port).build())
        .setup(|app| {
            let handle = app.handle();
            with_debug_port(WebviewWindowBuilder::new(handle, "main", WebviewUrl::App("index.html".into())).title("tauri-dock example").inner_size(960.0, 640.0)).build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run the example");
}
