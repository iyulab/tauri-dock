//! Keeping the workspace between runs: one JSON file holding the latest snapshot.

use serde_json::{json, Value};
use std::{fs, io, path::Path};

/// The workspace stored in `path`, if the file exists and holds one. A file that cannot be read or does not have the
/// expected shape is treated as no stored workspace; it is left where it is.
pub fn load(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    let mut file: Value = serde_json::from_str(&text).ok()?;
    file.get_mut("blob").map(Value::take)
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
        let loaded = load(&path).unwrap();
        assert_eq!(serde_json::to_string(&loaded).unwrap(), serde_json::to_string(&blob).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_or_unreadable_file_is_no_workspace() {
        let dir = scratch("missing");
        assert_eq!(load(&dir.join("nope.json")), None);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("garbage.json"), "not json").unwrap();
        assert_eq!(load(&dir.join("garbage.json")), None);
        fs::write(dir.join("shape.json"), r#"{"seq":1}"#).unwrap();
        assert_eq!(load(&dir.join("shape.json")), None);
        assert!(dir.join("garbage.json").exists(), "an unreadable file is left alone");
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
        assert_eq!(load(&aside), Some(json!({ "version": 99 })));
        // a later one replaces the earlier set-aside copy rather than failing
        save(&path, 0, &json!({ "version": 100 })).unwrap();
        set_aside(&path).unwrap();
        assert_eq!(load(&aside), Some(json!({ "version": 100 })));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_replaces_the_previous_file_and_leaves_no_temporary_one() {
        let dir = scratch("replace");
        let path = dir.join("workspace.json");
        save(&path, 1, &json!({ "n": 1 })).unwrap();
        save(&path, 2, &json!({ "n": 2 })).unwrap();
        assert_eq!(load(&path), Some(json!({ "n": 2 })));
        assert!(!dir.join("workspace.json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
