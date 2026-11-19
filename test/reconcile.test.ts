import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serialize, type Workspace } from '@iyulab/dock-core';
import type { JoinOptions } from '../guest-js/host.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { build, counter, join, panelsIn, seed, state, tick } from './support/workspaces.ts';

const GRACE = 40;

async function primary(broker: MemoryBroker, initial: Workspace, options: JoinOptions = {}) {
  return join(broker.transport('main'), { initial, root: 'main', newId: counter(), reconcileGraceMs: GRACE, ...options });
}

/* ------------------------------------------------------------------------------------------- snapshots */

test('a window hands in a snapshot when the plugin asks, and the plugin can forget the operations before it', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, seed());
  broker.roots.set('dock-1', 'r2');
  for (let i = 0; i < 3; i++) await main.submit({ type: 'resize', split: 'sr', sizes: [0.4 + i / 10, 0.6 - i / 10] });
  assert.equal(broker.tail.length, 3);
  broker.requestSnapshot('main');
  await tick();
  assert.equal(broker.snapshot?.seq, 3);
  assert.equal(broker.tail.length, 0);
  assert.equal(serialize(JSON.parse(JSON.stringify(broker.snapshot?.blob))), state(main), 'the snapshot is the state at that number');
  // a window that joins now starts from it
  const late = await join(broker.transport('dock-9'));
  assert.equal(state(late), state(main));
  assert.equal(late.seq, 3);
});

test('a snapshot that arrives after a newer one is ignored quietly', async () => {
  const errors: unknown[] = [];
  const broker = new MemoryBroker();
  const main = await primary(broker, seed(), { onError: (e) => errors.push(e) });
  await main.submit({ type: 'resize', split: 'sr', sizes: [0.3, 0.7] });
  await main.publishSnapshot();
  broker.requestSnapshot('main');
  await tick();
  assert.deepEqual(errors, []);
});

/* ------------------------------------------------------------------------------------------ restoring */

test('a restored workspace opens a window for every extra root', async () => {
  const broker = new MemoryBroker();
  broker.snapshot = { seq: 0, blob: JSON.parse(serialize(seed())) };
  const main = await join(broker.transport('main'), { root: 'main', reconcileGraceMs: GRACE });
  await tick();
  assert.deepEqual(broker.opened.map((o) => o.root), ['r2']);
  assert.equal(main.store.getState().roots['r2'] !== undefined, true);
  assert.equal(broker.destroyed.length, 0);
});

test('a layout that cannot be restored becomes what the application says, or fails the join', async () => {
  const broken = { version: 99 };
  const withHook = new MemoryBroker();
  withHook.snapshot = { seq: 0, blob: broken };
  const fresh = build([{ type: 'add-root', root: 'main' }]);
  const seen: string[] = [];
  const main = await join(withHook.transport('main'), {
    root: 'main',
    onRestoreError: (e) => {
      seen.push(e.message);
      return fresh;
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(state(main), serialize(fresh));
  assert.deepEqual(withHook.snapshot, { seq: 0, blob: JSON.parse(serialize(fresh)) }, 'the replacement is what later windows start from');

  const without = new MemoryBroker();
  without.snapshot = { seq: 0, blob: broken };
  await assert.rejects(join(without.transport('main'), { root: 'main' }), /snapshot/);
  await assert.rejects(join(without.transport('main'), { root: 'main', onRestoreError: () => null }), /snapshot/);
});

test('a stored file the plugin could not use starts the workspace from `initial` and is reported, never blank', async () => {
  const initial = build([{ type: 'add-root', root: 'main' }]);
  // with the application's callback: it may pick the starting workspace
  const withHook = new MemoryBroker();
  withHook.restoreError = 'the stored workspace file is not valid JSON; it may have been cut off; the file was kept as workspace.json.rejected';
  const seen: string[] = [];
  const chosen = build([{ type: 'add-root', root: 'main' }, { type: 'add-panel', panel: { id: 'n', title: 'Notes' }, to: { kind: 'root', root: 'main', ids: { group: 'g' } } }]);
  const main = await join(withHook.transport('main'), { root: 'main', initial, onRestoreError: (e) => (seen.push(e.message), chosen) });
  assert.match(seen[0] ?? '', /cut off.*workspace\.json\.rejected/);
  assert.equal(state(main), serialize(chosen));
  // the callback may decline: the join does not fail, the application's initial layout is used
  const declined = new MemoryBroker();
  declined.restoreError = 'unusable';
  const second = await join(declined.transport('main'), { root: 'main', initial, onRestoreError: () => null });
  assert.equal(state(second), serialize(initial));
  // without a callback the error goes where other unattended errors go, and the window still starts
  const bare = new MemoryBroker();
  bare.restoreError = 'unusable';
  const errors: unknown[] = [];
  const third = await join(bare.transport('main'), { root: 'main', initial, onError: (e) => errors.push(e) });
  assert.equal(state(third), serialize(initial));
  assert.deepEqual(errors.map((e) => (e as Error).message), ['unusable']);
  // told once: a window that only reloads is not told again, and a secondary window never is
  assert.equal(bare.snapshot?.seq, 0);
});

/* ------------------------------------------------------------------------ a root without a window (primary) */

test('a root whose window is gone has its content taken back by the primary window, after the grace period', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, seed(), { reopenWindows: false });
  // r2 is in the workspace and no window shows it
  await tick(10);
  assert.deepEqual(panelsIn(main, 'r2').sort(), ['x', 'y'], 'not yet: a window may still be on its way');
  await tick(GRACE + 60);
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
  assert.equal(main.store.getState().roots['r2'], undefined);
});

test('a root that has a window is left alone', async () => {
  const broker = new MemoryBroker();
  broker.roots.set('dock-1', 'r2');
  const main = await primary(broker, seed(), { reopenWindows: false });
  await tick(GRACE + 60);
  assert.deepEqual(panelsIn(main, 'r2').sort(), ['x', 'y']);
});

test('a root whose window was reported gone has its content taken back at once, not after the grace period', async () => {
  const broker = new MemoryBroker();
  broker.roots.set('dock-1', 'r2');
  const main = await primary(broker, seed(), { reopenWindows: false });
  await tick(20);
  assert.deepEqual(panelsIn(main, 'r2').sort(), ['x', 'y']);
  broker.roots.delete('dock-1');
  broker.emitWindowEvent({ kind: 'closed', root: 'r2', label: 'dock-1' });
  // the window existed and is gone: nothing is on its way, so there is nothing to wait for (the grace period is 40 ms)
  await tick(15);
  assert.equal(main.store.getState().roots['r2'], undefined);
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
});

test('the primary window is told when it took the content of a window that vanished', async () => {
  const broker = new MemoryBroker();
  broker.roots.set('dock-1', 'r2');
  const seen: string[] = [];
  const main = await primary(broker, seed(), { reopenWindows: false, onPanelsReturned: (e) => seen.push(`${e.fromRoot}->${e.intoRoot}:${e.panels.map((p) => p.id).sort().join(',')}`) });
  await tick(20);
  broker.roots.delete('dock-1');
  broker.emitWindowEvent({ kind: 'closed', root: 'r2', label: 'dock-1' });
  await tick(30);
  assert.deepEqual(seen, ['r2->main:x,y']);
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
});

test('a window reported closed for a root that is no longer in the workspace changes nothing', async () => {
  const broker = new MemoryBroker();
  broker.roots.set('dock-1', 'r2');
  const errors: unknown[] = [];
  const main = await primary(broker, seed(), { reopenWindows: false, onError: (e) => errors.push(e) });
  const before = state(main);
  // what a window that closed itself leaves behind: it moved its panels away and removed its root first
  broker.emitWindowEvent({ kind: 'closed', root: 'gone-already', label: 'dock-9' });
  await tick(GRACE + 30);
  assert.equal(state(main), before);
  assert.deepEqual(errors, []);
});

test('a root added before its window is opened is not taken back in between', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, build([{ type: 'add-root', root: 'main' }]), { reopenWindows: false });
  await main.submit({ type: 'add-root', root: 'fresh' });
  await tick(GRACE / 2);
  broker.roots.set('dock-1', 'fresh'); // the window arrives within the grace period
  broker.emitWindowEvent({ kind: 'ready', root: 'fresh', label: 'dock-1' });
  await tick(GRACE + 60);
  assert.notEqual(main.store.getState().roots['fresh'], undefined);
});

test('once the app is closing nothing is taken back', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, seed(), { reopenWindows: false });
  broker.shutdown();
  await tick(GRACE + 60);
  assert.notEqual(main.store.getState().roots['r2'], undefined);
});

/* ------------------------------------------------------------------------ a window without a root (itself) */

test('a window whose root never arrives closes itself after the grace period', async () => {
  const broker = new MemoryBroker();
  await primary(broker, seed(), { reopenWindows: false });
  broker.roots.set('dock-1', 'ghost');
  await join(broker.transport('dock-1'), { reconcileGraceMs: GRACE });
  await tick(GRACE / 2);
  assert.deepEqual(broker.destroyed, []);
  await tick(GRACE + 40);
  assert.deepEqual(broker.destroyed, ['ghost']);
});

test('a window whose root arrives in time stays', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, seed(), { reopenWindows: false });
  broker.roots.set('dock-1', 'late');
  await join(broker.transport('dock-1'), { reconcileGraceMs: GRACE });
  await tick(GRACE / 3);
  await main.submit({ type: 'add-root', root: 'late' });
  await tick(GRACE + 60);
  assert.deepEqual(broker.destroyed, []);
});

test('a window whose root is removed from the workspace closes itself at once', async () => {
  const broker = new MemoryBroker();
  const main = await primary(broker, seed(), { reopenWindows: false, closeWhenEmptied: false });
  broker.roots.set('dock-1', 'r2');
  await join(broker.transport('dock-1'), { reconcileGraceMs: 5000, closeWhenEmptied: false });
  await main.submit({ type: 'move-group', group: 'gx', to: { kind: 'tabs', group: 'g1' } });
  await main.submit({ type: 'move-group', group: 'gy', to: { kind: 'tabs', group: 'g1' } });
  await main.submit({ type: 'remove-root', root: 'r2' });
  await tick(20);
  assert.deepEqual(broker.destroyed, ['r2']);
});
