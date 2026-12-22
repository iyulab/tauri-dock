//! Workspaces kept under a name, one file each, for an app that shows a different layout to each person who signs in.
//! The page names a workspace, so a name must not be able to reach any other file.

use std::{
    io,
    path::{Path, PathBuf},
};

const MAX_LEN: usize = 100;

/// Why a text cannot name a workspace, or `None` if it can. Lower-case ASCII only: on a file system that ignores case,
/// `Kim` and `kim` would be one file, and one person would be shown the layout of another.
fn refusal(name: &str) -> Option<&'static str> {
    if name.is_empty() || name.len() > MAX_LEN {
        return Some("it must have 1 to 100 characters");
    }
    if !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_') {
        return Some("only a-z, 0-9, '-' and '_' may be used");
    }
    // Windows gives these names to devices, whatever the extension
    let numbered = |prefix: &str| name.strip_prefix(prefix).is_some_and(|n| n.len() == 1 && n != "0" && n.bytes().all(|b| b.is_ascii_digit()));
    if matches!(name, "con" | "prn" | "aux" | "nul") || numbered("com") || numbered("lpt") {
        return Some("the name is reserved by Windows");
    }
    None
}

/// The file the workspace called `name` is kept in.
pub fn file(dir: &Path, name: &str) -> Result<PathBuf, String> {
    match refusal(name) {
        None => Ok(dir.join(format!("{name}.json"))),
        Some(why) => Err(format!("{name:?} cannot name a workspace: {why}")),
    }
}

/// Removes a stored workspace and whatever was kept beside it (a file set aside, a half-written one). Returns whether
/// there was anything to remove.
pub fn forget(path: &Path) -> io::Result<bool> {
    let mut found = false;
    for suffix in ["", ".rejected", ".tmp"] {
        let mut beside = path.as_os_str().to_owned();
        beside.push(suffix);
        match std::fs::remove_file(PathBuf::from(beside)) {
            Ok(()) => found = true,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_becomes_a_file_in_the_directory() {
        assert_eq!(file(Path::new("d"), "user-17_a").unwrap(), Path::new("d").join("user-17_a.json"));
    }

    #[test]
    fn a_name_cannot_reach_another_file() {
        for name in ["", "..", "a/b", "a\\b", "c:x", "a.json", "a b", "kim\0", &"a".repeat(101)] {
            assert!(file(Path::new("d"), name).is_err(), "{name:?} must be refused");
        }
    }

    #[test]
    fn names_that_a_file_system_could_confuse_are_refused() {
        for name in ["Kim", "김", "con", "nul", "com1", "lpt9"] {
            assert!(file(Path::new("d"), name).is_err(), "{name:?} must be refused");
        }
        for name in ["com", "com0", "com10", "console", "lpt"] {
            assert!(file(Path::new("d"), name).is_ok(), "{name:?} is an ordinary name");
        }
    }

    #[test]
    fn forgetting_removes_what_was_kept_beside_the_file_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("tauri-dock-forget-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["a.json", "a.json.rejected", "a.json.tmp", "ab.json"] {
            std::fs::write(dir.join(f), "x").unwrap();
        }
        assert!(forget(&dir.join("a.json")).unwrap());
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["ab.json"]);
        assert!(!forget(&dir.join("a.json")).unwrap(), "nothing left to remove");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
