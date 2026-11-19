import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { lap, runnable, Session, stateOf, tabs } from './support/session.ts';

/**
 * A window for an extra root closes through its own page: the page moves the panels back to the primary window and then
 * destroys the window. A window whose page has died cannot do that, so the plugin gives it a short time to take up the
 * request and ends the window itself; the primary window then takes the panels back.
 */

let session: Session | undefined;
after(() => session?.stop());

const CLOSE_TIMEOUT_MS = 1500;

test('a window whose page died is ended by the plugin after the close timeout and its panels come back', { skip: !runnable && 'needs the built example on Windows', timeout: 120000 }, async () => {
  session = await Session.start({ DOCK_EXAMPLE_CLOSE_TIMEOUT_MS: String(CLOSE_TIMEOUT_MS), DOCK_EXAMPLE_GRACE_MS: '10000' });
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const before = session.app.rendererPids();

  const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await main.click(button.x, button.y);
  const second = await session.window('dock-1');
  await second.waitFor('dock.host.root', 'its root');
  const root = await second.eval<string>('dock.host.root');
  const moved = await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'move-panel', panel: 'console', to: { kind: 'root', root: ${JSON.stringify(root)}, ids: { group: 'g9' } } })`);
  assert.equal(moved.ok, true);
  await second.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the panel to render in the second window');
  assert.deepEqual(await tabs(second), ['Console']);
  lap('second window holds the panel');

  // end the process that renders the second window: its page is dead, the window stays on screen
  const fresh = session.app.rendererPids().filter((pid) => !before.includes(pid));
  assert.ok(fresh.length >= 1, 'the second window has a renderer process of its own (it did not share the first one)');
  for (const pid of fresh) session.app.killPid(pid);
  lap(`renderer ${fresh.join(',')} ended`);

  // the user presses the close button of the dead window
  const asked = Date.now();
  await main.eval(`window.__TAURI_INTERNALS__.invoke('request_close', { label: 'dock-1' })`);
  await main.waitFor(`dock.host.transport.rootWindows().then((all) => !all.some((w) => w.label === 'dock-1'))`, 'the dead window to be ended', 15000);
  const ended = Date.now() - asked;
  lap(`window ended after ${ended} ms`);
  assert.ok(ended >= CLOSE_TIMEOUT_MS - 200, `the plugin gave the page its time first (${ended} ms)`);
  assert.ok(ended < CLOSE_TIMEOUT_MS + 6000, `and then ended the window (${ended} ms)`);

  // the panel is reachable again, at once and not after the grace period (10 s here)
  await main.waitFor(`dock.element.shadowRoot.querySelectorAll('.tab').length === 4`, 'the panel to come back', 5000);
  assert.ok((await tabs(main)).includes('Console'));
  assert.equal(JSON.parse(await stateOf(main)).roots[root], undefined, 'the root of the ended window is gone');
  assert.ok(Date.now() - asked < 10000, 'the panel came back without waiting out the grace period');
  // and the app was told which panels came back, once
  assert.deepEqual(await main.eval('dock.returned'), [{ fromRoot: root, panels: ['Console'] }]);
  lap('panel back in the primary window');
});
