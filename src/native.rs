//! Questions only the operating system can answer.

use crate::Result;
use tauri::{AppHandle, Runtime};

/// The label of the top-level window of this app that is frontmost at a screen point (physical pixels), if the point
/// is over one. Windows can overlap, so geometry alone cannot tell; the system knows the stacking order.
#[cfg(windows)]
pub fn top_level_window_at<R: Runtime>(app: &AppHandle<R>, x: i32, y: i32) -> Result<Option<String>> {
    use std::ffi::c_void;
    use tauri::Manager;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn WindowFromPoint(point: Point) -> *mut c_void;
        fn GetAncestor(hwnd: *mut c_void, flags: u32) -> *mut c_void;
    }
    const GA_ROOT: u32 = 2;

    // SAFETY: both calls only read window handles; a stale handle makes them return null.
    let top = unsafe { GetAncestor(WindowFromPoint(Point { x, y }), GA_ROOT) } as usize;
    if top == 0 {
        return Ok(None);
    }
    for (label, window) in app.webview_windows() {
        if window.hwnd().map(|h| h.0 as usize).ok() == Some(top) {
            return Ok(Some(label));
        }
    }
    Ok(None)
}

#[cfg(not(windows))]
pub fn top_level_window_at<R: Runtime>(_app: &AppHandle<R>, _x: i32, _y: i32) -> Result<Option<String>> {
    Err(crate::Error::new("unsupported", "finding the window under a point is not implemented on this platform yet"))
}
