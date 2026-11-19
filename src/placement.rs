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
}
