//! Where the windows for extra roots were, kept in the stored workspace file so that the next run opens them in the same
//! place. The key is the root id: window labels are numbered afresh every run and say nothing about what a window shows.

use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// The position and size of one window.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geometry {
    /// Outer left and top, physical pixels of the virtual screen.
    pub x: i32,
    pub y: i32,
    /// Inner size in logical pixels, so that the window looks as big on a monitor of another scale.
    pub width: f64,
    pub height: f64,
}

/// The largest size read back from a file: anything bigger is not a window size.
const LARGEST: f64 = 100_000.0;

/// The `windows` field of the stored file: one entry per root, in the order given.
pub fn to_json(windows: &[(String, Geometry)]) -> Value {
    let mut map = Map::new();
    for (root, g) in windows {
        map.insert(root.clone(), json!({ "x": g.x, "y": g.y, "width": g.width, "height": g.height }));
    }
    Value::Object(map)
}

/// Reads the `windows` field. What cannot be used is left out, one entry at a time: a damaged entry, or a field that is
/// not an object at all, costs the position of those windows and never the workspace.
pub fn from_json(value: &Value) -> HashMap<String, Geometry> {
    let Some(map) = value.as_object() else { return HashMap::new() };
    map.iter().filter_map(|(root, entry)| entry_from_json(entry).map(|g| (root.clone(), g))).collect()
}

fn entry_from_json(entry: &Value) -> Option<Geometry> {
    let number = |name: &str| entry.get(name).and_then(Value::as_f64).filter(|n| n.is_finite());
    let coordinate = |name: &str| number(name).filter(|n| n.fract() == 0.0 && n.abs() <= i32::MAX as f64).map(|n| n as i32);
    let extent = |name: &str| number(name).filter(|n| *n > 0.0 && *n <= LARGEST);
    Some(Geometry { x: coordinate("x")?, y: coordinate("y")?, width: extent("width")?, height: extent("height")? })
}

/// What a window for `root` is restored to: the stored place, but only while the feature is on, the workspace is kept in a
/// file, and no place was asked for (a panel torn off at a point goes where it was dropped).
pub fn for_restore(enabled: bool, persisted: bool, place_asked: bool, known: Option<Geometry>) -> Option<Geometry> {
    if enabled && persisted && !place_asked {
        known
    } else {
        None
    }
}

/// Brings what is known up to date with the windows that are open: `seen` holds each one's root and where it is now, or
/// `None` where that cannot be read (minimized, or already gone), in which case what was last known stays. Returns
/// everything known, in the order of the roots.
pub fn merge(known: &mut HashMap<String, Geometry>, seen: Vec<(String, Option<Geometry>)>) -> Vec<(String, Geometry)> {
    for (root, now) in seen {
        if let Some(now) = now {
            known.insert(root, now);
        }
    }
    let mut all: Vec<(String, Geometry)> = known.iter().map(|(root, g)| (root.clone(), *g)).collect();
    all.sort_by(|a, b| a.0.cmp(&b.0));
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(x: i32, y: i32, width: f64, height: f64) -> Geometry {
        Geometry { x, y, width, height }
    }

    #[test]
    fn what_is_written_is_read_back_and_the_order_is_the_one_given() {
        let windows = vec![("root-b".to_owned(), at(-1200, 40, 900.0, 600.5)), ("root-a".to_owned(), at(3840, 0, 1024.0, 768.0))];
        let json = to_json(&windows);
        let text = serde_json::to_string(&json).unwrap();
        assert!(text.find("root-b").unwrap() < text.find("root-a").unwrap(), "the order given is kept: {text}");
        let back = from_json(&json);
        assert_eq!(back.len(), 2);
        assert_eq!(back["root-b"], at(-1200, 40, 900.0, 600.5));
        assert_eq!(back["root-a"], at(3840, 0, 1024.0, 768.0));
    }

    #[test]
    fn a_damaged_entry_is_left_out_and_the_others_are_kept() {
        let json: Value = serde_json::from_str(
            r#"{
                "good": { "x": 10, "y": 20, "width": 800, "height": 600 },
                "text": { "x": "10", "y": 20, "width": 800, "height": 600 },
                "missing": { "x": 10, "y": 20, "width": 800 },
                "zero": { "x": 10, "y": 20, "width": 0, "height": 600 },
                "negative": { "x": 10, "y": 20, "width": 800, "height": -5 },
                "huge": { "x": 10, "y": 20, "width": 800, "height": 1e12 },
                "fractional": { "x": 1.5, "y": 20, "width": 800, "height": 600 },
                "out of range": { "x": 99999999999, "y": 20, "width": 800, "height": 600 },
                "null": null,
                "array": [1, 2, 3]
            }"#,
        )
        .unwrap();
        let read = from_json(&json);
        assert_eq!(read.len(), 1, "{read:?}");
        assert_eq!(read["good"], at(10, 20, 800.0, 600.0));
    }

    #[test]
    fn a_field_that_is_not_an_object_gives_nothing() {
        for value in [json!(null), json!(7), json!("windows"), json!([1])] {
            assert!(from_json(&value).is_empty());
        }
    }

    #[test]
    fn a_stored_place_is_used_only_when_the_feature_is_on_the_workspace_is_kept_and_no_place_was_asked_for() {
        let g = at(10, 20, 800.0, 600.0);
        assert_eq!(for_restore(true, true, false, Some(g)), Some(g));
        assert_eq!(for_restore(false, true, false, Some(g)), None, "switched off");
        assert_eq!(for_restore(true, false, false, Some(g)), None, "nothing is stored without a file");
        assert_eq!(for_restore(true, true, true, Some(g)), None, "a drop point wins");
        assert_eq!(for_restore(true, true, false, None), None, "nothing stored for this root");
    }

    #[test]
    fn a_window_that_cannot_be_read_keeps_its_last_known_place_and_the_rest_follow_the_windows() {
        let mut known: HashMap<String, Geometry> = [("b".to_owned(), at(1, 1, 500.0, 400.0)), ("a".to_owned(), at(2, 2, 600.0, 300.0))].into_iter().collect();
        let all = merge(
            &mut known,
            vec![("b".to_owned(), None), ("a".to_owned(), Some(at(30, 40, 610.0, 310.0))), ("c".to_owned(), Some(at(5, 6, 700.0, 500.0)))],
        );
        assert_eq!(all, vec![("a".to_owned(), at(30, 40, 610.0, 310.0)), ("b".to_owned(), at(1, 1, 500.0, 400.0)), ("c".to_owned(), at(5, 6, 700.0, 500.0))]);
        // a window that is not open and was never seen adds nothing
        assert_eq!(merge(&mut known, vec![("d".to_owned(), None)]).len(), 3);
    }
}
