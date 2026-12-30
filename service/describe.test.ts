import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describe } from './describe.ts';

test('commands that start alike are told apart', () => {
  assert.equal(describe({ input: { command: 'cd /repo\ncat a.ts', description: 'Read the parser' } }), 'Read the parser');
  assert.equal(describe({ input: { command: 'cd /repo && cat a.ts' } }), 'cat a.ts');
  assert.equal(describe({ input: { command: 'set -e\ncd /repo\nROOT=/x\ncat b.ts' } }), 'cat b.ts');
  assert.equal(describe({ input: { command: 'cd /repo' } }), 'cd /repo');
});

test('scripts are named by what they called, or by their first line that reaches a tool', () => {
  const code = 'const day = "2026-12-30";\nconst r = await tools.slack.read({ day });';
  const reached = (id: string) => [{ tool: 'storyblok.execute', input: { operationId: id } }, { tool: 'storyblok.execute', input: { operationId: id } }];
  assert.equal(describe({ input: { code }, reached: reached('stories.list') }), 'storyblok.execute stories.list');
  assert.equal(describe({ input: { code }, reached: reached('assets.list') }), 'storyblok.execute assets.list');
  assert.equal(describe({ input: { code } }), 'const r = await tools.slack.read({ day });');
});

test('searches and partial reads of one file are told apart', () => {
  assert.equal(describe({ input: { pattern: 'limit', path: '/repo' } }), 'limit · /repo');
  assert.equal(describe({ input: { path: '/repo/a.ts', offset: 400, limit: 200 } }), '/repo/a.ts:400');
});
