//! Close requests that the window's own page has not taken up. A window the plugin opened has its close handled by the
//! page (it moves the panels away first); if the page is dead, nothing ever answers and the window cannot be closed.
//! The page confirms a close request the moment it gets it; one that is not confirmed in time is the plugin's to end.

use std::{collections::HashMap, sync::Mutex};

#[derive(Default)]
pub struct Closing {
    /// The last request number handed out, and the number of the request each window is being waited on for.
    pending: Mutex<(u64, HashMap<String, u64>)>,
}

impl Closing {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, (u64, HashMap<String, u64>)> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A close was requested for `label`. Returns the number to watch for, or `None` if one is already being waited on
    /// (the user clicking again does not start a second timer).
    pub fn request(&self, label: &str) -> Option<u64> {
        let mut state = self.lock();
        if state.1.contains_key(label) {
            return None;
        }
        state.0 += 1;
        let number = state.0;
        state.1.insert(label.to_owned(), number);
        Some(number)
    }

    /// The page took the request up, or the window is gone: nothing more to wait for.
    pub fn settle(&self, label: &str) {
        self.lock().1.remove(label);
    }

    /// The wait for request `number` is over. True if it was never settled: the window must be ended by the plugin.
    pub fn expire(&self, label: &str, number: u64) -> bool {
        let mut state = self.lock();
        if state.1.get(label) == Some(&number) {
            state.1.remove(label);
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_that_nobody_confirms_expires() {
        let closing = Closing::new();
        let n = closing.request("dock-1").unwrap();
        assert!(closing.expire("dock-1", n), "never confirmed: the plugin ends the window");
        assert!(!closing.expire("dock-1", n), "and only once");
    }

    #[test]
    fn a_confirmed_request_does_not_expire() {
        let closing = Closing::new();
        let n = closing.request("dock-1").unwrap();
        closing.settle("dock-1");
        assert!(!closing.expire("dock-1", n), "the page answered: it decides");
    }

    #[test]
    fn clicking_again_while_waiting_starts_no_second_timer() {
        let closing = Closing::new();
        let first = closing.request("dock-1").unwrap();
        assert_eq!(closing.request("dock-1"), None);
        assert!(closing.expire("dock-1", first));
    }

    #[test]
    fn a_later_request_is_not_ended_by_an_earlier_timer() {
        let closing = Closing::new();
        let old = closing.request("dock-1").unwrap();
        closing.settle("dock-1"); // the page vetoed the first close
        let new = closing.request("dock-1").unwrap();
        assert_ne!(old, new);
        assert!(!closing.expire("dock-1", old), "the first timer must not end the second request");
        assert!(closing.expire("dock-1", new));
    }

    #[test]
    fn windows_are_independent() {
        let closing = Closing::new();
        let a = closing.request("dock-1").unwrap();
        let b = closing.request("dock-2").unwrap();
        closing.settle("dock-1");
        assert!(!closing.expire("dock-1", a));
        assert!(closing.expire("dock-2", b));
    }
}
