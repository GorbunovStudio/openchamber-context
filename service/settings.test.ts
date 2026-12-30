import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openCodeCompaction } from './compaction.ts';
import { blockItems } from './prompt-parts.ts';

test('compaction settings merge from the folders above to the project', () => {
  const root = mkdtempSync(join(tmpdir(), 'compaction-'));
  const project = join(root, 'packages/app');
  mkdirSync(join(project, '.opencode'), { recursive: true });
  writeFileSync(join(root, 'opencode.jsonc'), '{ "$schema": "https://x/y", // note\n "compaction": { "auto": false, "buffer": "20%", }, }');
  writeFileSync(join(project, '.opencode/opencode.json'), '{ "compaction": { "buffer": 30000 } }');
  assert.deepEqual(openCodeCompaction(root), { rule: { share: 0.2, min: 0 }, auto: false });
  assert.deepEqual(openCodeCompaction(project), { rule: { tokens: 30_000 }, auto: false });
});

test('the Code Mode catalog is split by namespace, apart from its introduction', () => {
  const catalog = {
    header: 'abc',
    blocks: [
      { _tag: 'other', text: 'de' },
      { _tag: 'namespace', path: ['opencode'], text: '1234' },
      { _tag: 'tool', path: ['opencode', 'session', 'move'], text: '56' },
      { _tag: 'unlisted', path: ['classify'], text: '7' },
    ],
  };
  assert.deepEqual(blockItems('core/codemode', JSON.stringify(catalog)), [
    { label: 'introduction', translate: true, key: 'core/codemode', fixed: true, chars: 5 },
    { label: 'opencode', key: 'opencode', chars: 6 },
    { label: 'classify', key: 'classify', single: true, chars: 1 },
  ]);
});
