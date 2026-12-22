//! Which window shows which root. Rust only keeps this mapping: it never reads the workspace to find out which roots
//! exist (that is meaning, and belongs to the windows' `apply`).

use std::collections::HashMap;

#[derive(Default)]
pub struct Registry {
    /// window label -> root id
    roots: HashMap<String, String>,
    /// How many labels have been handed out, so a label is never reused for another window.
    issued: u64,
}

impl Registry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the root a window shows, unless the window already has one (the first claim wins).
    pub fn claim(&mut self, label: &str, root: &str) -> &str {
        self.roots.entry(label.to_owned()).or_insert_with(|| root.to_owned())
    }

    pub fn root_of(&self, label: &str) -> Option<&str> {
        self.roots.get(label).map(String::as_str)
    }

    pub fn label_of(&self, root: &str) -> Option<&str> {
        self.roots.iter().find(|(_, r)| r.as_str() == root).map(|(l, _)| l.as_str())
    }

    /// The label a new window for `root` gets. The root id is not used in the label: ids are arbitrary strings and
    /// window labels are not. Returns `None` if the root already has a window.
    pub fn allocate(&mut self, root: &str) -> Option<String> {
        if self.label_of(root).is_some() {
            return None;
        }
        self.issued += 1;
        let label = format!("dock-{}", self.issued);
        self.roots.insert(label.clone(), root.to_owned());
        Some(label)
    }

    /// Forgets a window. Returns the root it showed.
    pub fn release(&mut self, label: &str) -> Option<String> {
        self.roots.remove(label)
    }

    /// Forgets every window and returns the labels. Labels already handed out are still not reused.
    pub fn clear(&mut self) -> Vec<String> {
        let mut labels: Vec<String> = self.roots.drain().map(|(label, _)| label).collect();
        labels.sort();
        labels
    }

    /// Every window that shows a root, with that root, ordered by label.
    pub fn entries(&self) -> Vec<(String, String)> {
        let mut all: Vec<_> = self.roots.iter().map(|(label, root)| (label.clone(), root.clone())).collect();
        all.sort();
        all
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_keeps_the_first_root_it_claimed() {
        let mut r = Registry::new();
        assert_eq!(r.claim("main", "root-a"), "root-a");
        assert_eq!(r.claim("main", "root-b"), "root-a");
        assert_eq!(r.root_of("main"), Some("root-a"));
    }

    #[test]
    fn a_root_has_at_most_one_window() {
        let mut r = Registry::new();
        let label = r.allocate("r2").unwrap();
        assert_eq!(r.label_of("r2"), Some(label.as_str()));
        assert_eq!(r.allocate("r2"), None);
        r.claim("main", "r1");
        assert_eq!(r.allocate("r1"), None);
    }

    #[test]
    fn labels_are_not_derived_from_root_ids_and_are_not_reused() {
        let mut r = Registry::new();
        let a = r.allocate("a root id with spaces / and ünïcode").unwrap();
        assert!(a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "{a}");
        assert_eq!(r.release(&a).as_deref(), Some("a root id with spaces / and ünïcode"));
        let b = r.allocate("a root id with spaces / and ünïcode").unwrap();
        assert_ne!(a, b);
    }

    #[test]
    fn clearing_forgets_every_window_but_never_reissues_a_label() {
        let mut r = Registry::new();
        r.claim("main", "r1");
        let old = r.allocate("r2").unwrap();
        assert_eq!(r.clear(), [old.clone(), "main".to_owned()]);
        assert!(r.entries().is_empty());
        assert_eq!(r.claim("main", "other"), "other", "the primary window may claim a root again");
        assert_ne!(r.allocate("r2").unwrap(), old);
    }

    #[test]
    fn releasing_frees_the_root_for_a_new_window() {
        let mut r = Registry::new();
        let a = r.allocate("r").unwrap();
        r.release(&a);
        assert_eq!(r.label_of("r"), None);
        assert!(r.allocate("r").is_some());
    }
}
