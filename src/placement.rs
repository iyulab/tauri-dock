//! Where a window the plugin opens may sit: inside the usable area of a monitor. A panel torn off near the edge of a
//! screen asks for a window whose top-left corner is where the pointer let go, and a window of the usual size from there
//! would reach beyond the screen (and under the taskbar) with part of it out of reach.

/// A monitor's usable area (without taskbar and the like) in physical pixels: x, y, width, height.
pub type Area = (i32, i32, u32, u32);

/// The usable area a point belongs to: the one that contains it, or, when it is on none (a point outside every monitor),
/// the nearest one.
pub fn area_for(point: (i32, i32), areas: &[Area]) -> Option<Area> {
    let distance = |&(x, y, w, h): &Area| -> i64 {
        let dx = (x as i64 - point.0 as i64).max(0).max(point.0 as i64 - (x as i64 + w as i64 - 1));
        let dy = (y as i64 - point.1 as i64).max(0).max(point.1 as i64 - (y as i64 + h as i64 - 1));
        dx * dx + dy * dy
    };
    areas.iter().copied().min_by_key(distance)
}

/// The position nearest to `position` at which a window of `size` lies inside `area`. A window larger than the area
/// along an axis is put at the area's start on that axis, so that its title bar is reachable.
pub fn clamp_into(position: (i32, i32), size: (u32, u32), area: Area) -> (i32, i32) {
    let axis = |at: i32, extent: u32, start: i32, available: u32| -> i32 {
        if extent >= available {
            return start;
        }
        let last = start as i64 + available as i64 - extent as i64;
        (at as i64).clamp(start as i64, last) as i32
    };
    (axis(position.0, size.0, area.0, area.2), axis(position.1, size.1, area.1, area.3))
}

/// A monitor as placement sees it, all in physical pixels of the virtual screen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Monitor {
    /// The whole monitor.
    pub rect: Area,
    /// The usable part (without taskbar and the like).
    pub work: Area,
    /// Physical pixels per logical pixel.
    pub scale: f64,
    /// The monitor the system calls the main one.
    pub primary: bool,
}

/// The monitor a point belongs to: the one whose whole area contains it, or, when it is on none (a point outside every
/// monitor), the one whose usable area is nearest.
pub fn monitor_for(point: (i32, i32), monitors: &[Monitor]) -> Option<Monitor> {
    if let Some(m) = monitors.iter().find(|m| contains(m.rect, point)) {
        return Some(*m);
    }
    let works: Vec<Area> = monitors.iter().map(|m| m.work).collect();
    let nearest = area_for(point, &works)?;
    monitors.iter().find(|m| m.work == nearest).copied()
}

fn contains((x, y, w, h): Area, point: (i32, i32)) -> bool {
    point.0 >= x && point.1 >= y && (point.0 as i64) < x as i64 + w as i64 && (point.1 as i64) < y as i64 + h as i64
}

/// The main monitor; the first one when none is marked.
pub fn primary(monitors: &[Monitor]) -> Option<Monitor> {
    monitors.iter().find(|m| m.primary).or(monitors.first()).copied()
}

/// Where a stored window position can be used: only when it still lies on a monitor that is there now. A monitor that has
/// been unplugged leaves the position meaningless, and the window is then left to the system's default.
pub fn restorable_position(at: (i32, i32), monitors: &[Monitor]) -> Option<(i32, i32)> {
    monitors.iter().any(|m| contains(m.rect, at)).then_some(at)
}

/// The inner size (logical pixels) to give a window so that it fits the usable area of `monitor`, or `None` when it
/// already does. `outer` and `inner` are its physical sizes at `current_scale`, the scale of the monitor it is on now; what
/// lies between them is the frame. A window larger than the area is made as large as the area allows, so that no edge is
/// out of reach.
pub fn fitted_inner(outer: (u32, u32), inner: (u32, u32), current_scale: f64, monitor: &Monitor) -> Option<(f64, f64)> {
    let outer_there = rescaled(outer, current_scale, monitor.scale);
    let (_, _, work_w, work_h) = monitor.work;
    if outer_there.0 <= work_w && outer_there.1 <= work_h {
        return None;
    }
    let frame = rescaled((outer.0.saturating_sub(inner.0), outer.1.saturating_sub(inner.1)), current_scale, monitor.scale);
    let inner_there = rescaled(inner, current_scale, monitor.scale);
    let width = inner_there.0.min(work_w.saturating_sub(frame.0)).max(1);
    let height = inner_there.1.min(work_h.saturating_sub(frame.1)).max(1);
    Some((width as f64 / monitor.scale, height as f64 / monitor.scale))
}

/// A physical size measured at scale `from`, as it comes out at scale `to`. A scale that is not a usable number leaves
/// the size as it is.
pub fn rescaled(size: (u32, u32), from: f64, to: f64) -> (u32, u32) {
    if !(from.is_finite() && to.is_finite() && from > 0.0 && to > 0.0) {
        return size;
    }
    let ratio = to / from;
    let axis = |extent: u32| (extent as f64 * ratio).round().clamp(0.0, u32::MAX as f64) as u32;
    (axis(size.0), axis(size.1))
}

/// Where a window of outer size `outer` (physical pixels at `current_scale`, the scale of the monitor it was created on)
/// goes when its top-left corner is wanted at `point`: inside the usable area of the monitor that point is on. The size
/// it will have there is the one at that monitor's scale, so that is the one that must fit.
pub fn place_dropped(point: (i32, i32), outer: (u32, u32), current_scale: f64, monitors: &[Monitor]) -> Option<(i32, i32)> {
    let monitor = monitor_for(point, monitors)?;
    Some(clamp_into(point, rescaled(outer, current_scale, monitor.scale), monitor.work))
}

/// After a window has been moved: where it has to go to be where it was wanted, given the size and position it really
/// has now (moving it across monitors of a different scale lets the system change both). `None` when it is already there.
pub fn correction(wanted: (i32, i32), at: (i32, i32), size: (u32, u32), monitors: &[Monitor]) -> Option<(i32, i32)> {
    let monitor = monitor_for(wanted, monitors)?;
    let target = clamp_into(wanted, size, monitor.work);
    (target != at).then_some(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEFT: Area = (0, 0, 1920, 1040);
    const RIGHT: Area = (1920, 0, 2560, 1400);

    #[test]
    fn a_window_that_fits_stays_where_it_is() {
        assert_eq!(clamp_into((200, 100), (900, 600), LEFT), (200, 100));
    }

    #[test]
    fn a_window_dropped_near_an_edge_is_moved_in_by_the_overhang_only() {
        // 900 wide at x=1500 would end at 2400, 480 past the right edge; 600 tall at y=800 ends 360 past the bottom
        assert_eq!(clamp_into((1500, 800), (900, 600), LEFT), (1020, 440));
    }

    #[test]
    fn a_window_left_of_or_above_the_area_is_moved_to_its_start() {
        assert_eq!(clamp_into((-300, -50), (900, 600), LEFT), (0, 0));
    }

    #[test]
    fn a_window_larger_than_the_area_is_pinned_to_its_start_so_the_title_bar_stays_reachable() {
        assert_eq!(clamp_into((500, 500), (3000, 2000), LEFT), (0, 0));
        assert_eq!(clamp_into((3000, 10), (3000, 600), RIGHT), (1920, 10));
        // one that does fit is moved only as far as it must
        assert_eq!(clamp_into((3000, 10), (1920, 600), RIGHT), (2560, 10));
    }

    #[test]
    fn the_area_comes_from_the_monitor_the_point_is_on() {
        let areas = [LEFT, RIGHT];
        assert_eq!(area_for((100, 100), &areas), Some(LEFT));
        assert_eq!(area_for((1919, 5), &areas), Some(LEFT));
        assert_eq!(area_for((1920, 5), &areas), Some(RIGHT));
    }

    #[test]
    fn a_point_on_no_monitor_belongs_to_the_nearest_one() {
        let areas = [LEFT, RIGHT];
        assert_eq!(area_for((5000, 100), &areas), Some(RIGHT));
        assert_eq!(area_for((-400, 1500), &areas), Some(LEFT));
        assert_eq!(area_for((0, 0), &[]), None);
    }

    #[test]
    fn a_window_dropped_on_the_second_monitor_is_kept_on_it() {
        // the pointer let go 200 px from the right edge of the second monitor
        let at = (1920 + 2560 - 200, 300);
        let area = area_for(at, &[LEFT, RIGHT]).unwrap();
        assert_eq!(clamp_into(at, (900, 600), area), (1920 + 2560 - 900, 300));
    }

    // a 4K monitor at 200 % with a full HD monitor at 100 % on its right: the same window is 918x619 on one and
    // 1836x1238 on the other
    const HIDPI: Monitor = Monitor { rect: (0, 0, 3840, 2160), work: (0, 0, 3840, 2120), scale: 2.0, primary: true };
    const LODPI: Monitor = Monitor { rect: (3840, 0, 1920, 1080), work: (3840, 0, 1920, 1040), scale: 1.0, primary: false };

    #[test]
    fn a_window_made_on_a_dense_monitor_is_sized_for_the_sparse_one_it_is_dropped_on() {
        // created on the 200 % monitor: 1836x1239 outer; on the 100 % monitor it will be 918x619 (rounded)
        let at = place_dropped((5600, 800), (1836, 1239), 2.0, &[HIDPI, LODPI]).unwrap();
        // 918 wide ends at the right edge (3840 + 1920 - 918); 619 tall at y = 800 would end at 1419, 379 past the 1040 bottom
        assert_eq!(at, (4842, 1040 - 620));
    }

    #[test]
    fn a_window_made_on_a_sparse_monitor_is_sized_for_the_dense_one_it_is_dropped_on() {
        let at = place_dropped((3700, 2000), (918, 619), 1.0, &[HIDPI, LODPI]).unwrap();
        assert_eq!(at, (3840 - 1836, 2120 - 1238));
    }

    #[test]
    fn a_window_on_a_monitor_of_the_same_scale_is_placed_as_before() {
        assert_eq!(place_dropped((1500, 800), (900, 600), 1.0, &[Monitor { rect: (0, 0, 1920, 1080), work: LEFT, scale: 1.0, primary: true }]), Some((1020, 440)));
    }

    #[test]
    fn a_window_the_system_moved_after_a_change_of_scale_is_put_back_where_it_was_wanted() {
        let monitors = [HIDPI, LODPI];
        // wanted at (5600, 800); on the 100 % monitor it is 918x619 and the system left it at the old monitor's edge
        assert_eq!(correction((5600, 800), (3000, 100), (918, 619), &monitors), Some((4842, 1040 - 619)));
        // already where it belongs: nothing to do
        assert_eq!(correction((5600, 800), (4842, 421), (918, 619), &monitors), None);
        assert_eq!(correction((5600, 800), (4842, 421), (918, 619), &[]), None);
    }

    #[test]
    fn the_monitor_is_the_one_that_contains_the_point_even_on_its_taskbar() {
        let monitors = [HIDPI, LODPI];
        // y = 1050 is below the second monitor's usable area (1040) but still on that monitor
        assert_eq!(monitor_for((4000, 1050), &monitors), Some(LODPI));
        // left of everything: the nearest usable area
        assert_eq!(monitor_for((-500, 100), &monitors), Some(HIDPI));
        assert_eq!(monitor_for((0, 0), &[]), None);
    }

    #[test]
    fn a_size_changes_with_the_scale_and_an_unusable_scale_leaves_it_alone() {
        assert_eq!(rescaled((1836, 1239), 2.0, 1.0), (918, 620));
        assert_eq!(rescaled((918, 619), 1.0, 2.0), (1836, 1238));
        assert_eq!(rescaled((900, 600), 1.5, 1.5), (900, 600));
        assert_eq!(rescaled((900, 600), 0.0, 1.0), (900, 600));
        assert_eq!(rescaled((900, 600), 1.0, f64::NAN), (900, 600));
    }

    #[test]
    fn a_stored_position_is_used_only_while_a_monitor_is_still_there() {
        let monitors = [HIDPI, LODPI];
        assert_eq!(restorable_position((4000, 100), &monitors), Some((4000, 100)));
        // the second monitor was unplugged: the position lies on nothing
        assert_eq!(restorable_position((4000, 100), &[HIDPI]), None);
        assert_eq!(restorable_position((-32000, -32000), &monitors), None);
        assert_eq!(restorable_position((0, 0), &[]), None);
    }

    #[test]
    fn the_main_monitor_is_the_marked_one_or_else_the_first() {
        assert_eq!(primary(&[LODPI, HIDPI]), Some(HIDPI));
        let unmarked = Monitor { primary: false, ..HIDPI };
        assert_eq!(primary(&[unmarked, LODPI]), Some(unmarked));
        assert_eq!(primary(&[]), None);
    }

    #[test]
    fn a_window_that_fits_the_monitor_it_lands_on_keeps_its_size() {
        // 1836x1239 outer at 200 % is 918x620 at 100 %: fits the 1920x1040 area
        assert_eq!(fitted_inner((1836, 1239), (1800, 1200), 2.0, &LODPI), None);
    }

    #[test]
    fn a_window_larger_than_the_usable_area_is_shrunk_to_it_frame_included() {
        // 3000x1500 inner with a 36x39 frame on the 100 % monitor (1920x1040 usable): 1884 wide and 1001 tall inner
        let size = fitted_inner((3036, 1539), (3000, 1500), 1.0, &LODPI).unwrap();
        assert_eq!(size, (1884.0, 1001.0));
        // the same window judged on the 200 % monitor: 6072x3078 outer there, usable 3840x2120, frame 72x78
        let size = fitted_inner((3036, 1539), (3000, 1500), 1.0, &HIDPI).unwrap();
        assert_eq!(size, ((3840 - 72) as f64 / 2.0, (2120 - 78) as f64 / 2.0));
    }
}
