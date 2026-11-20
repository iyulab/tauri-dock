import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Page } from './support/cdp.ts';
import { runnable, Session } from './support/session.ts';

/**
 * An extra window comes back where it was and as large as it was. The test moves and resizes the window through the
 * window API (no pointer is involved), closes the app, starts it again and compares the window with what it was.
 */

const dir = mkdtempSync(join(tmpdir(), 'tauri-dock-geometry-'));
const file = join(dir, 'workspace.json');
let session: Session | undefined;

after(() => {
  session?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const env = { DOCK_EXAMPLE_STATE_FILE: file, DOCK_EXAMPLE_SNAPSHOT_EVERY: '3' };

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const outerRect = (page: Page) =>
  page.eval<Rect>(`(async () => {
    const { getCurrentWindow } = await import('./vendor/tauri-api/window.js');
    const win = getCurrentWindow();
    const p = await win.outerPosition();
    const s = await win.outerSize();
    return { x: p.x, y: p.y, w: s.width, h: s.height };
  })()`);

const place = (page: Page, x: number, y: number, width: number, height: number) =>
  page.eval(`(async () => {
    const { getCurrentWindow } = await import('./vendor/tauri-api/window.js');
    const { PhysicalPosition, LogicalSize } = await import('./vendor/tauri-api/dpi.js');
    const win = getCurrentWindow();
    await win.setSize(new LogicalSize(${width}, ${height}));
    await win.setPosition(new PhysicalPosition(${x}, ${y}));
  })()`);

async function exitByClosingPrimary(main: Page): Promise<number | string | null> {
  const exited = new Promise<number | null>((resolve) => session?.app.child.once('exit', (code) => resolve(code)));
  await main.eval(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); await getCurrentWindow().close(); })()`).catch(() => undefined);
  return Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 15000))]);
}

const near = (a: Rect, b: Rect, slack: number) =>
  Math.abs(a.x - b.x) <= slack && Math.abs(a.y - b.y) <= slack && Math.abs(a.w - b.w) <= slack && Math.abs(a.h - b.h) <= slack;

test('an extra window is reopened at the position and size it had', { skip: !runnable && 'needs the built example on Windows', timeout: 180000 }, async () => {
  /* first run: open a second window, put it somewhere recognisable and close the app */
  session = await Session.start(env);
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await main.click(button.x, button.y);
  const second = await session.window('dock-1');
  await second.waitFor('dock.host.root', 'its root');
  const root = await second.eval<string>('dock.host.root');
  // the window must keep a root with content, or it would not be opened again
  const moved = await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'move-panel', panel: 'editor', to: { kind: 'root', root: ${JSON.stringify(root)}, ids: { group: 'g9' } } })`);
  assert.equal(moved.ok, true);

  await place(second, 300, 240, 520, 340);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const placed = await outerRect(second);
  assert.ok(Math.abs(placed.x - 300) <= 2 && Math.abs(placed.y - 240) <= 2, `the window is where the test put it: ${JSON.stringify(placed)}`);

  assert.equal(await exitByClosingPrimary(main), 0, 'the app exits cleanly');
  session.stop();
  assert.equal(existsSync(file), true);
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { windows?: Record<string, unknown> };
  assert.ok(stored.windows && Object.keys(stored.windows).length === 1, `the file holds the position of the window: ${JSON.stringify(stored.windows)}`);

  /* second run: the window is back where it was */
  session = await Session.start(env);
  const main2 = await session.window('main');
  await main2.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the restored render');
  const reopened = await session.window('dock-1');
  await reopened.waitFor('dock.host.root', 'its root');
  let back = await outerRect(reopened);
  const end = Date.now() + 5000;
  while (!near(back, placed, 2) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    back = await outerRect(reopened);
  }
  assert.ok(near(back, placed, 2), `the window came back as it was.\n  before ${JSON.stringify(placed)}\n  after  ${JSON.stringify(back)}`);
  assert.equal(await exitByClosingPrimary(main2), 0);
  session.stop();

  /* third run: a file written before positions were kept (no `windows`) still opens the window, at the default place */
  const old = JSON.parse(readFileSync(file, 'utf8')) as { windows?: unknown };
  delete old.windows;
  writeFileSync(file, JSON.stringify(old));
  session = await Session.start(env);
  const main3 = await session.window('main');
  await main3.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the render from an older file');
  const plain = await session.window('dock-1');
  await plain.waitFor('dock.host.root', 'its root');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(near(await outerRect(plain), placed, 2), false, 'without stored positions the window does not land on the old place');
  assert.equal(await exitByClosingPrimary(main3), 0);
  session.stop();
});
