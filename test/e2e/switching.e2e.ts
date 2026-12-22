import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Page } from './support/cdp.ts';
import { runnable, Session, stateOf, tabs } from './support/session.ts';

/** One layout per person, in the running app: the plugin changes workspace and the primary window joins again, in the same page. */

const dir = mkdtempSync(join(tmpdir(), 'tauri-dock-named-'));
const named = (name: string): string => join(dir, 'people', `${name}.json`);
let session: Session | undefined;

after(() => {
  session?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Leaves the workspace and joins the one of `name`, the way an app does it: without loading the page again. */
const rejoin = (main: Page, name: string | null): Promise<{ saveError: unknown }> =>
  main.eval(`(async () => {
    const { connect } = await import('@iyulab/tauri-dock/tauri');
    const { createWorkspace, apply } = await import('@iyulab/dock-core');
    const left = await dock.host.switchWorkspace(${JSON.stringify(name)});
    const initial = [{ type: 'add-root', root: 'main' }, { type: 'add-panel', panel: { id: 'fresh', title: 'Fresh' }, to: { kind: 'root', root: 'main', ids: { group: 'g' } } }].reduce((w, op) => apply(w, op), createWorkspace());
    dock.host = await connect({ root: 'main', initial });
    return left;
  })()`);

const code = (main: Page, call: string): Promise<string> => main.eval(`import('@iyulab/tauri-dock/tauri').then((dockApi) => ${call}).then((r) => 'ok ' + r, (e) => e.code)`);

test('each name has a layout of its own, and what one leaves behind never reaches another', { skip: !runnable && 'needs the built example on Windows', timeout: 120000 }, async () => {
  session = await Session.start({ DOCK_EXAMPLE_NAMED_DIR: join(dir, 'people'), DOCK_EXAMPLE_SNAPSHOT_IDLE_MS: '200' });
  const main = await session.window('main');
  await main.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the first render');

  /* kim signs in, and puts a panel in a window of its own */
  assert.deepEqual(await rejoin(main, 'kim'), { saveError: null });
  assert.deepEqual(await main.eval(`Object.keys(dock.host.store.getState().panels)`), ['fresh'], 'a new name starts from the default');
  await main.eval(`(async () => {
    await dock.host.submit({ type: 'add-panel', panel: { id: 'memo', title: 'Memo of kim' }, to: { kind: 'tabs', group: 'g' } });
    await dock.host.submit({ type: 'add-root', root: 'side' });
    await dock.host.openRootWindow('side');
    await dock.host.submit({ type: 'move-panel', panel: 'memo', to: { kind: 'root', root: 'side', ids: { group: 'gs' } } });
  })()`);
  const side = await session.window('dock-1');
  await side.waitFor(`dock.host.root === 'side' && dock.element.shadowRoot.querySelector('.tab')`, 'the side window');
  assert.deepEqual(await tabs(side), ['Memo of kim']);
  const kims = JSON.parse(await stateOf(main)) as unknown;

  /* lee signs in on the same machine */
  assert.deepEqual(await rejoin(main, 'lee'), { saveError: null });
  assert.deepEqual((JSON.parse(readFileSync(named('kim'), 'utf8')) as { blob: unknown }).blob, kims, 'the layout of kim was saved on leaving');
  assert.deepEqual(await main.eval(`Object.keys(dock.host.store.getState().panels)`), ['fresh']);
  const ended = Date.now();
  while ((await session.app.pages()).length > 1 && Date.now() - ended < 5000) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await session.app.pages()).length, 1, 'the windows of kim are gone');
  assert.equal((await main.eval<{ ok: boolean }>(`dock.host.submit({ type: 'activate', panel: 'fresh' })`)).ok, true, 'the new order works');
  await new Promise((resolve) => setTimeout(resolve, 800)); // past the pause after which the file is written
  assert.doesNotMatch(readFileSync(named('lee'), 'utf8'), /kim|memo/, 'nothing of kim is in the file of lee');

  /* names, and removing a layout */
  assert.equal(await code(main, `dockApi.forgetWorkspace('lee')`), 'workspace-open');
  assert.equal(await code(main, `dockApi.forgetWorkspace('../lee')`), 'bad-name');
  assert.equal(await code(main, `dock.host.switchWorkspace('Kim')`), 'bad-name');
  assert.equal(await main.eval('dock.host.paused'), false, 'a refused switch leaves the workspace open');

  /* kim comes back: the layout and its window are there again */
  await rejoin(main, 'kim');
  assert.deepEqual(JSON.parse(await stateOf(main)), kims);
  const again = await session.window('dock-2');
  await again.waitFor(`dock.element.shadowRoot.querySelector('.tab')`, 'the side window of kim, opened again');
  assert.deepEqual(await tabs(again), ['Memo of kim']);

  /* signed out: back to what the app started with, and kim's layout can be removed */
  await rejoin(main, null);
  assert.equal(await code(main, `dockApi.forgetWorkspace('kim')`), 'ok true');
  assert.equal(await code(main, `dockApi.forgetWorkspace('kim')`), 'ok false');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(existsSync(named('kim')), false, 'nothing wrote it again');
  assert.deepEqual(readdirSync(join(dir, 'people')), ['lee.json']);
});
