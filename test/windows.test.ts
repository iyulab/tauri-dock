import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Workspace } from '@iyulab/dock-core';
import { createDragCoordinator, type DragPort, type DragSession } from '../guest-js/drag.ts';
import type { JoinOptions, PanelsReturned, Point, WindowAtReply } from '../guest-js/host.ts';
import { groupsOf } from '../guest-js/tree.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { build, counter, join, panelsIn, seed, state, tick } from './support/workspaces.ts';

async function windows(options: JoinOptions = {}, initial: Workspace = seed()) {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial, root: 'main', newId: counter(), ...options });
  broker.roots.set('dock-1', 'r2');
  const second = await join(broker.transport('dock-1'), { newId: counter(), ...options });
  return { broker, main, second };
}

/* ------------------------------------------------------------------------------------- closing a window */

test('closing a window moves its groups to the primary window, removes its root and destroys it', async () => {
  const { broker, main, second } = await windows();
  const result = await second.closeRoot();
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
  assert.equal(main.store.getState().roots['r2'], undefined);
  assert.deepEqual(broker.destroyed, ['r2']);
  assert.equal(state(main), state(second));
});

test('the primary window is told which panels came back when a window goes away', async () => {
  const returned: PanelsReturned[] = [];
  const { main, second } = await windows({ onPanelsReturned: (e) => returned.push(e) });
  assert.deepEqual(await second.closeRoot(), { ok: true });
  await tick();
  assert.equal(returned.length, 1, 'once for the window, not once per group or per window of the app');
  const [event] = returned;
  assert.equal(event?.fromRoot, 'r2');
  assert.equal(event?.intoRoot, 'main');
  assert.equal(event?.groups.length, 2);
  assert.deepEqual(event?.panels.map((p) => `${p.id}:${p.title}`).sort(), ['x:X', 'y:Y']);
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
});

test('a window emptied by the user moving its last panel away returns nothing and causes no notice', async () => {
  const returned: PanelsReturned[] = [];
  const { broker, main } = await windows({ onPanelsReturned: (e) => returned.push(e) });
  await main.submit({ type: 'move-panel', panel: 'x', to: { kind: 'tabs', group: 'g1' } });
  await main.submit({ type: 'move-panel', panel: 'y', to: { kind: 'tabs', group: 'g1' } });
  await tick(30);
  assert.deepEqual(broker.destroyed, ['r2'], 'the window closed itself');
  assert.deepEqual(returned, []);
});

test('a notice that throws is reported to onError and changes nothing', async () => {
  const errors: unknown[] = [];
  const { main, second } = await windows({
    onPanelsReturned: () => {
      throw new Error('the app failed');
    },
    onError: (e) => errors.push(e),
  });
  assert.deepEqual(await second.closeRoot(), { ok: true });
  await tick();
  assert.deepEqual(errors.map((e) => (e as Error).message), ['the app failed']);
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
});

test('an empty primary root takes the first returning group as its content', async () => {
  const empty = build([
    { type: 'add-root', root: 'main' },
    { type: 'add-root', root: 'r2' },
    { type: 'add-panel', panel: { id: 'x', title: 'X' }, to: { kind: 'root', root: 'r2', ids: { group: 'gx' } } },
  ]);
  const { main, second } = await windows({}, empty);
  assert.deepEqual(await second.closeRoot(), { ok: true });
  assert.deepEqual(panelsIn(main, 'main'), ['x']);
});

test('the close button is intercepted for a secondary window and runs the same policy', async () => {
  const { broker, main, second } = await windows();
  assert.equal(broker.closeHandlers.has('main'), false, 'the primary window is closed by the plugin, not by a policy');
  await broker.requestClose('dock-1');
  assert.deepEqual(panelsIn(main, 'main').sort(), ['a', 'x', 'y']);
  assert.deepEqual(broker.destroyed, ['r2']);
  assert.equal(state(main), state(second));
});

test('the application can keep a window open', async () => {
  const { broker, main, second } = await windows({ onBeforeRootClose: () => false });
  const before = state(main);
  assert.deepEqual(await second.closeRoot(), { ok: false, reason: 'vetoed' });
  assert.equal(state(main), before);
  assert.deepEqual(broker.destroyed, []);
});

test('if an operation is refused the window stays open with what is left', async () => {
  const { broker, main, second } = await windows();
  const before = state(main);
  broker.failNextSubmit = new Error('boom');
  const result = await second.closeRoot();
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'refused');
  assert.equal(state(main), before);
  assert.deepEqual(broker.destroyed, []);
  // and it can be retried
  assert.deepEqual(await second.closeRoot(), { ok: true });
});

test('the primary window cannot be closed by the policy', async () => {
  const { main } = await windows();
  assert.deepEqual(await main.closeRoot(), { ok: false, reason: 'not-secondary' });
});

test('a window emptied by moving its last panel away closes itself', async () => {
  const { broker, main, second } = await windows();
  assert.equal((await main.submit({ type: 'move-panel', panel: 'x', to: { kind: 'tabs', group: 'g1' } })).ok, true);
  assert.equal((await main.submit({ type: 'move-panel', panel: 'y', to: { kind: 'tabs', group: 'g1' } })).ok, true);
  await tick(30);
  assert.deepEqual(broker.destroyed, ['r2']);
  assert.equal(main.store.getState().roots['r2'], undefined);
  assert.equal(state(main), state(second));
});

test('a window that was opened empty stays open', async () => {
  const emptyRoot = build([{ type: 'add-root', root: 'main' }, { type: 'add-root', root: 'r2' }]);
  const { broker } = await windows({}, emptyRoot);
  await tick(30);
  assert.deepEqual(broker.destroyed, []);
});

test('emptying can be turned off', async () => {
  const { broker, main } = await windows({ closeWhenEmptied: false });
  await main.submit({ type: 'move-panel', panel: 'x', to: { kind: 'tabs', group: 'g1' } });
  await main.submit({ type: 'move-panel', panel: 'y', to: { kind: 'tabs', group: 'g1' } });
  await tick(30);
  assert.deepEqual(broker.destroyed, []);
});

test('once the app is closing, no closing policy runs', async () => {
  const { broker, main, second } = await windows();
  const before = state(main);
  broker.shutdown();
  assert.equal(second.paused, true);
  assert.deepEqual(await second.closeRoot(), { ok: false, reason: 'shutdown' });
  await broker.requestClose('dock-1');
  assert.equal(state(main), before);
  assert.deepEqual(broker.destroyed, []);
});

test('the layout helpers list groups in layout order', async () => {
  const { main } = await windows();
  assert.deepEqual(groupsOf(main.store.getState(), 'r2'), ['gx', 'gy']);
  assert.deepEqual(groupsOf(main.store.getState(), 'nope'), []);
});

/* ------------------------------------------------------------------------------------- dragging between windows */

const session: DragSession = { id: 's1', panel: 'a', fromRoot: 'main', title: 'A' };

class Port implements DragPort {
  readonly log: string[] = [];
  dragOver(point: Point, s: DragSession): void {
    this.log.push(`over ${point.x},${point.y} ${s.panel}`);
  }
  dragLeave(): void {
    this.log.push('leave');
  }
  drop(point: Point, s: DragSession): void {
    this.log.push(`drop ${point.x},${point.y} ${s.panel}`);
  }
}

const hit = (label: string, root: string | null, x = 7, y = 8): WindowAtReply => ({ point: { x: 1000, y: 500 }, hit: { label, root, client: { x, y } } });
const nowhere: WindowAtReply = { point: { x: 1000, y: 500 }, hit: null };
const move = (x: number, y: number) => ({ phase: 'move' as const, session, client: { x, y }, cancelled: false });
const end = (x: number, y: number, cancelled = false) => ({ phase: 'end' as const, session, client: { x, y }, cancelled });

/** The coordinator asks the system once when it is created; the scenario's answers start after that. */
async function dragging(replies: Array<WindowAtReply | Error>, probe: WindowAtReply | Error = nowhere) {
  const w = await windows();
  w.broker.windowAtReplies = [probe];
  const port = new Port();
  const coordinator = createDragCoordinator(w.main, port, { onError: (e) => assert.fail(String(e)) });
  await tick();
  w.broker.windowAtReplies = replies;
  return { ...w, port, coordinator };
}

test('where windows cannot be told apart the element keeps handling the drag itself', async () => {
  const { coordinator } = await dragging([], Object.assign(new Error('no'), { code: 'unsupported' }));
  assert.equal(coordinator.supported, false);
  assert.equal(coordinator.handle(move(1, 1)), false);
});

test('over its own window the overlay is driven with the pointer position the element reported', async () => {
  const { coordinator, port } = await dragging([hit('main', 'main')]);
  assert.equal(coordinator.handle(move(11, 12)), true);
  await tick();
  assert.deepEqual(port.log, ['over 11,12 a']);
});

test('over another window that window is told what to show, in its own coordinates', async () => {
  const { coordinator, port, broker } = await dragging([hit('dock-1', 'r2', 30, 40)]);
  coordinator.handle(move(1, 1));
  await tick();
  assert.deepEqual(port.log, []);
  assert.deepEqual(broker.relays.map((r) => [r.to, r.message]), [['dock-1', { 'dock-drag': 'over', session, client: { x: 30, y: 40 } }]]);
});

test('moving from one window to another clears the first overlay before showing the second', async () => {
  const { coordinator, port, broker } = await dragging([hit('main', 'main'), hit('dock-1', 'r2', 3, 4), hit('main', 'main')]);
  coordinator.handle(move(1, 1));
  await tick();
  coordinator.handle(move(2, 2));
  await tick();
  coordinator.handle(move(3, 3));
  await tick();
  assert.deepEqual(port.log, ['over 1,1 a', 'leave', 'over 3,3 a']);
  assert.deepEqual(broker.relays.map((r) => (r.message as { 'dock-drag': string })['dock-drag']), ['over', 'leave']);
});

test('releasing over another window asks that window to commit the drop', async () => {
  const { coordinator, port, broker } = await dragging([hit('dock-1', 'r2', 30, 40)]);
  coordinator.handle(move(1, 1));
  await tick();
  coordinator.handle(end(2, 2));
  await tick();
  const kinds = broker.relays.map((r) => (r.message as { 'dock-drag': string })['dock-drag']);
  assert.deepEqual(kinds, ['over', 'drop']);
  assert.deepEqual(broker.relays.at(-1)?.message, { 'dock-drag': 'drop', session, client: { x: 30, y: 40 } });
  assert.deepEqual(port.log, []);
});

test('releasing over its own window commits the drop there, not in a new window', async () => {
  const { coordinator, port, broker } = await dragging([hit('main', 'main')]);
  coordinator.handle(move(5, 5));
  await tick();
  coordinator.handle(end(6, 7));
  await tick();
  assert.deepEqual(port.log, ['over 5,5 a', 'drop 6,7 a']);
  assert.deepEqual(broker.opened, []);
});

test('releasing where no window of the app is tears the panel off into a new window', async () => {
  const { coordinator, broker, main, second } = await dragging([hit('dock-1', 'r2'), nowhere]);
  coordinator.handle(move(1, 1));
  await tick();
  coordinator.handle(end(2, 2));
  await tick(30);
  assert.equal(broker.opened.length, 1);
  const opened = broker.opened[0];
  assert.ok(opened);
  assert.deepEqual(opened.at, { x: 960, y: 480 }, 'the new window appears under the cursor');
  const root = opened.root;
  assert.deepEqual(panelsIn(main, root), ['a']);
  assert.deepEqual(panelsIn(main, 'main'), []);
  assert.equal(state(main), state(second));
  assert.deepEqual(broker.relays.map((r) => (r.message as { 'dock-drag': string })['dock-drag']), ['over', 'leave']);
});

test('a window of the app that shows no root is not a place to drop', async () => {
  const { coordinator, broker } = await dragging([hit('settings', null)]);
  coordinator.handle(end(2, 2));
  await tick(30);
  assert.equal(broker.opened.length, 1);
});

test('if the panel is gone by the time the new window exists, the window is taken down again', async () => {
  const w = await dragging([nowhere]);
  const ghost = { ...session, panel: 'ghost' };
  w.coordinator.handle({ phase: 'end', session: ghost, client: { x: 1, y: 1 }, cancelled: false });
  await tick(30);
  assert.equal(w.broker.opened.length, 1);
  assert.deepEqual(w.broker.destroyed, [w.broker.opened[0]?.root]);
});

test('cancelling clears the overlay and changes nothing', async () => {
  const { coordinator, broker, main } = await dragging([hit('dock-1', 'r2')]);
  const before = state(main);
  coordinator.handle(move(1, 1));
  await tick();
  coordinator.handle(end(1, 1, true));
  await tick(30);
  assert.deepEqual(broker.relays.map((r) => (r.message as { 'dock-drag': string })['dock-drag']), ['over', 'leave']);
  assert.deepEqual(broker.opened, []);
  assert.equal(state(main), before);
});

test('pointer moves that arrive faster than the system can be asked are collapsed to the newest', async () => {
  const { coordinator, broker } = await dragging([hit('dock-1', 'r2')]);
  broker.windowAtDelayMs = 20;
  const before = broker.calls.filter((c) => c.endsWith('windowAt')).length;
  for (let i = 0; i < 20; i++) coordinator.handle(move(i, i));
  await tick(120);
  const asked = broker.calls.filter((c) => c.endsWith('windowAt')).length - before;
  assert.ok(asked <= 3, `asked ${asked} times`);
});

test('the release waits for the move in flight and then decides with the cursor as it is then', async () => {
  const { coordinator, broker } = await dragging([hit('dock-1', 'r2', 1, 1), hit('dock-1', 'r2', 9, 9)]);
  broker.windowAtDelayMs = 15;
  coordinator.handle(move(1, 1));
  coordinator.handle(end(2, 2));
  await tick(100);
  const messages = broker.relays.map((r) => r.message as { 'dock-drag': string; client?: Point });
  assert.deepEqual(messages.map((m) => m['dock-drag']), ['over', 'drop']);
  assert.deepEqual(messages.at(-1)?.client, { x: 9, y: 9 });
});

test('messages relayed from another window drive this window\'s element', async () => {
  const { coordinator, port } = await dragging([hit('main', 'main')]);
  coordinator.receive({ 'dock-drag': 'over', session, client: { x: 3, y: 4 } });
  coordinator.receive({ 'dock-drag': 'leave' });
  coordinator.receive({ 'dock-drag': 'drop', session, client: { x: 5, y: 6 } });
  coordinator.receive({ 'dock-drag': 'nonsense' });
  coordinator.receive(null);
  coordinator.receive('text');
  assert.deepEqual(port.log, ['over 3,4 a', 'leave', 'drop 5,6 a']);
});
