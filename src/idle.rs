//! A countdown that restarts with every change: it runs out only once changes have stopped for a while. It lets the
//! plugin ask for a snapshot when a run of operations ends, instead of only after a fixed number of them.

use std::{
    sync::{Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Idle {
    /// When the countdown runs out, and the window that made the last change (it is alive and answering).
    due: Mutex<Option<(Instant, String)>>,
    wake: Condvar,
}

impl Idle {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, Option<(Instant, String)>> {
        // nothing under this lock can be left half-written, so a panic elsewhere does not make it unusable
        self.due.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts the countdown over: `label` made a change and it runs out `delay` from now.
    pub fn arm(&self, delay: Duration, label: &str) {
        *self.lock() = Some((Instant::now() + delay, label.to_owned()));
        self.wake.notify_all();
    }

    /// Blocks until a countdown has run out with no change in between, and returns the window that made the last one.
    pub fn next(&self) -> String {
        let mut due = self.lock();
        loop {
            let now = Instant::now();
            match due.as_ref() {
                None => due = self.wake.wait(due).unwrap_or_else(|e| e.into_inner()),
                Some((at, _)) if *at > now => {
                    let wait = *at - now;
                    due = self.wake.wait_timeout(due, wait).unwrap_or_else(|e| e.into_inner()).0;
                }
                Some(_) => return due.take().map(|(_, label)| label).unwrap_or_default(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, thread};

    #[test]
    fn it_runs_out_after_the_delay_and_names_who_made_the_last_change() {
        let idle = Idle::new();
        let started = Instant::now();
        idle.arm(Duration::from_millis(40), "main");
        assert_eq!(idle.next(), "main");
        assert!(started.elapsed() >= Duration::from_millis(40));
    }

    #[test]
    fn every_change_starts_it_over() {
        let idle = Arc::new(Idle::new());
        let started = Instant::now();
        idle.arm(Duration::from_millis(80), "main");
        let changes = {
            let idle = Arc::clone(&idle);
            thread::spawn(move || {
                for _ in 0..3 {
                    thread::sleep(Duration::from_millis(40));
                    idle.arm(Duration::from_millis(80), "dock-1");
                }
            })
        };
        // changes keep coming for ~120 ms, each one pushing the end out by 80 ms
        let label = idle.next();
        changes.join().unwrap();
        assert_eq!(label, "dock-1");
        assert!(started.elapsed() >= Duration::from_millis(190), "ran out after {:?}", started.elapsed());
    }

    #[test]
    fn it_runs_out_once_per_burst_and_waits_for_the_next_change() {
        let idle = Arc::new(Idle::new());
        idle.arm(Duration::from_millis(10), "main");
        assert_eq!(idle.next(), "main");
        let waiter = {
            let idle = Arc::clone(&idle);
            thread::spawn(move || idle.next())
        };
        thread::sleep(Duration::from_millis(60));
        assert!(!waiter.is_finished(), "nothing changed, so nothing is due");
        idle.arm(Duration::from_millis(10), "dock-2");
        assert_eq!(waiter.join().unwrap(), "dock-2");
    }
}
