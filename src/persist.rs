//! Keeping the workspace between runs: one JSON file holding the latest snapshot.

use crate::geometry::{self, Geometry};
use serde_json::{json, Value};
use std::{collections::HashMap, fs, io, path::Path};

/// What the file at the stored path holds.
#[derive(Debug, PartialEq)]
pub enum Stored {
    /// There is no file: nothing was stored (the first run).
    Absent,
    /// The workspace of the last run, as the window handed it in. Whether it is valid is for the windows to say.
    Workspace(Value),
    /// A file is there but cannot be used as a stored workspace (unreadable, truncated, not the plugin's shape). The
    /// text says why. The caller keeps the file aside and tells the application, so that the next save does not destroy
    /// the only copy.
    Unusable(String),
}

/// Reads the workspace stored in `path`.
pub fn load(path: &Path) -> Stored {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Stored::Absent,
        Err(e) => return Stored::Unusable(format!("the stored workspace file cannot be read: {e}")),
    };
    let mut file: Value = match serde_json::from_str(&text) {
        Ok(file) => file,
        Err(e) => return Stored::Unusable(format!("the stored workspace file is not valid JSON ({e}); it may have been cut off")),
    };
    match file.get_mut("blob").map(Value::take) {
        Some(blob) => Stored::Workspace(blob),
        None => Stored::Unusable("the stored workspace file has no `blob`: it was not written by this plugin".to_owned()),
    }
}

/// The positions and sizes of the windows stored beside the workspace. Whatever cannot be read (no file, an older file
/// without them, damaged entries) is left out: where a window was is never a reason not to restore the workspace.
pub fn load_windows(path: &Path) -> HashMap<String, Geometry> {
    let file: Option<Value> = fs::read_to_string(path).ok().and_then(|text| serde_json::from_str(&text).ok());
    file.as_ref().and_then(|file| file.get("windows")).map(geometry::from_json).unwrap_or_default()
}

/// The window places to start a run with: those in the file at `path`, when the feature is on and a workspace was restored
/// from it (places next to a workspace that is not used mean nothing).
pub fn windows_for_run(enabled: bool, path: Option<&Path>, workspace_restored: bool) -> HashMap<String, Geometry> {
    match path {
        Some(path) if enabled && workspace_restored => load_windows(path),
        _ => HashMap::new(),
    }
}

/// Writes the workspace so that a crash while writing leaves the previous file intact. `windows` goes into the file as
/// well when there are any.
pub fn save(path: &Path, seq: u64, blob: &Value, windows: &[(String, Geometry)]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    let temp = std::path::PathBuf::from(temp);
    let mut file = json!({ "seq": seq, "blob": blob });
    if !windows.is_empty() {
        file["windows"] = geometry::to_json(windows);
    }
    fs::write(&temp, serde_json::to_vec_pretty(&file)?)?;
    fs::rename(&temp, path)
}

/// The start of a run: the stored workspace, or why there is none worth using. An unusable file is kept aside (see
/// `set_aside`) before anything can replace it, and the reason says where it went.
pub fn restore(path: &Path) -> (Option<Value>, Option<String>) {
    match load(path) {
        Stored::Absent => (None, None),
        Stored::Workspace(blob) => (Some(blob), None),
        Stored::Unusable(why) => {
            let note = match set_aside(path) {
                Ok(Some(aside)) => format!("{why}; the file was kept as {}", aside.display()),
                Ok(None) => why,
                Err(e) => format!("{why}; it could not be kept aside either: {e}"),
            };
            (None, Some(note))
        }
    }
}

/// Moves a stored workspace that was not used out of the way (to `<file>.rejected`, replacing an earlier one), so that
/// the next save does not destroy the only copy of a layout the user may still want. Returns where it went.
pub fn set_aside(path: &Path) -> io::Result<Option<std::path::PathBuf>> {
    if !path.exists() {
        return Ok(None);
    }
    let mut aside = path.as_os_str().to_owned();
    aside.push(".rejected");
    let aside = std::path::PathBuf::from(aside);
    let _ = fs::remove_file(&aside);
    fs::rename(path, &aside)?;
    Ok(Some(aside))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored_blob(path: &Path) -> Option<Value> {
        match load(path) {
            Stored::Workspace(blob) => Some(blob),
            _ => None,
        }
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("tauri-dock-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn what_was_saved_is_loaded_unchanged_key_order_included() {
        let dir = scratch("roundtrip");
        let path = dir.join("nested").join("workspace.json");
        let blob: Value = serde_json::from_str(r#"{"version":1,"roots":{"z":{},"a":{}},"panels":{}}"#).unwrap();
        save(&path, 4, &blob, &[]).unwrap();
        let loaded = stored_blob(&path).unwrap();
        assert_eq!(serde_json::to_string(&loaded).unwrap(), serde_json::to_string(&blob).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_file_is_absent_and_a_file_that_cannot_be_used_says_why_and_stays() {
        let dir = scratch("unusable");
        assert_eq!(load(&dir.join("nope.json")), Stored::Absent);
        fs::create_dir_all(&dir).unwrap();
        // what a crash while writing in place would leave behind
        fs::write(dir.join("cut.json"), r#"{"seq": 5, "blob": {"version":1, "roots": "#).unwrap();
        fs::write(dir.join("garbage.json"), "not json").unwrap();
        fs::write(dir.join("shape.json"), r#"{"seq":1}"#).unwrap();
        fs::write(dir.join("empty.json"), "").unwrap();
        for name in ["cut.json", "garbage.json", "shape.json", "empty.json"] {
            let Stored::Unusable(why) = load(&dir.join(name)) else { panic!("{name} must be unusable") };
            assert!(why.starts_with("the stored workspace file"), "{name}: {why}");
            assert!(dir.join(name).exists(), "{name}: loading never moves or deletes");
        }
        let Stored::Unusable(cut) = load(&dir.join("cut.json")) else { unreachable!() };
        assert!(cut.contains("cut off"), "{cut}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_stored_workspace_that_was_not_used_is_kept_aside_not_overwritten() {
        let dir = scratch("aside");
        let path = dir.join("workspace.json");
        assert_eq!(set_aside(&path).unwrap(), None, "nothing to set aside");
        save(&path, 0, &json!({ "version": 99 }), &[]).unwrap();
        let aside = set_aside(&path).unwrap().unwrap();
        assert!(!path.exists());
        assert_eq!(stored_blob(&aside), Some(json!({ "version": 99 })));
        // a later one replaces the earlier set-aside copy rather than failing
        save(&path, 0, &json!({ "version": 100 }), &[]).unwrap();
        set_aside(&path).unwrap();
        assert_eq!(stored_blob(&aside), Some(json!({ "version": 100 })));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restoring_an_unusable_file_keeps_it_aside_and_reports_once() {
        let dir = scratch("restore");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("workspace.json");
        assert_eq!(restore(&path), (None, None), "first run");
        fs::write(&path, r#"{"seq": 5, "blob": {"version":1, "roots": "#).unwrap();
        let (workspace, error) = restore(&path);
        assert_eq!(workspace, None);
        let error = error.unwrap();
        assert!(error.contains("workspace.json.rejected"), "says where the file went: {error}");
        assert!(!path.exists() && dir.join("workspace.json.rejected").exists());
        assert_eq!(restore(&path), (None, None), "the next run starts clean and the file stays kept");
        save(&path, 3, &json!({ "version": 1 }), &[]).unwrap();
        assert_eq!(restore(&path), (Some(json!({ "version": 1 })), None));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_replaces_the_previous_file_and_leaves_no_temporary_one() {
        let dir = scratch("replace");
        let path = dir.join("workspace.json");
        save(&path, 1, &json!({ "n": 1 }), &[]).unwrap();
        save(&path, 2, &json!({ "n": 2 }), &[]).unwrap();
        assert_eq!(stored_blob(&path), Some(json!({ "n": 2 })));
        assert!(!dir.join("workspace.json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_positions_travel_with_the_workspace_and_an_older_file_without_them_still_restores() {
        let dir = scratch("windows");
        let path = dir.join("workspace.json");
        let windows = vec![("root-a".to_owned(), Geometry { x: 3840, y: 12, width: 900.0, height: 600.0 })];
        save(&path, 5, &json!({ "version": 1 }), &windows).unwrap();
        assert_eq!(stored_blob(&path), Some(json!({ "version": 1 })), "the workspace is read as before");
        assert_eq!(load_windows(&path), windows.iter().cloned().collect());
        // a file written without any (an older build, or no window had been opened): same workspace, no positions
        save(&path, 6, &json!({ "version": 1 }), &[]).unwrap();
        assert_eq!(stored_blob(&path), Some(json!({ "version": 1 })));
        assert!(load_windows(&path).is_empty());
        assert!(!fs::read_to_string(&path).unwrap().contains("windows"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn damaged_window_positions_never_cost_the_workspace() {
        let dir = scratch("damaged-windows");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("workspace.json");
        fs::write(&path, r#"{"seq": 2, "blob": {"version": 1}, "windows": "nonsense"}"#).unwrap();
        assert_eq!(restore(&path), (Some(json!({ "version": 1 })), None));
        assert!(load_windows(&path).is_empty());
        fs::write(&path, r#"{"seq": 2, "blob": {"version": 1}, "windows": {"a": {"x": 1, "y": 2, "width": 800, "height": 600}, "b": 5}}"#).unwrap();
        assert_eq!(restore(&path), (Some(json!({ "version": 1 })), None));
        assert_eq!(load_windows(&path).keys().collect::<Vec<_>>(), vec!["a"]);
        // no file, and a file that is not JSON at all: nothing to read
        assert!(load_windows(&dir.join("nope.json")).is_empty());
        fs::write(&path, "not json").unwrap();
        assert!(load_windows(&path).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_places_are_read_at_the_start_of_a_run_only_when_the_feature_is_on_and_the_workspace_was_restored() {
        let dir = scratch("for-run");
        let path = dir.join("workspace.json");
        let windows = vec![("r".to_owned(), Geometry { x: 1, y: 2, width: 800.0, height: 600.0 })];
        save(&path, 1, &json!({ "version": 1 }), &windows).unwrap();
        assert_eq!(windows_for_run(true, Some(&path), true).len(), 1);
        assert!(windows_for_run(false, Some(&path), true).is_empty(), "switched off");
        assert!(windows_for_run(true, Some(&path), false).is_empty(), "the workspace was not restored from this file");
        assert!(windows_for_run(true, None, true).is_empty(), "no file");
        let _ = fs::remove_dir_all(&dir);
    }
}
