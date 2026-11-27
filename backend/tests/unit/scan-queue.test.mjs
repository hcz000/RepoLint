import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScanQueue } from '../../scan/scan-queue.mjs';

test('shares only matching work and drops queued scans after the last subscriber leaves', async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const queue = createScanQueue(async input => {
    calls.push(input);
    if (input === 'first') await gate.promise;
    return input;
  }, { maxQueued: 1, maxSubscribers: 2 });
  const first = queue.subscribe('shared', 'first');
  const duplicate = queue.subscribe('shared', 'ignored');
  assert.equal(queue.subscribe('shared', 'excess'), null);
  const abandoned = queue.subscribe('waiting', 'abandoned');
  assert.equal(queue.subscribe('replacement', 'replacement'), null);
  abandoned.cancel();
  const replacement = queue.subscribe('replacement', 'replacement');
  assert.equal(await abandoned.promise, null);
  assert.deepEqual(calls, ['first']);
  gate.resolve();
  assert.deepEqual(await Promise.all([first.promise, duplicate.promise, replacement.promise]), ['first', 'first', 'replacement']);
  assert.deepEqual(calls, ['first', 'replacement']);
});

test('a failed scan rejects its subscribers without blocking the next scan', async () => {
  const failure = new Error('fixture scan error');
  const queue = createScanQueue(async shouldFail => {
    if (shouldFail) throw failure;
    return 'done';
  }, { maxQueued: 1, maxSubscribers: 2 });
  const first = queue.subscribe('first', true);
  const next = queue.subscribe('next', false);
  await assert.rejects(first.promise, error => error === failure);
  assert.equal(await next.promise, 'done');
  assert.equal(await queue.subscribe('first', false).promise, 'done');
});
