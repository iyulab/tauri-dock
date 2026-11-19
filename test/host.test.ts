import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkspace, serialize, tryApply, type Op, type Workspace } from '@iyulab/dock-core';
import type { Host, JoinOptions } from '../guest-js/host.ts';
import { MemoryBroker } from '../guest-js/testing.ts';
import { join } from './support/workspaces.ts';

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function build(ops: Op[]): Workspace {
  let w = createWorkspace();
  for (const op of ops) {
    const r = tryApply(w, op);
    assert.equal(r.ok, true, JSON.stringify(op));
    if (r.ok) w = r.workspace;
  }
  return w;
}

const seed = (): Workspace =>
  build([
    { type: 'add-root', root: 'main' },
    { type: 'add-root', root: 'r2' },
    { type: 'add-panel', panel: { id: 'a', title: 'A' }, to: { kind: 'root', root: 'main', ids: { group: 'g1' } } },
    { type: 'add-panel', panel: { id: 'b', title: 'B' }, to: { kind: 'edge', group: 'g1', side: 'right', ids: { group: 'g2', split: 's1' } } },
  ]);

const state = (h: Host) => serialize(h.store.getState());

async function pair(broker = new MemoryBroker(), options: JoinOptions = {}) {
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main', ...options });
  const other = await join(broker.transport('dock-1'), options);
  return { broker, main, other };
}

test('a window can read and watch its workspace but cannot write to it, so no change can bypass the global order', async () => {
  const { main, other } = await pair();
  for (const host of [main, other]) {
    assert.deepEqual(Object.keys(host.store).sort(), ['getState', 'subscribe']);
  }
  const seen: number[] = [];
  const off = other.store.subscribe(() => seen.push(1));
  assert.equal((await main.submit({ type: 'activate', panel: 'b' })).ok, true);
  await tick();
  assert.equal(seen.length, 1, 'a change submitted elsewhere reaches a watcher here');
  off();
  assert.equal(state(main), state(other));
});

test('the primary window starts the workspace and a later window joins it from the snapshot', async () => {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main' });
  assert.equal(main.primary, true);
  assert.equal(main.root, 'main');
  assert.equal(main.seq, 0);
  assert.equal(state(main), serialize(seed()));
  broker.roots.set('dock-1', 'r2');
  const other = await join(broker.transport('dock-1'));
  assert.equal(other.primary, false);
  assert.equal(other.root, 'r2');
  assert.equal(state(other), state(main));
});

test('a window that joins late is brought up to date with the operations it missed', async () => {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main' });
  assert.equal((await main.submit({ type: 'activate', panel: 'b' })).ok, true);
  assert.equal((await main.submit({ type: 'move-panel', panel: 'a', to: { kind: 'root', root: 'r2', ids: { group: 'g9' } } })).ok, true);
  const late = await join(broker.transport('dock-1'));
  assert.equal(late.seq, 2);
  assert.equal(state(late), state(main));
});

test('a window that is not the primary cannot join before the workspace exists', async () => {
  const broker = new MemoryBroker();
  await assert.rejects(join(broker.transport('dock-1')), /not started/);
});

test('an operation takes effect in the submitting window only when it comes back in order', async () => {
  const { broker, main, other } = await pair();
  broker.hold();
  const before = state(main);
  const pending = main.submit({ type: 'resize', split: 's1', sizes: [0.3, 0.7] });
  await tick();
  assert.equal(state(main), before, 'not applied locally while the order is not known');
  assert.equal(state(other), before);
  broker.release();
  const result = await pending;
  assert.deepEqual(result, { ok: true, seq: 1 });
  assert.notEqual(state(main), before);
  assert.equal(state(main), state(other));
});

test('a window submits one operation at a time and sends the next when the first has come back', async () => {
  const { broker, main } = await pair();
  broker.hold();
  const first = main.submit({ type: 'activate', panel: 'b' });
  const second = main.submit({ type: 'activate', panel: 'a' });
  await tick();
  assert.deepEqual(broker.calls.filter((c) => c.startsWith('main:submit')), ['main:submit:1']);
  broker.release();
  await tick();
  assert.deepEqual(broker.calls.filter((c) => c.startsWith('main:submit')), ['main:submit:1', 'main:submit:2']);
  assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
  assert.equal(main.seq, 2);
});

test('an operation the model rejects is rejected in every window, and the submitter is told why', async () => {
  const { broker, main, other } = await pair();
  const before = state(main);
  const result = await main.submit({ type: 'activate', panel: 'ghost' });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, 'unknown-panel');
  assert.equal(state(main), before);
  assert.equal(state(other), before);
  assert.equal(main.seq, 1, 'a rejected operation still has its place in the order');
  assert.equal(other.seq, 1);
  assert.equal(broker.seq, 1);
});

test('two windows changing the same panel at once end up identical, and the later one is rejected', async () => {
  const { broker, main, other } = await pair();
  broker.hold();
  const removal = main.submit({ type: 'remove-panel', panel: 'a' });
  const move = other.submit({ type: 'move-panel', panel: 'a', to: { kind: 'tabs', group: 'g2' } });
  await tick();
  broker.release();
  const [r1, r2] = [await removal, await move];
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.error.code, 'unknown-panel');
  assert.equal(state(main), state(other));
});

test('an operation sequenced between the window listening and the answer to its hello is applied once', async () => {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main' });
  const inner = broker.transport('dock-1');
  // sequenced after the window started listening but before the answer is computed: it is in the buffer and in the tail
  const transport = { ...inner, hello: (...args: Parameters<typeof inner.hello>) => (broker.inject('main', { type: 'activate', panel: 'b' }), inner.hello(...args)) };
  const joined = await join(transport);
  assert.equal(joined.seq, 1);
  assert.equal(state(joined), state(main));
  await main.submit({ type: 'activate', panel: 'a' });
  assert.equal(joined.seq, 2);
});

test('an operation sequenced after the answer was computed but before the window has it is applied once', async () => {
  const broker = new MemoryBroker();
  const main = await join(broker.transport('main'), { initial: seed(), root: 'main' });
  broker.beforeHelloReply = () => {
    broker.beforeHelloReply = null;
    broker.inject('main', { type: 'activate', panel: 'b' });
  };
  const joined = await join(broker.transport('dock-1'));
  await tick();
  assert.equal(joined.seq, 1);
  assert.equal(main.seq, 1);
  assert.equal(state(joined), state(main));
});

test('a window that misses an announcement asks again and catches up', async () => {
  const { broker, main, other } = await pair();
  broker.dropAnnouncement(1);
  const lost = main.submit({ type: 'activate', panel: 'b' });
  await tick();
  assert.equal(main.seq, 0, 'the announcement never came');
  // the next operation arrives with a gap before it
  const next = other.submit({ type: 'activate', panel: 'a' });
  assert.equal((await next).ok, true);
  assert.deepEqual(await lost, { ok: true, seq: 1 });
  assert.equal(main.seq, 2);
  assert.equal(other.seq, 2);
  assert.equal(state(main), state(other));
});

test('a submitter whose own announcement is lost, with nothing after it, finds it by asking again', async () => {
  const { broker, main, other } = await pair(new MemoryBroker(), { submitTimeoutMs: 30 });
  broker.dropAnnouncement(1);
  const result = await main.submit({ type: 'activate', panel: 'b' });
  assert.deepEqual(result, { ok: true, seq: 1 });
  assert.equal(state(main), state(other));
});

test('a transport failure is reported to the submitter and does not block the next submission', async () => {
  const { broker, main } = await pair();
  broker.failNextSubmit = new Error('boom');
  const failed = main.submit({ type: 'activate', panel: 'b' });
  const next = main.submit({ type: 'activate', panel: 'a' });
  const r = await failed;
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'transport');
  assert.equal((await next).ok, true);
  assert.equal(broker.seq, 1);
});

test('an announcement already applied is ignored', async () => {
  const { broker, main } = await pair();
  const applied = broker.inject('dock-1', { type: 'activate', panel: 'b' });
  assert.equal(main.seq, 1);
  const before = state(main);
  broker.windows.get('main')?.handler(structuredClone(applied));
  assert.equal(main.seq, 1);
  assert.equal(state(main), before);
});

test('a listener that throws does not stop the order from advancing', async () => {
  const errors: unknown[] = [];
  const { main } = await pair(new MemoryBroker(), { onError: (e) => errors.push(e) });
  main.store.subscribe(() => {
    throw new Error('listener');
  });
  const result = await main.submit({ type: 'activate', panel: 'b' });
  assert.equal(result.ok, true);
  assert.equal(main.seq, 1);
  assert.equal(errors.length, 1);
  assert.equal((await main.submit({ type: 'activate', panel: 'a' })).ok, true);
});

test('a snapshot that is not a valid workspace is refused', async () => {
  const broker = new MemoryBroker();
  broker.snapshot = { seq: 0, blob: { version: 99 } };
  await assert.rejects(join(broker.transport('dock-1')), /snapshot/);
});

test('rejections are reported to the host through onRejected', async () => {
  const seen: string[] = [];
  const { main } = await pair(new MemoryBroker(), { onRejected: (op, error) => seen.push(`${op.type}:${error.code}`) });
  await main.submit({ type: 'activate', panel: 'ghost' });
  assert.deepEqual(seen, ['activate:unknown-panel']);
});

test('closing stops delivery and fails what is waiting', async () => {
  const { broker, main } = await pair();
  broker.hold();
  const waiting = main.submit({ type: 'activate', panel: 'b' });
  await tick();
  main.close();
  const r = await waiting;
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.error.code, 'closed');
  assert.equal((await main.submit({ type: 'activate', panel: 'a' })).ok, false);
  assert.equal(broker.windows.has('main'), false);
});
