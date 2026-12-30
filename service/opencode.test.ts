import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { readStoredSession } from './opencode.ts';

const SESSION = 'ses_test';

/** `parts` go to `session_part`, as OpenCode stores the content of a message now. */
type Row = { id?: string; type: string; data: object; parts?: { type: string }[] };

function currentDatabase(rows: Row[]): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
           CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, data TEXT);
           CREATE TABLE session_v2 (id TEXT, directory TEXT);`);
  for (const [seq, { id = `msg_${seq}`, type, data, parts = [] }] of rows.entries()) {
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(id, SESSION, type, seq, JSON.stringify(data));
    for (const [ordinal, part] of parts.entries()) {
      db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?)').run(id, SESSION, ordinal, part.type, JSON.stringify(part));
    }
  }
  return db;
}

const tool = (name: string, input: object, output: string, metadata = {}) => ({
  type: 'tool',
  name,
  state: { status: 'completed', input, content: [{ type: 'text', text: output }], metadata },
});
const user = (text: string, extra = {}): Row => ({ type: 'user', data: { text, ...extra } });
const reply = (input: number, parts: { type: string }[] = [], id?: string): Row => ({
  ...(id ? { id } : {}),
  type: 'assistant',
  data: { model: { id: 'claude-opus-5-6', providerID: 'cliproxy-claude' }, tokens: { input, output: 10 }, content: [] },
  parts,
});

test('tool outputs are read from the parts and from inline content', () => {
  const inline = { ...reply(1_000), data: { ...reply(1_000).data, content: [tool('read', { path: '/a.ts' }, 'x'.repeat(300))] } };
  const session = readStoredSession(currentDatabase([user('hi'), inline, reply(2_000, [tool('shell', { command: 'ls' }, 'y'.repeat(500))]), reply(3_000)]), SESSION)!;
  assert.deepEqual(session.toolCalls, [
    { tool: 'read', input: { path: '/a.ts' }, output: { chars: 300, images: 0 } },
    { tool: 'shell', input: { command: 'ls' }, output: { chars: 500, images: 0 } },
  ]);
});

test('what followed the last measured call is not part of its total', () => {
  const session = readStoredSession(currentDatabase([user('hi'), reply(1_000, [tool('shell', { command: 'ls' }, 'y'.repeat(500))]), user('and then?')]), SESSION)!;
  assert.deepEqual(session.toolCalls, []);
  assert.equal(session.messageChars.user, 2);
  assert.ok(session.used.tools.has('shell'));
});

test('a compaction leaves its summary and a shortened end, but what was used stays used', () => {
  const session = readStoredSession(
    currentDatabase([
      user('go', { skills: [{ id: 'team:review', name: 'review', text: 'skill text' }] }),
      reply(1_000, [tool('skill', { id: 'redmine' }, 'x'.repeat(9_000))]),
      reply(2_000, [{ type: 'reasoning', text: 'hmm' } as { type: string }, tool('execute', { code: 'run()' }, 'y'.repeat(9_000), { toolCalls: [{ tool: 'slack.read' }] })], 'msg_kept'),
      { type: 'compaction', data: { status: 'completed', summary: 'summary', metadata: { keepID: 'msg_kept' } } },
      reply(500),
    ]),
    SESSION,
  )!;
  assert.deepEqual(session.toolCalls, [{ tool: 'execute', input: { code: 'run()' }, reached: [{ tool: 'slack.read', input: {} }], output: { chars: 1_250, images: 0 } }]);
  assert.equal(session.messageChars.text, 'summary'.length);
  assert.equal(session.messageChars.reasoning, 0);
  assert.equal(session.compactedSinceLastTurn, false);
  assert.deepEqual([...session.used.skills], ['team:review', 'review', 'redmine']);
  assert.deepEqual([...session.used.namespaces], ['slack']);
});

test('the total is out of date from a completed compaction to the next reply', () => {
  const compacted = (status: string) =>
    readStoredSession(currentDatabase([user('go'), reply(1_000), { type: 'compaction', data: { status } }]), SESSION)!.compactedSinceLastTurn;
  assert.equal(compacted('completed'), true);
  assert.equal(compacted('running'), false);
});

test('the first call counts everything sent before it', () => {
  const files = [
    { mime: 'text/plain', data: Buffer.from('z'.repeat(300)).toString('base64') },
    { mime: 'image/png', data: 'AAAA' },
  ];
  const session = readStoredSession(
    currentDatabase([user('hello', { skills: [{ id: 'a', text: 'b'.repeat(100) }], files }), { type: 'synthetic', data: { text: 'c'.repeat(50) } }, reply(1_000)]),
    SESSION,
  )!;
  assert.deepEqual(session.firstCallMessages, { chars: 5 + 100 + 300 + 50, images: 1 });
});

test('a session without messages is unknown, with or without the tables of older versions', () => {
  assert.equal(readStoredSession(currentDatabase([]), SESSION), null);
});

test('older storage drops pruned outputs and still knows what they used', () => {
  const db = currentDatabase([]);
  db.exec(`CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
           CREATE TABLE part (message_id TEXT, session_id TEXT, data TEXT);`);
  const addMessage = db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)');
  const addPart = db.prepare('INSERT INTO part VALUES (?, ?, ?)');
  addMessage.run('m1', SESSION, 1, JSON.stringify({ role: 'user' }));
  addPart.run('m1', SESSION, JSON.stringify({ type: 'text', text: 'hello' }));
  addMessage.run('m2', SESSION, 2, JSON.stringify({ role: 'assistant', modelID: 'm', providerID: 'p', tokens: { input: 100, output: 5 } }));
  addPart.run('m2', SESSION, JSON.stringify({ type: 'tool', tool: 'skill', state: { input: { name: 'pdf' }, output: 'long', time: { compacted: 3 } } }));
  addPart.run('m2', SESSION, JSON.stringify({ type: 'tool', tool: 'read', state: { input: { filePath: '/a' }, output: 'text', time: {} } }));
  const session = readStoredSession(db, SESSION)!;
  assert.deepEqual(session.toolCalls, [{ tool: 'read', input: { filePath: '/a' }, output: { chars: 4, images: 0 } }]);
  assert.deepEqual([...session.used.skills], ['pdf']);
  assert.deepEqual(session.firstCallMessages, { chars: 5, images: 0 });
});
