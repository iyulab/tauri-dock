import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Page } from './support/cdp.ts';
import { RealMouse } from './support/mouse.ts';
import { lap, runnable, seqOf, Session, shots, stateOf, tabs } from './support/session.ts';

/**
 * Windows of the example app, driven with the real mouse: a panel dragged to another window, torn off into a new one,
 * and a window closed. The cursor is the user's own, so a press happens only after checking that it lands on one of the
 * app's windows, and the button and cursor are put back afterwards. Run with `npm run e2e` on a Windows desktop.
 */

let session: Session | undefined;
after(() => session?.stop());

interface Geometry {
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
}

const geometry = (page: Page) =>
  page.eval<Geometry>(`(async () => {
    const { getCurrentWindow } = await import('./vendor/tauri-api/window.js');
    const win = getCurrentWindow();
    const p = await win.innerPosition();
    const s = await win.innerSize();
    return { x: p.x, y: p.y, w: s.width, h: s.height, scale: await win.scaleFactor() };
  })()`);

/** Puts a window's content area at a physical position with a logical size. */
const place = (page: Page, x: number, y: number, width: number, height: number) =>
  page.eval(`(async () => {
    const { getCurrentWindow, currentMonitor } = await import('./vendor/tauri-api/window.js');
    const { PhysicalPosition, LogicalSize } = await import('./vendor/tauri-api/dpi.js');
    const win = getCurrentWindow();
    await win.setSize(new LogicalSize(${width}, ${height}));
    await win.setPosition(new PhysicalPosition(${x}, ${y}));
  })()`);

const monitor = (page: Page) =>
  page.eval<{ x: number; y: number; w: number; h: number; scale: number }>(`(async () => {
    const { currentMonitor } = await import('./vendor/tauri-api/window.js');
    const m = await currentMonitor();
    return { x: m.position.x, y: m.position.y, w: m.size.width, h: m.size.height, scale: m.scaleFactor };
  })()`);

/** The usable area (without taskbar) of the monitor the window is on, in physical pixels. */
const workArea = (page: Page) =>
  page.eval<{ x: number; y: number; w: number; h: number }>(`(async () => {
    const { currentMonitor } = await import('./vendor/tauri-api/window.js');
    const m = await currentMonitor();
    return { x: m.workArea.position.x, y: m.workArea.position.y, w: m.workArea.size.width, h: m.workArea.size.height };
  })()`);

/** The window including its frame, in physical pixels. */
const outerRect = (page: Page) =>
  page.eval<{ x: number; y: number; w: number; h: number }>(`(async () => {
    const { getCurrentWindow } = await import('./vendor/tauri-api/window.js');
    const win = getCurrentWindow();
    const p = await win.outerPosition();
    const s = await win.outerSize();
    return { x: p.x, y: p.y, w: s.width, h: s.height };
  })()`);

/** The window of this app that is frontmost at a physical screen point, asked of the plugin. */
const windowAt = (page: Page, x: number, y: number) =>
  page.eval<{ hit: { label: string; root: string | null } | null }>(`window.__TAURI_INTERNALS__.invoke('plugin:dock|window_at', { x: ${x}, y: ${y} })`).then((r) => r.hit?.label ?? null);

const centerOfTab = (page: Page, label: string) =>
  page.eval<{ x: number; y: number }>(
    `(() => { const t = [...dock.element.shadowRoot.querySelectorAll('.tab')].find((n) => n.textContent.includes(${JSON.stringify(label)})); const r = t.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
  );

const panelsOf = async (page: Page, root: string): Promise<string[]> => {
  const state = JSON.parse(await stateOf(page)) as { roots: Record<string, { node: unknown }> };
  const out: string[] = [];
  const walk = (n: unknown): void => {
    const node = n as { kind: string; panels?: string[]; children?: unknown[] } | null;
    if (!node) return;
    if (node.kind === 'tabs') out.push(...(node.panels ?? []));
    else node.children?.forEach(walk);
  };
  walk(state.roots[root]?.node);
  return out.sort();
};

/** Waits until a root holds exactly these panels, as seen from `page`: a drop becomes an operation a moment after the release. */
async function waitForPanels(page: Page, root: string, expected: string[]): Promise<void> {
  const end = Date.now() + 10000;
  let last: string[] = [];
  while (Date.now() < end) {
    last = await panelsOf(page, root);
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(last, expected, `root ${root} never held ${expected.join(',')}`);
}

async function converged(pages: Page[]): Promise<void> {
  const target = Math.max(...(await Promise.all(pages.map(seqOf))));
  for (const page of pages) await page.waitFor(`dock.host.seq === ${target}`, `seq ${target}`);
  const states = await Promise.all(pages.map(stateOf));
  for (const s of states) assert.equal(s, states[0], 'every window holds the same workspace');
}

/** Presses on `from`, drags in small steps to `to` and releases. Both points are checked to be over the app's windows first. */
async function drag(
  mouse: RealMouse,
  probe: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
  mustEndOver: string | null,
  whileHeld?: () => Promise<void>,
): Promise<void> {
  assert.equal(await windowAt(probe, from.x, from.y), 'main', 'a press must land on the app\'s own window');
  assert.equal(await windowAt(probe, to.x, to.y), mustEndOver);
  await mouse.move(from.x, from.y);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await mouse.down();
  const steps = 30;
  for (let i = 1; i <= steps; i++) {
    await mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  await whileHeld?.();
  await mouse.up();
}

test('a panel is dragged to another window, torn off into a new one, and the window closed', { skip: !runnable && 'needs the built example on Windows', timeout: 180000 }, async () => {
  session = await Session.start();
  const main = await session.window('main');
  lap('main window joined');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const m = await monitor(main);
  const s = m.scale;

  // two windows side by side, with free desktop to the right of them
  await place(main, m.x + 20, m.y + 20, 560, 380);
  const open = async () => {
    const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await main.click(button.x, button.y);
  };
  await open();
  const second = await session.window('dock-1');
  lap('second window joined');
  await place(second, m.x + 20 + Math.round(600 * s), m.y + 20, 560, 380);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const gMain = await geometry(main);
  const gSecond = await geometry(second);
  lap('geometry read');

  const mouse = await RealMouse.start();
  lap('mouse driver ready');
  try {
    /* a drag from one window to another window */
    const tab = await centerOfTab(main, 'Console');
    const start = { x: gMain.x + tab.x * gMain.scale, y: gMain.y + tab.y * gMain.scale };
    const over = { x: gSecond.x + (gSecond.w * 0.5), y: gSecond.y + gSecond.h * 0.55 };
    // while the button is held over the other window, that window shows where the panel would land and this one does not;
    // moving off every window clears it, and moving back shows it again
    const overlayShown = (page: Page) => page.eval<boolean>(`getComputedStyle(dock.element.shadowRoot.querySelector('.overlay')).display !== 'none'`);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 250));
    await drag(mouse, main, start, over, 'dock-1', async () => {
      await settle();
      assert.equal(await overlayShown(second), true, 'the window under the cursor shows the drop target');
      assert.equal(await overlayShown(main), false, 'the window the drag started in does not');
      if (shots) await second.screenshot(join(shots, '5-overlay-second.png'));
      const away = { x: m.x + m.w - Math.round(300 * s), y: m.y + m.h - Math.round(260 * s) };
      assert.equal(await windowAt(main, away.x, away.y), null);
      await mouse.move(away.x, away.y);
      await settle();
      assert.equal(await overlayShown(second), false, 'moving off the window clears the overlay');
      await mouse.move(over.x, over.y);
      await settle();
      assert.equal(await overlayShown(second), true, 'and moving back shows it again');
    });
    await waitForPanels(main, await second.eval<string>('dock.host.root'), ['console']);
    lap('drag 1 landed in the second window');
    await converged([main, second]);
    assert.ok(!(await tabs(main)).includes('Console'));
    assert.deepEqual(await tabs(second), ['Console']);
    if (shots) {
      await main.screenshot(join(shots, '5-after-drag-main.png'));
      await second.screenshot(join(shots, '5-after-drag-second.png'));
    }

    /* a drag that ends over no window of the app tears the panel off into a new window */
    const files = await centerOfTab(main, 'Files');
    const from = { x: gMain.x + files.x * gMain.scale, y: gMain.y + files.y * gMain.scale };
    const free = { x: m.x + m.w - Math.round(300 * s), y: m.y + m.h - Math.round(260 * s) };
    await drag(mouse, main, from, free, null);
    const third = await session.window('dock-2');
    lap('drag 2 opened the third window');
    await third.waitFor(`dock.host.root`, 'its root');
    await waitForPanels(main, await third.eval<string>('dock.host.root'), ['files']);
    await converged([main, second, third]);
    assert.ok(!(await tabs(main)).includes('Files'));
    lap('third window converged');
    await third.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the torn-off panel to render');
    assert.deepEqual(await tabs(third), ['Files']);
    // released 300 x 260 px from the corner of the monitor, where a window of the usual size cannot fit: it is moved in
    // just far enough to lie inside the usable area (monitor without taskbar), not left partly off-screen
    const area = await workArea(third);
    const outer = await outerRect(third);
    lap(`third window at ${outer.x},${outer.y} ${outer.w}x${outer.h} in work area ${area.x},${area.y} ${area.w}x${area.h}`);
    assert.ok(outer.x >= area.x - 1 && outer.y >= area.y - 1, 'not beyond the left or top of the usable area');
    assert.ok(outer.x + outer.w <= area.x + area.w + 1 && outer.y + outer.h <= area.y + area.h + 1, 'not beyond the right or bottom of the usable area');
    assert.ok(Math.abs(outer.x + outer.w - (area.x + area.w)) <= 2 && Math.abs(outer.y + outer.h - (area.y + area.h)) <= 2, 'and no further in than needed: flush with the corner it was released near');
    const titleOf = (page: Page) => page.eval<string>(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); return getCurrentWindow().title(); })()`);
    assert.equal(await titleOf(third), await titleOf(main), 'a window for an extra root is titled like the app, not with its root id');
    if (shots) await third.screenshot(join(shots, '6-torn-off.png'));

    /* closing a window brings its panels back to the primary window */
    await third.eval(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); await getCurrentWindow().close(); })()`).catch(() => undefined);
    await main.waitFor(`dock.host.transport.rootWindows().then((all) => !all.some((w) => w.label === 'dock-2'))`, 'the window to be gone');
    lap('third window closed');
    await main.waitFor(`dock.element.shadowRoot.querySelectorAll('.tab').length === 3`, 'the panel to come back');
    lap('panel came back');
    await converged([main, second]);
    assert.ok((await tabs(main)).includes('Files'), 'the panel came back');
    assert.deepEqual(await session.labels(), ['dock-1', 'main']);
    if (shots) await main.screenshot(join(shots, '7-after-close.png'));
  } finally {
    await mouse.restore();
  }

  /* closing the primary window ends the app, windows and all */
  const exited = new Promise<number | null>((resolve) => session?.app.child.once('exit', (code) => resolve(code)));
  await main.eval(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); await getCurrentWindow().close(); })()`).catch(() => undefined);
  const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 15000))]);
  assert.equal(code, 0, 'the app exits cleanly');
});

test('a window that vanishes without closing properly has its content taken back by the primary window at once', { skip: !runnable && 'needs the built example on Windows', timeout: 120000 }, async () => {
  session?.stop();
  session = await Session.start({ DOCK_EXAMPLE_GRACE_MS: '1500' });
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await main.click(button.x, button.y);
  const second = await session.window('dock-1');
  await second.waitFor('dock.host.root', 'its root');
  const root = await second.eval<string>('dock.host.root');
  assert.equal((await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'move-panel', panel: 'editor', to: { kind: 'root', root: ${JSON.stringify(root)}, ids: { group: 'g9' } } })`)).ok, true);
  await second.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the moved panel to render');

  // destroyed outright: no close request, so no closing policy ran
  // (the page goes away with its window, so its answer never comes: do not wait for it)
  void second.eval(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); await getCurrentWindow().destroy(); })()`).catch(() => undefined);
  await main.waitFor(`dock.host.transport.rootWindows().then((all) => !all.some((w) => w.label === 'dock-1'))`, 'the window to be gone');
  // a window that was there and is gone leaves nothing on its way: the panel comes back without waiting out the grace
  // period (1500 ms here), which only covers a root whose window has not been opened yet
  await main.waitFor(`dock.element.shadowRoot.querySelectorAll('.tab').length === 4`, 'the panel to come back at once', 1300);
  assert.deepEqual((await tabs(main)).sort(), ['Console', 'Editor', 'Files', 'Search']);
  assert.equal(JSON.parse(await stateOf(main)).roots[root], undefined, 'and the root is gone with its window');
});
