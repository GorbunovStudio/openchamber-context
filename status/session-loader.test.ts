import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

import type { ContextReport } from '../service/breakdown.ts';
import { createSessionLoader } from './session-loader.ts';
import type { View } from './session-loader.ts';

const ok = (limitPending = false) => ({ status: 'ok', limitPending }) as ContextReport;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Requests stay open until the test answers them. */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const views: View['kind'][] = [];
  const answers: ((report: ContextReport | Error) => void)[] = [];
  const loader = createSessionLoader(
    () => new Promise((resolve, reject) => answers.push((report) => (report instanceof Error ? reject(report) : resolve(report)))),
    (view) => views.push(view.kind),
  );
  return { loader, views, answers };
}

test('loads again when the measured context changes during a run', (t) => {
  const { loader, answers } = setup(t);
  const session = { id: 'a', busy: true };
  loader.update({ ...session, context: { tokens: 100, limit: 1_000 } });
  loader.update({ ...session, context: { tokens: 100, limit: 1_000 } });
  assert.equal(answers.length, 1);
  loader.update({ ...session, context: null });
  loader.update({ ...session, context: { tokens: 40, limit: 1_000 } });
  assert.equal(answers.length, 3);
});

test('an older host still loads when a turn ends', (t) => {
  const { loader, answers } = setup(t);
  loader.update({ id: 'a', busy: true });
  loader.update({ id: 'a', busy: false });
  assert.equal(answers.length, 2);
});

for (const [outcome, answer] of [['answer', ok()], ['failure', new Error('down')]] as const) {
  test(`a late ${outcome} does not show once the session is closed`, async (t) => {
    const { loader, views, answers } = setup(t);
    loader.update({ id: 'a', busy: false });
    loader.update(null);
    answers[0]!(answer);
    await flush();
    assert.deepEqual(views, ['loading', 'no-session']);
  });
}

test('asks again while the limits are pending, and stops when they settle', async (t) => {
  const { loader, views, answers } = setup(t);
  loader.update({ id: 'a', busy: false });
  answers[0]!(ok(true));
  await flush();
  t.mock.timers.tick(1_500);
  assert.equal(answers.length, 2);
  answers[1]!(ok());
  await flush();
  t.mock.timers.tick(60_000);
  assert.equal(answers.length, 2);
  assert.deepEqual(views, ['loading', 'report', 'report']);
});

test('closing the session cancels the pending refresh', async (t) => {
  const { loader, answers } = setup(t);
  loader.update({ id: 'a', busy: false });
  answers[0]!(ok(true));
  await flush();
  loader.update(null);
  t.mock.timers.tick(60_000);
  assert.equal(answers.length, 1);
});
