//! Multi-window layer for dock-core.
//!
//! The plugin puts the operations that windows submit in one global order and tells every window, so that each
//! window can apply the same operations to its own copy of the workspace and arrive at the same state. It also opens
//! the windows that show the extra roots of a workspace. It does not interpret operations or snapshots.

mod registry;
mod sequencer;

use registry::Registry;
use sequencer::{CatchUp, Sequencer, Snapshot};
use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

/// Event carrying an ordered operation (`{ seq, origin, clientSeq, op }`) to every window.
const EVENT_APPLIED: &str = "dock:applied";
/// Event announcing that a window has joined and shows its root (`{ root, label }`).
const EVENT_WINDOW_READY: &str = "dock:window-ready";
/// Event announcing that a window is gone (`{ root, label }`).
const EVENT_WINDOW_CLOSED: &str = "dock:window-closed";

/// Adjusts the builder of every window the plugin opens for an extra root.
type WindowHook<R> = Box<dyn for<'a> Fn(WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> + Send + Sync>;

struct Config<R: Runtime> {
    primary: String,
    window_url: String,
    window_size: (f64, f64),
    window_hook: Option<WindowHook<R>>,
}

struct Shared<R: Runtime> {
    config: Config<R>,
    sequencer: Mutex<Sequencer>,
    registry: Mutex<Registry>,
}

/// What a command reports when it fails. `code` is stable and meant for programs; `message` is for people.
#[derive(Debug, Serialize)]
pub struct Error {
    code: &'static str,
    message: String,
}

impl Error {
    fn new(code: &'static str, message: impl ToString) -> Self {
        Self { code, message: message.to_string() }
    }
}

impl From<sequencer::Error> for Error {
    fn from(e: sequencer::Error) -> Self {
        let code = match e {
            sequencer::Error::NotInitialized => "not-initialized",
            sequencer::Error::InitialSnapshotMustBeZero(_) => "bad-snapshot",
            sequencer::Error::SnapshotFromTheFuture { .. } => "bad-snapshot",
            sequencer::Error::SnapshotBehindStored { .. } => "bad-snapshot",
        };
        Self::new(code, e)
    }
}

type Result<T> = std::result::Result<T, Error>;

fn lock<T>(m: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>> {
    m.lock().map_err(|_| Error::new("poisoned", "internal state is unusable after a panic"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    label: String,
    /// The window that owns restoring and reconciling (the one whose label was configured as primary).
    primary: bool,
    /// The root this window shows, if it is known yet. The primary window tells its root with `root` on the first hello.
    root: Option<String>,
    sync: CatchUp,
}

/// A window joins: it learns its role and root and receives everything it has not applied yet.
///
/// The window must already be listening for `dock:applied` (and buffering) when it calls this, so that nothing
/// sequenced between the answer and the end of the call is lost. `last_seq` is the last operation it has applied,
/// or `None` if it has no state.
#[tauri::command]
fn hello<R: Runtime>(window: WebviewWindow<R>, app: AppHandle<R>, shared: State<'_, Shared<R>>, last_seq: Option<u64>, root: Option<String>) -> Result<Hello> {
    let label = window.label().to_owned();
    let primary = label == shared.config.primary;
    let root = {
        let mut registry = lock(&shared.registry)?;
        if let Some(root) = root.as_deref().filter(|_| primary) {
            registry.claim(&label, root);
        }
        registry.root_of(&label).map(str::to_owned)
    };
    let sync = lock(&shared.sequencer)?.sync(last_seq);
    // a window that had no state has just joined; a repeated hello (catching up after a gap) is not news
    if let (Some(root), false, None) = (&root, primary, last_seq) {
        let _ = app.emit(EVENT_WINDOW_READY, serde_json::json!({ "root": root, "label": label }));
    }
    Ok(Hello { label, primary, root, sync })
}

/// Puts an operation in order and announces it to every window, the submitter included. Returns its sequence number.
/// The caller learns whether the operation was accepted from the announcement, not from this result: the sequencer
/// does not know what an operation means.
#[tauri::command]
fn submit<R: Runtime>(window: WebviewWindow<R>, app: AppHandle<R>, shared: State<'_, Shared<R>>, client_seq: u64, op: Value) -> Result<u64> {
    // numbering and announcing under one lock: the order of announcements is the order of numbers
    let mut sequencer = lock(&shared.sequencer)?;
    let applied = sequencer.submit(window.label(), client_seq, op)?;
    app.emit(EVENT_APPLIED, &applied).map_err(|e| Error::new("emit-failed", e))?;
    Ok(applied.seq)
}

/// Stores a snapshot taken by a window at the sequence number it has applied. The first one starts the workspace.
#[tauri::command]
fn snapshot<R: Runtime>(_app: AppHandle<R>, shared: State<'_, Shared<R>>, seq: u64, blob: Value) -> Result<()> {
    lock(&shared.sequencer)?.put_snapshot(Snapshot { seq, blob })?;
    Ok(())
}

/// Opens a window for `root` and returns its label. A root that already has a window gets no second one: the
/// existing label is returned. If the window cannot be created nothing is left behind.
///
/// `x` and `y` are the window's outer position in physical pixels of the virtual screen.
#[tauri::command]
async fn open_root_window<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared<R>>, root: String, x: Option<i32>, y: Option<i32>) -> Result<String> {
    let label = {
        let mut registry = lock(&shared.registry)?;
        match registry.allocate(&root) {
            Some(label) => label,
            None => return Ok(registry.label_of(&root).unwrap_or_default().to_owned()),
        }
    };
    let (w, h) = shared.config.window_size;
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(shared.config.window_url.clone().into()))
        .title(&root)
        .inner_size(w, h)
        .visible(false)
        .focused(false);
    if let Some(hook) = &shared.config.window_hook {
        builder = hook(builder);
    }
    let built = builder.build();
    let window = match built {
        Ok(window) => window,
        Err(e) => {
            lock(&shared.registry)?.release(&label);
            return Err(Error::new("window-create-failed", e));
        }
    };
    let shown = (|| -> tauri::Result<()> {
        if let (Some(x), Some(y)) = (x, y) {
            window.set_position(PhysicalPosition::new(x, y))?;
        }
        window.show()?;
        window.set_focus()
    })();
    if let Err(e) = shown {
        let _ = window.destroy();
        lock(&shared.registry)?.release(&label);
        return Err(Error::new("window-create-failed", e));
    }
    Ok(label)
}

/// Plugin settings.
pub struct Builder<R: Runtime = tauri::Wry> {
    primary: String,
    window_url: String,
    window_size: (f64, f64),
    window_hook: Option<WindowHook<R>>,
}

impl<R: Runtime> Default for Builder<R> {
    fn default() -> Self {
        Self { primary: "main".to_owned(), window_url: "index.html".to_owned(), window_size: (900.0, 600.0), window_hook: None }
    }
}

impl<R: Runtime> Builder<R> {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adjusts every window the plugin opens for an extra root (decorations, minimum size, browser arguments, ...).
    /// The plugin sets title, size, position and visibility itself.
    pub fn window<F>(mut self, hook: F) -> Self
    where
        F: for<'a> Fn(WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> + Send + Sync + 'static,
    {
        self.window_hook = Some(Box::new(hook));
        self
    }

    /// The label of the window that owns restoring and reconciling. Defaults to `main`.
    pub fn primary(mut self, label: impl Into<String>) -> Self {
        self.primary = label.into();
        self
    }

    /// The page the windows for extra roots load, relative to the app's frontend. It runs the same code as the primary
    /// window and learns its root from the plugin. Defaults to `index.html`.
    pub fn window_url(mut self, url: impl Into<String>) -> Self {
        self.window_url = url.into();
        self
    }

    /// Inner size, in logical pixels, of the windows for extra roots.
    pub fn window_size(mut self, width: f64, height: f64) -> Self {
        self.window_size = (width, height);
        self
    }

    pub fn build(self) -> TauriPlugin<R> {
        let config = Config { primary: self.primary, window_url: self.window_url, window_size: self.window_size, window_hook: self.window_hook };
        PluginBuilder::new("dock")
            .invoke_handler(tauri::generate_handler![hello, submit, snapshot, open_root_window])
            .setup(move |app, _api| {
                app.manage(Shared::<R> { config, sequencer: Mutex::new(Sequencer::new()), registry: Mutex::new(Registry::new()) });
                Ok(())
            })
            .on_event(|app, event| {
                if let RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } = event {
                    let shared = app.state::<Shared<R>>();
                    let root = shared.registry.lock().ok().and_then(|mut r| r.release(label));
                    if let Some(root) = root {
                        let _ = app.emit(EVENT_WINDOW_CLOSED, serde_json::json!({ "root": root, "label": label }));
                    }
                }
            })
            .build()
    }
}

/// The plugin with its default settings.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new().build()
}
