import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskId, withTimeout, createMutex, OpTimeoutError } from './ops.js';

test('maskId keeps only last 4 digits and domain', () => {
  assert.equal(maskId('2348078142812@c.us'), '***2812@c.us');
  assert.equal(maskId('123456789@lid'), '***6789@lid');
  assert.equal(maskId('120363000000000000@g.us'), '***0000@g.us');
  assert.equal(maskId(''), '***');
});

test('withTimeout resolves fast work', async () => {
  assert.equal(await withTimeout(async () => 42, 1000, 'fast'), 42);
});

test('withTimeout rejects slow work with labelled error', async () => {
  await assert.rejects(
    withTimeout(() => new Promise(r => setTimeout(r, 200)), 20, 'slow-step'),
    err => err instanceof OpTimeoutError && /slow-step timed out after 20ms/.test(err.message)
  );
});

test('mutex serializes work in order despite caller timeout', async () => {
  const mutex = createMutex();
  const order = [];
  const first = mutex.run(async () => {
    await new Promise(r => setTimeout(r, 60));
    order.push('first');
    return 'first';
  });
  const second = mutex.run(async () => { order.push('second'); return 'second'; });
  // Caller gives up on the first after 10ms; the second must still wait for
  // the underlying first operation to settle before running.
  await assert.rejects(withTimeout(first, 10, 'first-op'), OpTimeoutError);
  assert.equal(await second, 'second');
  assert.deepEqual(order, ['first', 'second']);
});

test('mutex survives failures', async () => {
  const mutex = createMutex();
  await assert.rejects(mutex.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await mutex.run(async () => 'ok'), 'ok');
});
