tauri::Builder::default()
    .plugin(
        tauri_plugin_dock::Builder::new()
            .primary("main")             // the window that starts the workspace
            .window_url("index.html")    // what the windows for extra roots load
            .persist("workspace.json")
            .build(),
    )
