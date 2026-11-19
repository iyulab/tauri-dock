import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DockRoot } from '@iyulab/dock-core/element';
import { attachRoot } from '../guest-js/attach.ts';
import { createDragCoordinator, type DragPort, type DragSession, type WindowPending } from '../guest-js/drag.ts';
import type { Point, Transport, WindowAtReply } from '../guest-js/host.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { counter, join, panelsIn, seed, tick } from './support/workspaces.ts';

/**
 * Releasing a tab over no window opens a new window, which takes a moment. Until the panel has arrived there it is
 * marked as loading in the window it came from, and the app is told about the same transitions.
 */

const session: DragSession = { id: 's1', panel: 'a', fromRoot: 'main', title: 'A' };
const nowhere: WindowAtReply = { point: { x: 1000, y: 500 }, hit: null };
const release = { phase: 'end' as const, session, client: { x: 2, y: 2 }, cancelled: false };

class Port implements DragPort {
  readonly states: string[] = [];
  dragOver(): void {}
  dragLeave(): void {}
  drop(): void {}
  setPanelState(panel: string, state: 'loading' | 'ready'): void {
    this.states.push(`${panel} ${state}`);
  }
}

/** A window whose plugin answers `openRootWindow` only when the test lets it, or never succeeds. */
async function slowOpening() {
  const broker = new MemoryBroker();
  broker.windowAtReplies = [nowhere];
  const base = broker.transport('main');
  let open!: () => void;
  let fail!: (e: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  const transport: Transport = { ...base, openRootWindow: async (root, at) => (await gate, base.openRootWindow(root, at)) };
  const main = await join(transport, { initial: seed(), root: 'main', newId: counter() });
  const events: WindowPending[] = [];
  const errors: unknown[] = [];
  return { broker, main, events, errors, open, fail, options: { onWindowPending: (e: WindowPending) => events.push(e), onError: (e: unknown) => errors.push(e) } };
}

test('while the window opens the panel is shown as loading, and it is ready again once it has moved', async () => {
  const { main, events, open, options } = await slowOpening();
  const port = new Port();
  const coordinator = createDragCoordinator(main, port, options);
  await tick();
  coordinator.handle(release);
  await tick(20);
  assert.deepEqual(port.states, ['a loading']);
  assert.deepEqual(panelsIn(main, 'main'), ['a'], 'the panel has not moved yet and is still where it was');
  assert.deepEqual(events.map((e) => [e.phase, e.panel]), [['start', 'a']]);
  open();
  await tick(30);
  assert.deepEqual(port.states, ['a loading', 'a ready']);
  assert.deepEqual(events.map((e) => e.phase), ['start', 'done']);
  assert.equal(events[0]?.root, events[1]?.root, 'the same window, named by its root');
  assert.deepEqual(panelsIn(main, events[0]?.root ?? ''), ['a']);
});

test('a window that cannot be opened gives the panel back and says so', async () => {
  const { main, events, errors, fail, options } = await slowOpening();
  const port = new Port();
  const coordinator = createDragCoordinator(main, port, options);
  await tick();
  coordinator.handle(release);
  await tick(20);
  fail(new Error('no window for you'));
  await tick(30);
  assert.deepEqual(port.states, ['a loading', 'a ready']);
  assert.deepEqual(events.map((e) => e.phase), ['start', 'failed']);
  assert.match(events[1]?.message ?? '', /no window for you/);
  assert.deepEqual(panelsIn(main, 'main'), ['a'], 'nothing moved');
  assert.equal(errors.length, 1, 'the failure is still reported to onError');
});

test('a panel that vanished while the window opened is given back and the window is taken down', async () => {
  const { broker, main, events, open, options } = await slowOpening();
  const port = new Port();
  const coordinator = createDragCoordinator(main, port, options);
  await tick();
  coordinator.handle({ ...release, session: { ...session, panel: 'ghost' } });
  await tick(20);
  open();
  await tick(30);
  assert.deepEqual(port.states, ['ghost loading', 'ghost ready']);
  assert.deepEqual(events.map((e) => e.phase), ['start', 'failed']);
  assert.equal(broker.destroyed.length, 1);
});

test('an element that cannot show a loading panel and an app that does not listen are no obstacle', async () => {
  const { main, open, options } = await slowOpening();
  const coordinator = createDragCoordinator(main, { dragOver() {}, dragLeave() {}, drop() {} }, { onError: options.onError });
  await tick();
  coordinator.handle(release);
  await tick(10);
  open();
  await tick(30);
  assert.deepEqual(panelsIn(main, 'main'), []);
});

test('an app callback that throws does not stop the tear-off', async () => {
  const { main, errors, open } = await slowOpening();
  const coordinator = createDragCoordinator(main, new Port(), {
    onWindowPending: () => {
      throw new Error('renderer bug');
    },
    onError: (e) => errors.push(e),
  });
  await tick();
  coordinator.handle(release);
  await tick(10);
  open();
  await tick(30);
  assert.equal(errors.length, 2, 'both transitions were reported');
  assert.deepEqual(panelsIn(main, 'main'), [], 'the panel still moved');
});

/* ---------------------------------------------------------------------------------------- the element */

/** What `attachRoot` needs of a `<dock-root>`, with the events an element raises. */
class FakeRoot extends EventTarget {
  root = '';
  workspace: unknown = null;
  readonly states: string[] = [];
  dragOver(_point: Point): void {}
  dragLeave(): void {}
  drop(_point: Point): void {}
  setPanelState(panel: string, state: 'loading' | 'ready'): void {
    this.states.push(`${panel} ${state}`);
  }
}

test('attachRoot marks the panel on the element and raises dock-window-pending on it for the app', async () => {
  const { main, open } = await slowOpening();
  const element = new FakeRoot();
  const seen: Array<{ phase: string; panel: string }> = [];
  element.addEventListener('dock-window-pending', (event) => seen.push((event as CustomEvent<{ phase: string; panel: string }>).detail));
  const detach = attachRoot(element as unknown as DockRoot, main, { onError: (e) => assert.fail(String(e)) });
  await tick();
  element.dispatchEvent(new CustomEvent('dock-drag', { detail: { phase: 'end', session, client: { x: 1, y: 1 }, cancelled: false }, cancelable: true }));
  await tick(20);
  assert.deepEqual(element.states, ['a loading']);
  assert.deepEqual(seen.map((s) => s.phase), ['start']);
  open();
  await tick(30);
  assert.deepEqual(element.states, ['a loading', 'a ready']);
  assert.deepEqual(seen.map((s) => `${s.phase} ${s.panel}`), ['start a', 'done a']);
  detach();
});
