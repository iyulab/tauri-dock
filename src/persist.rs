//! Keeping the workspace between runs: one JSON file holding the latest snapshot.

use serde_json::{json, Value};
use std::{fs, io, path::Path};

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

/// Writes the workspace so that a crash while writing leaves the previous file intact.
pub fn save(path: &Path, seq: u64, blob: &Value) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    let temp = std::path::PathBuf::from(temp);
    fs::write(&temp, serde_json::to_vec_pretty(&json!({ "seq": seq, "blob": blob }))?)?;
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
        save(&path, 4, &blob).unwrap();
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
        save(&path, 0, &json!({ "version": 99 })).unwrap();
        let aside = set_aside(&path).unwrap().unwrap();
        assert!(!path.exists());
        assert_eq!(stored_blob(&aside), Some(json!({ "version": 99 })));
        // a later one replaces the earlier set-aside copy rather than failing
        save(&path, 0, &json!({ "version": 100 })).unwrap();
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
        save(&path, 3, &json!({ "version": 1 })).unwrap();
        assert_eq!(restore(&path), (Some(json!({ "version": 1 })), None));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_replaces_the_previous_file_and_leaves_no_temporary_one() {
        let dir = scratch("replace");
        let path = dir.join("workspace.json");
        save(&path, 1, &json!({ "n": 1 })).unwrap();
        save(&path, 2, &json!({ "n": 2 })).unwrap();
        assert_eq!(stored_blob(&path), Some(json!({ "n": 2 })));
        assert!(!dir.join("workspace.json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
