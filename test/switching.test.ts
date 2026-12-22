import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Applied, JoinOptions } from '../guest-js/host.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { build, counter, join, panelsIn, seed, state, tick } from './support/workspaces.ts';

/** One layout per person: the app leaves one workspace and opens another while it runs. */

const other = () => build([{ type: 'add-root', root: 'main' }, { type: 'add-panel', panel: { id: 'only', title: 'Only' }, to: { kind: 'root', root: 'main', ids: { group: 'g' } } }]);

async function windows(options: JoinOptions = {}) {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main', newId: counter(), ...options });
  broker.roots.set('dock-1', 'r2');
  const second = await join(broker.transport('dock-1'), { newId: counter(), ...options });
  return { broker, main, second };
}

test('switching saves the layout, takes the other windows down and leaves room for a new join', async () => {
  const { broker, main } = await windows();
  await main.submit({ type: 'activate', panel: 'x' });
  const left = state(main);
  assert.deepEqual(await main.switchWorkspace('kim'), { saveError: null });
  assert.deepEqual(broker.destroyed, ['r2']);
  const kim = await join(broker.transport('main'), { initial: other(), root: 'main', newId: counter() });
  assert.deepEqual(panelsIn(kim, 'main'), ['only'], 'a name that has no layout yet starts from the default');

  await kim.switchWorkspace(null);
  const back = await join(broker.transport('main'), { initial: other(), root: 'main', newId: counter(), reopenWindows: false });
  assert.equal(state(back), left, 'the first layout is as it was left');
});

test('a window that has left the workspace cannot change or overwrite the next one', async () => {
  const { broker, main, second } = await windows();
  const late = second.transport;
  await main.switchWorkspace('kim');
  const kim = await join(broker.transport('main'), { initial: other(), root: 'main', newId: counter() });
  await assert.rejects(late.submit(1, { type: 'remove-panel', panel: 'only' }), { code: 'workspace-changed' });
  await assert.rejects(late.snapshot(0, { version: 1 }), { code: 'workspace-changed' });
  await assert.rejects(late.openRootWindow('r9'), { code: 'workspace-changed' });
  assert.deepEqual(panelsIn(kim, 'main'), ['only']);
  const submitted = await second.submit({ type: 'activate', panel: 'x' });
  assert.equal(submitted.ok === false && submitted.error.code, 'closed');
});

test('an operation of the old workspace that arrives late is not applied to the new one', async () => {
  const { broker, main } = await windows();
  await main.switchWorkspace('kim');
  const stale: Applied = { workspace: 1, seq: 1, origin: 'dock-1', clientSeq: 1, op: { type: 'remove-panel', panel: 'only' } };
  // one that arrives while the window is still asking to join, and one after it has
  broker.beforeHelloReply = () => broker.windows.get('main')?.handler(stale);
  const kim = await join(broker.transport('main'), { initial: other(), root: 'main', newId: counter() });
  broker.beforeHelloReply = null;
  broker.windows.get('main')?.handler(stale);
  await tick();
  assert.deepEqual(panelsIn(kim, 'main'), ['only']);
  assert.equal((await kim.submit({ type: 'activate', panel: 'only' })).ok, true, 'and the new order goes on from its own start');
  assert.equal(kim.seq, 1);
});

test('a window of the app itself is told that its workspace is gone; the one that switched is not', async () => {
  const told: string[] = [];
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main', newId: counter(), reopenWindows: false, onWorkspaceClosed: () => told.push('main') });
  await join(broker.transport('overview'), { onWorkspaceClosed: () => told.push('overview') });
  await main.switchWorkspace('kim');
  assert.deepEqual(told, ['overview']);
});

test('a switch that is refused leaves the workspace open', async () => {
  const { broker, main } = await windows();
  broker.failNextSwitch = Object.assign(new Error('cannot name a workspace'), { code: 'bad-name' });
  await assert.rejects(main.switchWorkspace('Kim'), { code: 'bad-name' });
  assert.equal(main.paused, false);
  assert.equal((await main.submit({ type: 'activate', panel: 'x' })).ok, true);
});

test('a layout that cannot be saved does not keep anyone signed in: the switch goes on and says so', async () => {
  const broker = new MemoryBroker();
  const transport = broker.transport('main');
  const full = Object.assign(new Error('disk full'), { code: 'persist-failed' });
  let failing = false;
  const main = await join({ ...transport, snapshot: (seq, blob) => (failing ? Promise.reject(full) : transport.snapshot(seq, blob)) }, { initial: seed(), root: 'main', newId: counter(), reopenWindows: false });
  failing = true;
  assert.deepEqual(await main.switchWorkspace(null), { saveError: full });
  assert.equal(broker.workspace, 2);
});

test('only the primary window changes the workspace', async () => {
  const { broker, second } = await windows();
  await assert.rejects(second.switchWorkspace('kim'), /only the primary window/);
  assert.equal(broker.workspace, 1);
});
