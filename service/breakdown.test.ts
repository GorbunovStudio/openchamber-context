import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildReport } from './breakdown.ts';
import type { ContextReport, HostSession, PromptPart, SessionUsage } from './breakdown.ts';
import { emptyUsedNames, recordCall } from './used-names.ts';

const usage = (overrides: Partial<SessionUsage>): SessionUsage => ({
  source: 'opencode',
  model: 'openai/unlisted-model',
  catalogLimit: null,
  inputLimit: null,
  limitSource: 'server',
  limitPending: false,
  turns: [{ context: 12_000, output: 500, cacheRead: 0 }],
  compactedSinceLastTurn: false,
  firstCallMessages: { chars: 0, images: 0 },
  toolCalls: [],
  used: emptyUsedNames(),
  messageChars: { user: 0, notices: 0, text: 0, reasoning: 0, toolCalls: 0 },
  lastTurnAt: null,
  cacheTtlMs: null,
  compaction: { rule: { share: 0.1, min: 0 }, auto: true },
  ...overrides,
});

const NO_HOST: HostSession = { model: null, limit: null };

function okReport(overrides: Partial<SessionUsage>, host = NO_HOST, parts: PromptPart[] = []): Extract<ContextReport, { status: 'ok' }> {
  const report = buildReport(usage(overrides), parts, [], host);
  assert.equal(report.status, 'ok');
  return report as Extract<ContextReport, { status: 'ok' }>;
}

test('the threshold is taken on the input limit when it is below the window', () => {
  const report = okReport({ catalogLimit: 400_000, inputLimit: 272_000 });
  assert.equal(report.limit, 400_000);
  assert.equal(report.compaction.threshold, 244_800);
  assert.equal(report.compaction.buffer, 155_200);
});

test('the threshold is taken on the window without an input limit', () => {
  const report = okReport({ catalogLimit: 400_000 });
  assert.equal(report.limit, 400_000);
  assert.equal(report.compaction.threshold, 360_000);
  assert.equal(report.compaction.buffer, 40_000);
});

test('an input limit above the window does not raise the threshold', () => {
  assert.equal(okReport({ catalogLimit: 200_000, inputLimit: 272_000 }).compaction.threshold, 180_000);
});

test('a window no source gave is reported as estimated', () => {
  const report = okReport({ catalogLimit: null, limitSource: null });
  assert.equal(report.limit, 200_000);
  assert.equal(report.limitEstimated, true);
});

test('a window a source gave is not estimated', () => {
  assert.equal(okReport({ catalogLimit: 400_000 }).limitEstimated, false);
});

test('a compaction after the last call hides the total from before it', () => {
  assert.deepEqual(buildReport(usage({ compactedSinceLastTurn: true }), [], [], NO_HOST), { status: 'compacted', source: 'opencode' });
});

const tokensOf = (report: Extract<ContextReport, { status: 'ok' }>, id: string) => report.categories.find((category) => category.id === id)?.tokens ?? 0;

test('free is the room left before the compaction point', () => {
  assert.equal(tokensOf(okReport({ catalogLimit: 400_000, inputLimit: 272_000 }), 'free'), 232_800);
  assert.equal(tokensOf(okReport({ catalogLimit: 400_000, inputLimit: 272_000, turns: [{ context: 250_000, output: 0, cacheRead: 0 }] }), 'free'), 0);
});

test('without automatic compaction, the room goes up to the input limit and nothing is near', () => {
  const { compaction } = okReport({
    catalogLimit: 400_000,
    inputLimit: 272_000,
    turns: [{ context: 271_000, output: 5_000, cacheRead: 0 }],
    compaction: { rule: { share: 0.1, min: 0 }, auto: false },
  });
  assert.equal(compaction.threshold, 272_000);
  assert.equal(compaction.near, false);
});

test('compaction is near once a call like the last ones would reach the threshold', () => {
  const near = (contexts: number[]) => okReport({ catalogLimit: 100_000, turns: contexts.map((context) => ({ context, output: 100, cacheRead: 0 })) }).compaction.near;
  assert.equal(near([60_000, 70_000, 79_000]), false);
  assert.equal(near([61_000, 71_000, 81_000]), true);
});

test("the host's window comes first, and a server that disagrees makes it an estimate", () => {
  const host = { model: null, limit: 400_000 };
  const agreed = okReport({ catalogLimit: 400_000, inputLimit: 272_000 }, host);
  assert.deepEqual([agreed.limit, agreed.limitEstimated, agreed.compactionEstimated], [400_000, false, false]);
  const disagreed = okReport({ catalogLimit: 628_000, inputLimit: 500_000 }, host);
  assert.deepEqual([disagreed.limit, disagreed.limitEstimated, disagreed.compactionEstimated], [400_000, true, true]);
  const alone = okReport({ catalogLimit: null, limitSource: null }, host);
  assert.deepEqual([alone.limit, alone.limitEstimated, alone.compactionEstimated], [400_000, false, true]);
});

test('an input limit the server may still change leaves the confirmed window alone', () => {
  const report = okReport({ catalogLimit: 400_000, inputLimit: 272_000, limitPending: true }, { model: null, limit: 400_000 });
  assert.deepEqual([report.limitEstimated, report.compactionEstimated], [false, true]);
});

test('limits the server may still change, or that ignore the config, are estimated', () => {
  assert.equal(okReport({ catalogLimit: 400_000, limitPending: true }).limitEstimated, true);
  assert.equal(okReport({ catalogLimit: 400_000, limitSource: 'cache' }).limitEstimated, true);
});

test('sizes follow the model, and the categories still add up to the total', () => {
  const session = {
    catalogLimit: 200_000,
    turns: [{ context: 50_000, output: 0, cacheRead: 0 }],
    firstCallMessages: { chars: 100_000, images: 0 },
    toolCalls: [{ tool: 'read', input: { path: '/a.ts' }, output: { chars: 20_000, images: 0 } }],
  };
  for (const [model, tokens] of [['cliproxy-claude/claude-opus-5-6', 8_000], ['openai/gpt-6.3-astra', 5_000]] as const) {
    const report = okReport({ ...session, model });
    assert.equal(tokensOf(report, 'tools'), tokens);
    assert.deepEqual(report.contributors[0], { label: 'read', detail: '/a.ts', category: 'tools', tokens });
    const filled = report.categories.filter(({ id }) => id !== 'free').reduce((sum, category) => sum + category.tokens, 0);
    assert.equal(filled, report.total);
  }
});

test('the cache of a Claude model lasts an hour in OpenCode unless the source says otherwise', () => {
  const ttl = (overrides: Partial<SessionUsage>) => {
    const { ttlMs, ttlKnown } = okReport(overrides).cache;
    return [ttlMs / 60_000, ttlKnown];
  };
  assert.deepEqual(ttl({ model: 'cliproxy-claude/claude-opus-5-6' }), [60, false]);
  assert.deepEqual(ttl({ model: 'openai/gpt-6.3-astra' }), [5, false]);
  assert.deepEqual(ttl({ source: 'claude-code', model: 'claude-opus-5-6', cacheTtlMs: 5 * 60_000 }), [5, true]);
});

test('unused lists what no call named, and never the text no call can name', () => {
  const used = emptyUsedNames();
  recordCall(used, 'skill', { id: 'redmine' });
  recordCall(used, 'execute', { code: 'return 1' }, ['acme-crm_io.flows_get']);
  recordCall(used, 'execute', { code: 'await tools["exa-ai"].search({}); await tools.slack.read()' });
  recordCall(used, 'graylog_fetch', {});
  // Mentioned, never called: the record of a finished script says so, even when it is empty.
  recordCall(used, 'execute', { code: 'if (tools["acme-docs"]) return search({})' }, ['search']);
  recordCall(used, 'execute', { code: 'return typeof tools.storyblok' }, []);
  recordCall(used, 'openchamber_render', {});
  const item = (key: string) => ({ label: key, key, chars: 400 });
  const { unused } = okReport({ used }, NO_HOST, [
    { id: 'skills', items: [item('redmine'), item('pdf')] },
    { id: 'mcp', items: ['acme-crm.io', 'exa-ai', 'slack', 'graylog', 'storyblok', 'acme-docs'].map(item) },
    { id: 'codemode', items: [{ ...item('introduction'), fixed: true }, item('acme-crm_io'), item('browse'), { ...item('openchamber'), single: true }] },
  ]);
  assert.deepEqual(unused.map(({ label }) => label), ['pdf', 'storyblok', 'acme-docs', 'browse', 'openchamber']);
});

test('estimates above what was measured shrink together and hide nothing', () => {
  const part = (id: 'skills' | 'environment', chars: number): PromptPart => ({ id, items: [{ label: id, key: id, chars }] });
  const report = okReport(
    {
      model: 'cliproxy-claude/claude-opus-5-6',
      turns: [{ context: 10_000, output: 0, cacheRead: 0 }, { context: 50_000, output: 0, cacheRead: 0 }],
      // 60,000 tokens of text and images for tools, 20,000 for messages, in 40,000 measured.
      toolCalls: [
        { tool: 'read', input: {}, output: { chars: 75_000, images: 0 } },
        { tool: 'browse', input: {}, output: { chars: 0, images: 20 } },
      ],
      messageChars: { user: 50_000, notices: 0, text: 0, reasoning: 0, toolCalls: 0 },
    },
    NO_HOST,
    [part('skills', 45_000), part('environment', 5_000)],
  );
  assert.deepEqual(['skills', 'environment', 'tools', 'messages'].map((id) => tokensOf(report, id)), [9_000, 1_000, 30_000, 10_000]);
  assert.deepEqual(report.contributors.slice(0, 2).map(({ tokens }) => tokens), [15_000, 15_000]);
});
