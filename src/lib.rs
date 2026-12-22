//! Multi-window layer for dock-core.
//!
//! The plugin puts the operations that windows submit in one global order and tells every window, so that each
//! window can apply the same operations to its own copy of the workspace and arrive at the same state. It also opens
//! the windows that show the extra roots of a workspace. It does not interpret operations or snapshots.

mod closing;
mod geometry;
mod idle;
mod named;
mod native;
mod persist;
mod placement;
mod registry;
mod sequencer;

use closing::Closing;
use geometry::Geometry;
use idle::Idle;
use registry::Registry;
use sequencer::{CatchUp, Sequencer, Snapshot};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    plugin::{Builder as PluginBuilder, TauriPlugin},
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, RunEvent, Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

/// Event carrying an ordered operation (`{ seq, origin, clientSeq, op }`) to every window.
const EVENT_APPLIED: &str = "dock:applied";
/// Event announcing that a window has joined and shows its root (`{ root, label }`).
const EVENT_WINDOW_READY: &str = "dock:window-ready";
/// Event announcing that a window is gone (`{ root, label }`).
const EVENT_WINDOW_CLOSED: &str = "dock:window-closed";
/// Event carrying a message from one window to another (drag feedback); it is not ordered and may be dropped.
const EVENT_RELAY: &str = "dock:relay";
/// Event announcing that the app is closing: windows stop reconciling and closing policies.
const EVENT_SHUTDOWN: &str = "dock:shutdown";
/// Event asking a window for a snapshot of its workspace, so the operations before it can be forgotten and saved.
const EVENT_SNAPSHOT_REQUEST: &str = "dock:snapshot-request";
/// Event announcing that the app changed workspace (the payload is the number of the one that ended).
const EVENT_WORKSPACE_CLOSED: &str = "dock:workspace-closed";
/// How long closing the primary window waits for its last snapshot.
const SHUTDOWN_SNAPSHOT_WAIT: Duration = Duration::from_millis(3000);

/// Where the workspace is kept between runs.
enum PersistTarget {
    /// A file name inside the app's data directory.
    AppData(String),
    Path(PathBuf),
}

impl PersistTarget {
    fn resolve<R: Runtime>(&self, app: &AppHandle<R>) -> tauri::Result<PathBuf> {
        match self {
            PersistTarget::Path(path) => Ok(path.clone()),
            PersistTarget::AppData(name) => Ok(app.path().app_data_dir()?.join(name)),
        }
    }
}

/// Where the open workspace is kept. Held while the file is written and while the workspace is changed, so that a
/// snapshot cannot land in the file of another workspace. Taken before `sequencer`.
struct Kept {
    /// The name it was opened under; `None` for the one the app starts with.
    name: Option<String>,
    path: Option<PathBuf>,
}

/// What a workspace starts from: its order (holding the stored workspace, if there is one) and what came with it.
struct Start {
    sequencer: Sequencer,
    restored: bool,
    restore_error: Option<String>,
    geometry: HashMap<String, Geometry>,
}

impl Start {
    fn from_file(number: u64, path: Option<&Path>, restore_geometry: bool) -> Self {
        // a stored workspace is the state before any operation of this run
        let mut sequencer = Sequencer::numbered(number);
        let (stored, restore_error) = path.map(persist::restore).unwrap_or((None, None));
        // where the windows were is only worth anything next to a workspace that is restored
        let geometry = persist::windows_for_run(restore_geometry, path, stored.is_some());
        let restored = match stored {
            Some(blob) => sequencer.put_snapshot(Snapshot { seq: 0, blob }).is_ok(),
            None => false,
        };
        Self { sequencer, restored, restore_error, geometry }
    }
}

/// Adjusts the builder of every window the plugin opens for an extra root.
type WindowHook<R> = Box<dyn for<'a> Fn(WebviewWindowBuilder<'a, R, AppHandle<R>>) -> WebviewWindowBuilder<'a, R, AppHandle<R>> + Send + Sync>;

struct Config<R: Runtime> {
    primary: String,
    window_url: String,
    window_size: (f64, f64),
    window_hook: Option<WindowHook<R>>,
    exit_with_primary: bool,
    persist: Option<PersistTarget>,
    named: Option<PersistTarget>,
    restore_geometry: bool,
    snapshot_every: usize,
    snapshot_idle: Duration,
    close_timeout: Duration,
}

struct Shared<R: Runtime> {
    config: Config<R>,
    /// Resolved from `config.persist` once the app exists.
    default_path: Option<PathBuf>,
    /// Resolved from `config.named`: the directory of the workspaces kept under a name.
    named_dir: Option<PathBuf>,
    kept: Mutex<Kept>,
    /// The sequence number at which a snapshot was last asked for, so a slow window is not asked again and again.
    requested_at: AtomicU64,
    /// The stored workspace was loaded from the file and no window has handed in a snapshot since.
    restored: AtomicBool,
    /// Why the stored workspace file could not be used, until the primary window has been told (once).
    restore_error: Mutex<Option<String>>,
    /// Runs out when operations have stopped coming (only counting while the workspace is persisted).
    idle: Idle,
    /// Close requests of the windows for extra roots that their pages have not yet taken up.
    closing: Closing,
    shutting_down: AtomicBool,
    sequencer: Mutex<Sequencer>,
    registry: Mutex<Registry>,
    /// Where the windows for extra roots were last seen (or stored), by root: what the next run restores and what the
    /// file is written with. An entry goes when its window is closed.
    geometry: Mutex<HashMap<String, Geometry>>,
}

impl<R: Runtime> Shared<R> {
    fn named_file(&self, name: &str) -> Result<PathBuf> {
        let dir = self.named_dir.as_deref().ok_or_else(|| Error::new("not-configured", "the app keeps no named workspaces: set Builder::named_workspaces"))?;
        named::file(dir, name).map_err(|e| Error::new("bad-name", e))
    }

    fn persisted(&self) -> bool {
        self.kept.lock().map(|kept| kept.path.is_some()).unwrap_or(false)
    }
}

/// What a command reports when it fails. `code` is stable and meant for programs; `message` is for people.
#[derive(Debug, Serialize)]
pub struct Error {
    code: &'static str,
    message: String,
}

impl Error {
    pub(crate) fn new(code: &'static str, message: impl ToString) -> Self {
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

pub(crate) type Result<T> = std::result::Result<T, Error>;

fn lock<T>(m: &Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>> {
    m.lock().map_err(|_| Error::new("poisoned", "internal state is unusable after a panic"))
}

/// Refuses a window that still speaks for a workspace the app has left.
fn same_workspace(sequencer: &Sequencer, workspace: u64) -> Result<()> {
    if sequencer.workspace() == workspace {
        return Ok(());
    }
    Err(Error::new("workspace-changed", "the app has opened another workspace since this window joined"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    label: String,
    /// The number of the workspace the window has joined. It comes with every operation, and the window names it in its
    /// calls, so that nothing meant for one workspace reaches another.
    workspace: u64,
    /// The window that owns restoring and reconciling (the one whose label was configured as primary).
    primary: bool,
    /// The root this window shows, if it is known yet. The primary window tells its root with `root` on the first hello.
    root: Option<String>,
    /// The root of the primary window, where a closing window's content goes back to.
    primary_root: Option<String>,
    sync: CatchUp,
    /// Primary window, first join only: the stored workspace file was unusable and has been kept aside, so the workspace
    /// starts from the application's initial layout. Absent when there is nothing to report.
    #[serde(skip_serializing_if = "Option::is_none")]
    restore_error: Option<String>,
}

/// A window joins: it learns its role and root and receives everything it has not applied yet.
///
/// The window must already be listening for `dock:applied` (and buffering) when it calls this, so that nothing
/// sequenced between the answer and the end of the call is lost. `last_seq` is the last operation it has applied,
/// or `None` if it has no state. `workspace` is the number it was given when it joined, `None` when it is joining.
#[tauri::command]
fn hello<R: Runtime>(window: WebviewWindow<R>, app: AppHandle<R>, shared: State<'_, Shared<R>>, last_seq: Option<u64>, root: Option<String>, workspace: Option<u64>) -> Result<Hello> {
    let sequencer = lock(&shared.sequencer)?;
    if let Some(workspace) = workspace {
        same_workspace(&sequencer, workspace)?;
    }
    let label = window.label().to_owned();
    let primary = label == shared.config.primary;
    let (root, primary_root) = {
        let mut registry = lock(&shared.registry)?;
        if let Some(root) = root.as_deref().filter(|_| primary) {
            registry.claim(&label, root);
        }
        (registry.root_of(&label).map(str::to_owned), registry.root_of(&shared.config.primary).map(str::to_owned))
    };
    let (workspace, sync) = (sequencer.workspace(), sequencer.sync(last_seq));
    drop(sequencer);
    // a window that had no state has just joined; a repeated hello (catching up after a gap) is not news
    if let (Some(root), false, None) = (&root, primary, last_seq) {
        let _ = app.emit(EVENT_WINDOW_READY, serde_json::json!({ "root": root, "label": label }));
    }
    let restore_error = if primary && last_seq.is_none() { lock(&shared.restore_error)?.take() } else { None };
    Ok(Hello { label, workspace, primary, root, primary_root, sync, restore_error })
}

/// Puts an operation in order and announces it to every window, the submitter included. Returns its sequence number.
/// The caller learns whether the operation was accepted from the announcement, not from this result: the sequencer
/// does not know what an operation means.
#[tauri::command]
fn submit<R: Runtime>(window: WebviewWindow<R>, app: AppHandle<R>, shared: State<'_, Shared<R>>, workspace: u64, client_seq: u64, op: Value) -> Result<u64> {
    let persisted = shared.persisted();
    // numbering and announcing under one lock: the order of announcements is the order of numbers
    let mut sequencer = lock(&shared.sequencer)?;
    same_workspace(&sequencer, workspace)?;
    let applied = sequencer.submit(window.label(), client_seq, op)?;
    app.emit(EVENT_APPLIED, &applied).map_err(|e| Error::new("emit-failed", e))?;
    // the operations after the last snapshot are kept so that a window can catch up; once there are many, ask the
    // submitting window (it is alive and answering) for a snapshot so they can be dropped
    let every = shared.config.snapshot_every;
    if every > 0 && sequencer.tail_len() >= every && applied.seq >= shared.requested_at.load(Ordering::Relaxed) + every as u64 {
        shared.requested_at.store(applied.seq, Ordering::Relaxed);
        let _ = app.emit_to(window.label(), EVENT_SNAPSHOT_REQUEST, applied.seq);
    }
    // a run of operations that ends well before `snapshot_every` would otherwise reach the file only at the primary
    // window's close, and a crash or force-quit would lose all of it
    if persisted && !shared.config.snapshot_idle.is_zero() {
        shared.idle.arm(shared.config.snapshot_idle, window.label());
    }
    Ok(applied.seq)
}

/// Stores a snapshot taken by a window at the sequence number it has applied. The first one starts the workspace.
#[tauri::command]
fn snapshot<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared<R>>, workspace: u64, seq: u64, blob: Value) -> Result<()> {
    let kept = lock(&shared.kept)?;
    {
        let mut sequencer = lock(&shared.sequencer)?;
        same_workspace(&sequencer, workspace)?;
        sequencer.put_snapshot(Snapshot { seq, blob: blob.clone() })?;
    }
    if let Some(path) = &kept.path {
        // a window that starts over at seq 0 while the stored workspace has not been replaced did not use it: keep the
        // old file (it may be a layout from a newer version) instead of overwriting the only copy
        if shared.restored.swap(false, Ordering::SeqCst) && seq == 0 {
            persist::set_aside(path).map_err(|e| Error::new("persist-failed", e))?;
        }
        let windows = if shared.config.restore_geometry { remember_windows(&app, &shared)? } else { Vec::new() };
        persist::save(path, seq, &blob, &windows).map_err(|e| Error::new("persist-failed", e))?;
    }
    Ok(())
}

/// Leaves the open workspace and opens the one kept under `name`, or, without a name, the one the app started with. The
/// windows of the old workspace's extra roots are destroyed; the primary window then joins again like at the start of a
/// run. What the old workspace had not handed in as a snapshot is not saved here: the primary window does that first.
#[tauri::command]
fn switch_workspace<R: Runtime>(window: WebviewWindow<R>, app: AppHandle<R>, shared: State<'_, Shared<R>>, name: Option<String>) -> Result<()> {
    if window.label() != shared.config.primary {
        return Err(Error::new("not-primary", "only the primary window changes the workspace"));
    }
    if shared.shutting_down.load(Ordering::SeqCst) {
        return Err(Error::new("closing", "the app is closing"));
    }
    let path = match name.as_deref() {
        Some(name) => Some(shared.named_file(name)?),
        None => shared.default_path.clone(),
    };
    let gone = {
        let mut kept = lock(&shared.kept)?;
        let mut sequencer = lock(&shared.sequencer)?;
        let start = Start::from_file(sequencer.workspace() + 1, path.as_deref(), shared.config.restore_geometry);
        let _ = app.emit(EVENT_WORKSPACE_CLOSED, sequencer.workspace());
        *sequencer = start.sequencer;
        *kept = Kept { name, path };
        shared.requested_at.store(0, Ordering::Relaxed);
        shared.restored.store(start.restored, Ordering::SeqCst);
        *lock(&shared.restore_error)? = start.restore_error;
        *lock(&shared.geometry)? = start.geometry;
        let gone = lock(&shared.registry)?.clear();
        gone
    };
    for label in gone.iter().filter(|label| **label != shared.config.primary) {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
    Ok(())
}

/// Removes the file of the workspace kept under `name`. Returns whether there was one. The open workspace is refused: its
/// next snapshot would write the file again.
#[tauri::command]
fn forget_workspace<R: Runtime>(window: WebviewWindow<R>, shared: State<'_, Shared<R>>, name: String) -> Result<bool> {
    if window.label() != shared.config.primary {
        return Err(Error::new("not-primary", "only the primary window removes a workspace"));
    }
    let path = shared.named_file(&name)?;
    let kept = lock(&shared.kept)?;
    if kept.name.as_deref() == Some(name.as_str()) {
        return Err(Error::new("workspace-open", "the workspace is open: open another one first"));
    }
    named::forget(&path).map_err(|e| Error::new("forget-failed", e))
}

/// How long to wait between looks at a window that has just been moved to a monitor of another scale, and how many looks.
const SETTLE_STEP: Duration = Duration::from_millis(30);
const SETTLE_LOOKS: usize = 8;

/// The monitors of the screen as placement sees them.
fn monitors<R: Runtime>(app: &AppHandle<R>) -> Vec<placement::Monitor> {
    let main = app.primary_monitor().ok().flatten().map(|m| (*m.position(), *m.size()));
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let (position, size, work) = (m.position(), m.size(), m.work_area());
            placement::Monitor {
                rect: (position.x, position.y, size.width, size.height),
                work: (work.position.x, work.position.y, work.size.width, work.size.height),
                scale: m.scale_factor(),
                primary: main.is_some_and(|(at, extent)| at == *position && extent == *size),
            }
        })
        .collect()
}

/// Puts a window (still hidden) inside the usable area of a monitor: with its top-left corner at `wanted` (physical
/// pixels of the virtual screen) on the monitor that point is on, or, without one, on the main monitor where the system
/// put it. A window larger than that area is made smaller. The window was made on whichever monitor the system chose and
/// keeps that monitor's scale until it is moved: its size is judged at the scale of the monitor it lands on, and where
/// the scales differ the system may change its size and position as it arrives, so it is looked at again and put back.
fn put_window<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>, wanted: Option<(i32, i32)>) -> tauri::Result<()> {
    let monitors = monitors(app);
    let (Ok(outer), Ok(inner), Ok(scale)) = (window.outer_size(), window.inner_size(), window.scale_factor()) else {
        // cannot tell how big the window is: put it where it was asked for
        return wanted.map_or(Ok(()), |(x, y)| window.set_position(PhysicalPosition::new(x, y)));
    };
    let target = wanted.and_then(|at| placement::monitor_for(at, &monitors)).or_else(|| placement::primary(&monitors));
    if let Some((width, height)) = target.and_then(|m| placement::fitted_inner((outer.width, outer.height), (inner.width, inner.height), scale, &m)) {
        window.set_size(LogicalSize::new(width, height))?;
    }
    let Some(wanted) = wanted else { return Ok(()) };
    let first = placement::place_dropped(wanted, (outer.width, outer.height), scale, &monitors).unwrap_or(wanted);
    window.set_position(PhysicalPosition::new(first.0, first.1))?;
    let rescaled = placement::monitor_for(wanted, &monitors).is_some_and(|m| (m.scale - scale).abs() > f64::EPSILON);
    if !rescaled {
        return Ok(());
    }
    let mut settled = 0;
    for _ in 0..SETTLE_LOOKS {
        std::thread::sleep(SETTLE_STEP);
        let (Ok(at), Ok(size)) = (window.outer_position(), window.outer_size()) else { break };
        match placement::correction(wanted, (at.x, at.y), (size.width, size.height), &monitors) {
            Some(fix) => {
                window.set_position(PhysicalPosition::new(fix.0, fix.1))?;
                settled = 0;
            }
            None => {
                settled += 1;
                if settled == 2 {
                    break;
                }
            }
        }
    }
    Ok(())
}

/// Where a window of the app is now, for storing: `None` while it is minimized, maximized or full screen (what it would
/// report then is not where the user put it).
fn read_geometry<R: Runtime>(window: &WebviewWindow<R>) -> Option<Geometry> {
    if window.is_minimized().ok()? || window.is_maximized().ok()? || window.is_fullscreen().ok()? {
        return None;
    }
    let (at, inner, scale) = (window.outer_position().ok()?, window.inner_size().ok()?, window.scale_factor().ok()?);
    (scale.is_finite() && scale > 0.0).then(|| Geometry { x: at.x, y: at.y, width: inner.width as f64 / scale, height: inner.height as f64 / scale })
}

/// The windows for extra roots as they are now, with the ones that could not be read (or are not open yet) as they were
/// last known, in the order of their roots.
fn remember_windows<R: Runtime>(app: &AppHandle<R>, shared: &Shared<R>) -> Result<Vec<(String, Geometry)>> {
    let open: Vec<(String, String)> = lock(&shared.registry)?.entries().into_iter().filter(|(label, _)| *label != shared.config.primary).collect();
    let seen = open.into_iter().map(|(label, root)| (root, app.get_webview_window(&label).as_ref().and_then(read_geometry))).collect();
    Ok(geometry::merge(&mut *lock(&shared.geometry)?, seen))
}

/// Opens a window for `root` and returns its label. A root that already has a window gets no second one: the
/// existing label is returned. If the window cannot be created nothing is left behind.
///
/// `x` and `y` are the window's outer position in physical pixels of the virtual screen.
#[tauri::command]
async fn open_root_window<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared<R>>, workspace: u64, root: String, x: Option<i32>, y: Option<i32>) -> Result<String> {
    let label = {
        let sequencer = lock(&shared.sequencer)?;
        same_workspace(&sequencer, workspace)?;
        let mut registry = lock(&shared.registry)?;
        match registry.allocate(&root) {
            Some(label) => label,
            None => return Ok(registry.label_of(&root).unwrap_or_default().to_owned()),
        }
    };
    // with no place asked for, a window comes back where it was last stored for its root
    let known = lock(&shared.geometry)?.get(&root).copied();
    let restoring = geometry::for_restore(shared.config.restore_geometry, shared.persisted(), x.is_some(), known);
    let (w, h) = restoring.map_or(shared.config.window_size, |g| (g.width, g.height));
    // a root id is an arbitrary identifier, not something to show: start from the primary window's title (the app can
    // adjust it with the window hook)
    let title = app.get_webview_window(&shared.config.primary).and_then(|primary| primary.title().ok()).unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(shared.config.window_url.clone().into()))
        .title(title)
        .inner_size(w, h)
        .visible(false)
        .focused(false);
    if let Some(hook) = &shared.config.window_hook {
        builder = hook(builder);
    }
    let window = match builder.build() {
        Ok(window) => window,
        Err(e) => {
            lock(&shared.registry)?.release(&label);
            return Err(Error::new("window-create-failed", e));
        }
    };
    let shown = (|| -> tauri::Result<()> {
        match (x, y, restoring) {
            (Some(x), Some(y), _) => put_window(&app, &window, Some((x, y)))?,
            // the stored place only where a monitor still is: a window of an unplugged monitor opens where the system puts
            // it, at its stored size
            (_, _, Some(g)) => put_window(&app, &window, placement::restorable_position((g.x, g.y), &monitors(&app)))?,
            _ => {}
        }
        window.show()?;
        window.set_focus()
    })();
    if let Err(e) = shown {
        let _ = window.destroy();
        lock(&shared.registry)?.release(&label);
        return Err(Error::new("window-create-failed", e));
    }
    // the app may have changed workspace while the window was being made: the window was not there to be taken down then
    let still = same_workspace(&*lock(&shared.sequencer)?, workspace);
    if let Err(e) = still {
        let _ = window.destroy();
        return Err(e);
    }
    Ok(label)
}

#[derive(Serialize)]
struct Point {
    x: f64,
    y: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowHit {
    label: String,
    /// The root the window shows; `None` for a window of the app that does not show one.
    root: Option<String>,
    /// The point in that window's own viewport, in CSS pixels.
    client: Point,
}

#[derive(Serialize)]
struct WindowAt {
    /// The point that was asked about, in physical pixels of the virtual screen.
    point: Point,
    hit: Option<WindowHit>,
}

/// Which window of this app is topmost under a screen point, with the point in that window's viewport.
/// Without a point the current cursor position is used. Windows can overlap and only the operating system knows which
/// is in front, so this asks it; where that is not implemented it fails with the code `unsupported`.
#[tauri::command]
fn window_at<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared<R>>, x: Option<f64>, y: Option<f64>) -> Result<WindowAt> {
    let point = match (x, y) {
        (Some(x), Some(y)) => Point { x, y },
        _ => {
            let p = app.cursor_position().map_err(|e| Error::new("no-cursor", e))?;
            Point { x: p.x, y: p.y }
        }
    };
    let hit = match native::top_level_window_at(&app, point.x.round() as i32, point.y.round() as i32)? {
        None => None,
        Some(label) => {
            let window = app.get_webview_window(&label);
            let origin = window.as_ref().and_then(|w| w.inner_position().ok());
            let scale = window.as_ref().and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
            origin.map(|o| WindowHit {
                root: lock(&shared.registry).ok().and_then(|r| r.root_of(&label).map(str::to_owned)),
                client: Point { x: (point.x - o.x as f64) / scale, y: (point.y - o.y as f64) / scale },
                label,
            })
        }
    };
    Ok(WindowAt { point, hit })
}

/// Sends a message to one window. Used for drag feedback: not ordered, may be dropped, never changes the workspace.
#[tauri::command]
fn relay<R: Runtime>(app: AppHandle<R>, label: String, message: Value) -> Result<()> {
    app.emit_to(label.as_str(), EVENT_RELAY, message).map_err(|e| Error::new("emit-failed", e))
}

#[derive(Serialize)]
struct RootWindow {
    label: String,
    root: String,
}

/// The windows that show a root, with their roots.
#[tauri::command]
fn list_root_windows<R: Runtime>(_app: AppHandle<R>, shared: State<'_, Shared<R>>) -> Result<Vec<RootWindow>> {
    let registry = lock(&shared.registry)?;
    Ok(registry.entries().into_iter().map(|(label, root)| RootWindow { label, root }).collect())
}

/// Destroys the window that shows `root`. Returns whether there was one. The primary window is not closed this way.
#[tauri::command]
fn destroy_window<R: Runtime>(app: AppHandle<R>, shared: State<'_, Shared<R>>, root: String) -> Result<bool> {
    let label = match lock(&shared.registry)?.label_of(&root) {
        Some(label) => label.to_owned(),
        None => return Ok(false),
    };
    if label == shared.config.primary {
        return Err(Error::new("primary", "the primary window is closed by the user and ends the app"));
    }
    match app.get_webview_window(&label) {
        Some(window) => window.destroy().map(|_| true).map_err(|e| Error::new("destroy-failed", e)),
        None => Ok(false),
    }
}

/// The page of a window confirms that it has received a request to close the window and will decide what to do with it
/// (move the panels away and close, or keep the window open). Without this the plugin ends the window after
/// `close_timeout`: a page that cannot answer is dead.
#[tauri::command]
fn close_ack<R: Runtime>(window: WebviewWindow<R>, shared: State<'_, Shared<R>>) {
    shared.closing.settle(window.label());
}

/// Plugin settings.
pub struct Builder<R: Runtime = tauri::Wry> {
    primary: String,
    window_url: String,
    window_size: (f64, f64),
    window_hook: Option<WindowHook<R>>,
    exit_with_primary: bool,
    persist: Option<PersistTarget>,
    named: Option<PersistTarget>,
    restore_geometry: bool,
    snapshot_every: usize,
    snapshot_idle: Duration,
    close_timeout: Duration,
}

impl<R: Runtime> Default for Builder<R> {
    fn default() -> Self {
        Self {
            primary: "main".to_owned(),
            window_url: "index.html".to_owned(),
            window_size: (900.0, 600.0),
            window_hook: None,
            exit_with_primary: true,
            persist: None,
            named: None,
            restore_geometry: true,
            snapshot_every: 256,
            snapshot_idle: Duration::from_secs(2),
            close_timeout: Duration::from_secs(5),
        }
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

    /// Whether closing the primary window ends the app: every other window is destroyed and the app exits. Defaults to
    /// `true`. With `false` the app handles the primary window's close request itself.
    pub fn exit_with_primary(mut self, exit: bool) -> Self {
        self.exit_with_primary = exit;
        self
    }

    /// Keeps the workspace in a file of this name in the app's data directory and starts from it on the next run. The
    /// file is written whenever a window hands in a snapshot, and when the primary window closes.
    pub fn persist(mut self, file_name: impl Into<String>) -> Self {
        self.persist = Some(PersistTarget::AppData(file_name.into()));
        self
    }

    /// Like `persist`, with the file at `path`.
    pub fn persist_to(mut self, path: impl Into<PathBuf>) -> Self {
        self.persist = Some(PersistTarget::Path(path.into()));
        self
    }

    /// Lets the primary window open workspaces kept under a name of their own, for instance one per person who signs in
    /// (`openWorkspace`, `Host.switchWorkspace`, `forgetWorkspace` in the page): each is a file in this directory inside the
    /// app's data directory. The app still starts with the workspace of `persist`, or, without it, with one that is not
    /// kept. Without this setting those calls are refused.
    pub fn named_workspaces(mut self, directory: impl Into<String>) -> Self {
        self.named = Some(PersistTarget::AppData(directory.into()));
        self
    }

    /// Like `named_workspaces`, with the directory at `path`.
    pub fn named_workspaces_in(mut self, path: impl Into<PathBuf>) -> Self {
        self.named = Some(PersistTarget::Path(path.into()));
        self
    }

    /// With `persist`: whether the windows for extra roots come back at the position and size they had. Their places are
    /// stored in the same file whenever it is written and, on the next run, each window opens where its root was last seen;
    /// a position on a monitor that is no longer there is dropped (the window opens where the system puts it, at its stored
    /// size) and a window too big for its monitor is made smaller. The primary window is the app's own and is not
    /// included. With `false` nothing is stored or used and the windows open at the default place and size. Defaults to
    /// `true`.
    pub fn restore_window_geometry(mut self, restore: bool) -> Self {
        self.restore_geometry = restore;
        self
    }

    /// Asks a window for a snapshot once this many operations have piled up after the last one. `0` never asks.
    /// Defaults to 256.
    pub fn snapshot_every(mut self, operations: usize) -> Self {
        self.snapshot_every = operations;
        self
    }

    /// With `persist`: asks a window for a snapshot once operations have stopped for this long, so that the file holds
    /// the latest arrangement shortly after a change and not only every `snapshot_every` operations or when the primary
    /// window closes. What a crash or force-quit can lose is at most the operations of the last `snapshot_idle` (and,
    /// during a run of operations without a pause, up to `snapshot_every`). `Duration::ZERO` never asks. Defaults to 2
    /// seconds.
    pub fn snapshot_idle(mut self, idle: Duration) -> Self {
        self.snapshot_idle = idle;
        self
    }

    /// How long a window for an extra root has to take up a request to close it. Its page answers at once (it then moves
    /// the panels away and closes the window itself); a page that is dead cannot, and without this the window could not
    /// be closed. Once the time is up the plugin destroys the window, and the primary window takes its content back.
    /// `Duration::ZERO` waits forever. Defaults to 5 seconds.
    pub fn close_timeout(mut self, timeout: Duration) -> Self {
        self.close_timeout = timeout;
        self
    }

    pub fn build(self) -> TauriPlugin<R> {
        let config = Config {
            primary: self.primary,
            window_url: self.window_url,
            window_size: self.window_size,
            window_hook: self.window_hook,
            exit_with_primary: self.exit_with_primary,
            persist: self.persist,
            named: self.named,
            restore_geometry: self.restore_geometry,
            snapshot_every: self.snapshot_every,
            snapshot_idle: self.snapshot_idle,
            close_timeout: self.close_timeout,
        };
        PluginBuilder::new("dock")
            .invoke_handler(tauri::generate_handler![hello, submit, snapshot, switch_workspace, forget_workspace, open_root_window, window_at, relay, list_root_windows, destroy_window, close_ack])
            .setup(move |app, _api| {
                let default_path = config.persist.as_ref().map(|target| target.resolve(app)).transpose()?;
                let named_dir = config.named.as_ref().map(|target| target.resolve(app)).transpose()?;
                let start = Start::from_file(1, default_path.as_deref(), config.restore_geometry);
                app.manage(Shared::<R> {
                    config,
                    kept: Mutex::new(Kept { name: None, path: default_path.clone() }),
                    default_path,
                    named_dir,
                    requested_at: AtomicU64::new(0),
                    restored: AtomicBool::new(start.restored),
                    restore_error: Mutex::new(start.restore_error),
                    idle: Idle::new(),
                    closing: Closing::new(),
                    shutting_down: AtomicBool::new(false),
                    sequencer: Mutex::new(start.sequencer),
                    registry: Mutex::new(Registry::new()),
                    geometry: Mutex::new(start.geometry),
                });
                // asks for a snapshot whenever operations have stopped coming for `snapshot_idle`
                let app = app.clone();
                std::thread::spawn(move || {
                    let shared = app.state::<Shared<R>>();
                    loop {
                        let label = shared.idle.next();
                        let behind = shared.sequencer.lock().map(|s| s.tail_len() > 0).unwrap_or(false);
                        if behind && !shared.shutting_down.load(Ordering::SeqCst) {
                            let _ = app.emit_to(label.as_str(), EVENT_SNAPSHOT_REQUEST, ());
                        }
                    }
                });
                Ok(())
            })
            .on_event(|app, event| {
                let RunEvent::WindowEvent { label, event, .. } = event else { return };
                let shared = app.state::<Shared<R>>();
                match event {
                    WindowEvent::CloseRequested { api, .. } if shared.config.exit_with_primary && *label == shared.config.primary => {
                        if shared.shutting_down.swap(true, Ordering::SeqCst) {
                            return; // already shutting down: let this close go through
                        }
                        // the primary window ends the app: tell the windows so they stop reconciling, save the
                        // workspace as the primary window sees it, then take the other windows down
                        api.prevent_close();
                        let _ = app.emit(EVENT_SHUTDOWN, ());
                        let app = app.clone();
                        std::thread::spawn(move || {
                            let shared = app.state::<Shared<R>>();
                            // nobody to ask when no window has started the workspace (signed out, say)
                            let started = shared.sequencer.lock().map(|s| s.is_initialized()).unwrap_or(false);
                            if started && shared.persisted() {
                                let before = shared.sequencer.lock().map(|s| s.snapshots_stored()).unwrap_or(0);
                                let _ = app.emit_to(shared.config.primary.as_str(), EVENT_SNAPSHOT_REQUEST, ());
                                let deadline = Instant::now() + SHUTDOWN_SNAPSHOT_WAIT;
                                while Instant::now() < deadline && shared.sequencer.lock().map(|s| s.snapshots_stored()).unwrap_or(before + 1) <= before {
                                    std::thread::sleep(Duration::from_millis(20));
                                }
                            }
                            for (other, window) in app.webview_windows() {
                                if other != shared.config.primary {
                                    let _ = window.destroy();
                                }
                            }
                            app.exit(0);
                        });
                    }
                    // a window the plugin opened: its page decides what a close means; one that does not answer is ended
                    WindowEvent::CloseRequested { .. } if !shared.config.close_timeout.is_zero() && shared.registry.lock().map(|r| r.root_of(label).is_some()).unwrap_or(false) => {
                        if let Some(number) = shared.closing.request(label) {
                            let app = app.clone();
                            let label = label.clone();
                            std::thread::spawn(move || {
                                let shared = app.state::<Shared<R>>();
                                std::thread::sleep(shared.config.close_timeout);
                                if shared.closing.expire(&label, number) {
                                    if let Some(window) = app.get_webview_window(&label) {
                                        let _ = window.destroy();
                                    }
                                }
                            });
                        }
                    }
                    WindowEvent::Destroyed => {
                        shared.closing.settle(label);
                        let root = shared.registry.lock().ok().and_then(|mut r| r.release(label));
                        if let Some(root) = &root {
                            if let Ok(mut known) = shared.geometry.lock() {
                                known.remove(root);
                            }
                        }
                        if let Some(root) = root {
                            let _ = app.emit(EVENT_WINDOW_CLOSED, serde_json::json!({ "root": root, "label": label }));
                        }
                    }
                    _ => {}
                }
            })
            .build()
    }
}

/// The plugin with its default settings.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R>::new().build()
}
