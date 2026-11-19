import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Page } from './support/cdp.ts';
import { runnable, seqOf, Session, shots, stateOf, tabs } from './support/session.ts';

/**
 * The workspace outlives the app: it is kept in a file while the app runs (the plugin asks a window for a snapshot every
 * few operations), saved when the primary window closes, and restored by the next run, which opens the extra windows
 * again. A stored layout that cannot be loaded falls back to the application's default.
 */

const dir = mkdtempSync(join(tmpdir(), 'tauri-dock-state-'));
const file = join(dir, 'workspace.json');
let session: Session | undefined;

after(() => {
  session?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const env = { DOCK_EXAMPLE_STATE_FILE: file, DOCK_EXAMPLE_SNAPSHOT_EVERY: '3' };

async function exitByClosingPrimary(main: Page): Promise<number | string | null> {
  const exited = new Promise<number | null>((resolve) => session?.app.child.once('exit', (code) => resolve(code)));
  await main.eval(`(async () => { const { getCurrentWindow } = await import('./vendor/tauri-api/window.js'); await getCurrentWindow().close(); })()`).catch(() => undefined);
  return Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 15000))]);
}

test('the workspace is saved while the app runs and when it closes, and restored with its windows', { skip: !runnable && 'needs the built example on Windows', timeout: 180000 }, async () => {
  /* first run: build a layout across two windows */
  session = await Session.start(env);
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const storedSeq = (): number => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { seq: number }).seq : -1);
  assert.equal(storedSeq(), 0, 'the layout the app started with is stored at once');

  const button = await main.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('new-window').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await main.click(button.x, button.y);
  const second = await session.window('dock-1');
  await second.waitFor('dock.host.root', 'its root');
  const root = await second.eval<string>('dock.host.root');
  const moved = await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'move-panel', panel: 'editor', to: { kind: 'root', root: ${JSON.stringify(root)}, ids: { group: 'g9' } } })`);
  assert.equal(moved.ok, true);
  // the plugin asks for a snapshot once three operations have piled up (adding the root, the move, this one); the file
  // is brought up to date without the app being closed
  await main.eval(`dock.host.submit({ type: 'activate', panel: 'files' })`);
  const start = Date.now();
  while (storedSeq() < 3 && Date.now() - start < 10000) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(storedSeq() >= 3, 'a snapshot was requested and stored while the app ran');
  const before = JSON.parse(await stateOf(main)) as unknown;

  assert.equal(await exitByClosingPrimary(main), 0, 'the app exits cleanly');
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { seq: number; blob: unknown };
  assert.deepEqual(stored.blob, before, 'the file holds the layout as it was when the primary window closed');
  session.stop();

  /* second run: the layout is back, and the second window is opened again */
  session = await Session.start(env);
  const main2 = await session.window('main');
  await main2.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the restored render');
  assert.equal(await seqOf(main2), 0);
  assert.deepEqual(JSON.parse(await stateOf(main2)), before, 'the restored workspace is the stored one');
  const reopened = await session.window('dock-1');
  await reopened.waitFor('dock.host.root', 'its root');
  assert.equal(await reopened.eval('dock.host.root'), root, 'the window shows the root it showed before');
  await reopened.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the restored window to render');
  assert.deepEqual(await tabs(reopened), ['Editor']);
  if (shots) await reopened.screenshot(join(shots, '8-restored-window.png'));
  assert.equal(await exitByClosingPrimary(main2), 0);
  session.stop();

  /* third run: a stored layout that cannot be loaded is replaced by the default one */
  writeFileSync(file, JSON.stringify({ seq: 0, blob: { version: 99 } }));
  session = await Session.start(env);
  const main3 = await session.window('main');
  await main3.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the fallback render');
  assert.deepEqual((await tabs(main3)).sort(), ['Console', 'Editor', 'Files', 'Search']);
  assert.equal(existsSync(`${file}.rejected`), true, 'the stored layout that was not used is kept, not overwritten');
  assert.deepEqual((JSON.parse(readFileSync(`${file}.rejected`, 'utf8')) as { blob: unknown }).blob, { version: 99 });
  assert.equal(await exitByClosingPrimary(main3), 0);
  session.stop();

  /* fourth run: a stored file that is not even JSON (cut off by a crash) is kept aside, the app is told, and it starts */
  rmSync(`${file}.rejected`, { force: true });
  const cut = '{"seq": 5, "blob": {"version":1, "roots": ';
  writeFileSync(file, cut);
  session = await Session.start(env);
  const main4 = await session.window('main');
  await main4.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the render after a cut-off file');
  assert.deepEqual((await tabs(main4)).sort(), ['Console', 'Editor', 'Files', 'Search'], 'the application starts from its default layout');
  assert.equal(readFileSync(`${file}.rejected`, 'utf8'), cut, 'the cut-off file is kept as it was');
  const notes = await main4.eval<string[]>('dock.restoreNotes');
  assert.equal(notes.length, 1, 'the application was told once');
  assert.match(notes[0] ?? '', /not valid JSON.*cut off.*workspace\.json\.rejected/);
  assert.equal(storedFileIsValid(), true, 'the file now holds the default layout');
  assert.equal(await exitByClosingPrimary(main4), 0);
});

function storedFileIsValid(): boolean {
  try {
    const file2 = JSON.parse(readFileSync(file, 'utf8')) as { blob?: unknown };
    return typeof file2.blob === 'object' && file2.blob !== null;
  } catch {
    return false;
  }
}

test('a pause after the last change brings the file up to date without closing the app', { skip: !runnable && 'needs the built example on Windows', timeout: 120000 }, async () => {
  rmSync(file, { force: true });
  rmSync(`${file}.rejected`, { force: true });
  // a count that is never reached: only the pause can trigger the snapshot
  session = await Session.start({ DOCK_EXAMPLE_STATE_FILE: file, DOCK_EXAMPLE_SNAPSHOT_EVERY: '1000', DOCK_EXAMPLE_SNAPSHOT_IDLE_MS: '700' });
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');
  const stored = (): { seq: number; blob: unknown } => JSON.parse(readFileSync(file, 'utf8')) as { seq: number; blob: unknown };
  assert.equal(stored().seq, 0);
  for (const panel of ['files', 'editor', 'files']) {
    assert.equal((await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'activate', panel: ${JSON.stringify(panel)} })`)).ok, true);
  }
  const submittedAt = Date.now();
  // the file does not move while operations are still coming...
  assert.equal(stored().seq, 0, 'nothing is written the moment an operation is submitted');
  // ...and does within a little over the pause once they stop
  while (stored().seq < 3 && Date.now() - submittedAt < 8000) await new Promise((resolve) => setTimeout(resolve, 50));
  const took = Date.now() - submittedAt;
  assert.equal(stored().seq, 3, `the file caught up after the pause (took ${took} ms)`);
  assert.ok(took >= 600, `not before the pause is over (took ${took} ms)`);
  assert.deepEqual(stored().blob, JSON.parse(await stateOf(main)));
  assert.equal(await exitByClosingPrimary(main), 0);
});
