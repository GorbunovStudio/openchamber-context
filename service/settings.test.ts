import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openCodeCompaction } from './compaction.ts';
import { blockItems } from './prompt-parts.ts';

test('a project sets the compaction buffer and turns automatic compaction off', () => {
  const project = mkdtempSync(join(tmpdir(), 'compaction-'));
  writeFileSync(join(project, 'opencode.json'), '{ "compaction": { "auto": false, "buffer": "20%" } }');
  assert.deepEqual(openCodeCompaction(project), { rule: { share: 0.2, min: 0 }, auto: false });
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
