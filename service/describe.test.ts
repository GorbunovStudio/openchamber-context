import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describe } from './describe.ts';

test('a command is named by its description', () => {
  assert.equal(describe({ input: { command: 'cd /repo\ncat a.ts', description: 'Read the parser' } }), 'Read the parser');
});

test('scripts are named by what they called', () => {
  const code = 'const day = "2026-12-30";\nconst r = await tools.slack.read({ day });';
  const reached = (id: string) => [{ tool: 'storyblok.execute', input: { operationId: id } }, { tool: 'storyblok.execute', input: { operationId: id } }];
  assert.equal(describe({ input: { code }, reached: reached('stories.list') }), 'storyblok.execute stories.list');
  assert.equal(describe({ input: { code }, reached: reached('assets.list') }), 'storyblok.execute assets.list');
});

test('searches and partial reads of one file are told apart', () => {
  assert.equal(describe({ input: { pattern: 'limit', path: '/repo' } }), 'limit · /repo');
  assert.equal(describe({ input: { path: '/repo/a.ts', offset: 400, limit: 200 } }), '/repo/a.ts:400');
});
