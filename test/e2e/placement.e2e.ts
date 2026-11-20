import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Page } from './support/cdp.ts';
import { runnable, Session } from './support/session.ts';

/**
 * A window opened at a point of the screen has its corner at that point, also on a monitor whose scale differs from the
 * main monitor's. The test needs such a monitor and is skipped on a machine without one. No pointer is involved: the
 * plugin is asked to open a window at a point, which is what a release outside every window does.
 */

let session: Session | undefined;
after(() => session?.stop());

interface Monitor {
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
  work: { x: number; y: number; w: number; h: number };
}

const monitors = (page: Page) =>
  page.eval<{ main: Monitor | null; all: Monitor[] }>(`(async () => {
    const { availableMonitors, primaryMonitor } = await import('./vendor/tauri-api/window.js');
    const shape = (m) => ({ x: m.position.x, y: m.position.y, w: m.size.width, h: m.size.height, scale: m.scaleFactor,
      work: { x: m.workArea.position.x, y: m.workArea.position.y, w: m.workArea.size.width, h: m.workArea.size.height } });
    const main = await primaryMonitor();
    return { main: main ? shape(main) : null, all: (await availableMonitors()).map(shape) };
  })()`);

const outerRect = (page: Page) =>
  page.eval<{ x: number; y: number; w: number; h: number }>(`(async () => {
    const { getCurrentWindow } = await import('./vendor/tauri-api/window.js');
    const win = getCurrentWindow();
    const p = await win.outerPosition();
    const s = await win.outerSize();
    return { x: p.x, y: p.y, w: s.width, h: s.height };
  })()`);

test('a window opened at a point on a monitor of another scale has its corner there', { skip: !runnable && 'needs the built example on Windows', timeout: 180000 }, async (t) => {
  session = await Session.start();
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const { main: primary, all } = await monitors(main);
  const others = all.filter((m) => primary && Math.abs(m.scale - primary.scale) > 0.01);
  if (others.length === 0) {
    t.skip('this machine has no monitor whose scale differs from the main monitor');
    return;
  }

  let n = 0;
  for (const monitor of others) {
    n += 1;
    const wanted = { x: monitor.work.x + 120, y: monitor.work.y + 100 };
    const label = await main.eval<string>(`window.__TAURI_INTERNALS__.invoke('plugin:dock|open_root_window', { root: 'probe-${n}', x: ${wanted.x}, y: ${wanted.y} })`);
    const opened = await session.window(label);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const at = await outerRect(opened);
    assert.ok(
      Math.abs(at.x - wanted.x) <= 2 && Math.abs(at.y - wanted.y) <= 2,
      `scale ${monitor.scale} monitor at ${monitor.x},${monitor.y}: asked for ${wanted.x},${wanted.y}, the window is at ${at.x},${at.y}`,
    );
    assert.ok(
      at.x >= monitor.x && at.y >= monitor.y && at.x + at.w <= monitor.x + monitor.w && at.y + at.h <= monitor.y + monitor.h,
      `the window lies inside its monitor: ${JSON.stringify(at)} in ${JSON.stringify(monitor)}`,
    );
  }
});
