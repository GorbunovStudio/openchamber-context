import assert from 'node:assert/strict';
import { test } from 'node:test';

import { unavailable } from './view.ts';

test('the unavailable room shrinks from the part kept free once the total passes the compaction point', () => {
  const compaction = { auto: true, threshold: 425_000, inputLimit: 500_000, buffer: 203_000, growth: null, near: true };
  const at = (total: number) => unavailable({ compaction, limit: 628_000, total });
  assert.deepEqual(at(300_000), { kept: 75_000, outside: 128_000 });
  assert.deepEqual(at(425_844), { kept: 74_156, outside: 128_000 });
  assert.deepEqual(at(510_000), { kept: 0, outside: 118_000 });
});
