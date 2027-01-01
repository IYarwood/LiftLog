// Tests for the frontend's assign helpers (frontend/js/assign.js): the words
// the plan screens show for assignees, and Home's merged "planned" list.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/assign.js')).href);
const time = () => '7:40 PM';

test('statusText: each status, and "removed it"', async () => {
  const { statusText } = await load();
  assert.strictEqual(statusText({ status: 'not_started' }, time), 'not started');
  assert.strictEqual(statusText({ status: 'in_progress' }, time), 'in progress');
  assert.strictEqual(statusText({ status: 'done', doneAt: '2027-01-01T00:40:00Z' }, time), 'done 7:40 PM');
  assert.strictEqual(statusText({ status: 'not_started', removed: true }, time), 'removed it');
  // Done wins over removed: they did it, then took it off their list.
  assert.strictEqual(statusText({ status: 'done', doneAt: 'x', removed: true }, time), 'done 7:40 PM');
});

test('whoFor: only you / one person / several', async () => {
  const { whoFor } = await load();
  assert.strictEqual(whoFor([]), 'Only you');
  assert.strictEqual(whoFor(undefined), 'Only you');
  assert.strictEqual(whoFor([{ username: 'flagpost' }]), 'You and @flagpost');
  assert.strictEqual(whoFor([{ username: 'a' }, { username: 'b' }, { username: 'c' }]), 'You and 3 people');
});

test('withLine: the owner card footer', async () => {
  const { withLine } = await load();
  assert.strictEqual(withLine([], time), null);
  assert.deepStrictEqual(withLine([{ username: 'flagpost', status: 'done', doneAt: 'x' }], time), {
    who: '@flagpost',
    status: 'done 7:40 PM',
    done: true,
  });
  assert.deepStrictEqual(
    withLine(
      [
        { username: 'a', status: 'done', doneAt: 'x' },
        { username: 'b', status: 'not_started' },
      ],
      time,
    ),
    { who: '@a, @b', status: '1 of 2 done', done: false },
  );
  assert.strictEqual(
    withLine(
      [{ username: 'a' }, { username: 'b' }, { username: 'c' }].map((x) => ({ ...x, status: 'done' })),
      time,
    ).who,
    '@a +2',
  );
});

test('homePlanned: mine and assigned by date, no routines, no done or past', async () => {
  const { homePlanned } = await load();
  const today = '2027-01-05';
  const mine = [
    { id: 1, kind: 'plan', plannedFor: '2027-01-07' },
    { id: 2, kind: 'plan', plannedFor: '2027-01-05', done: true },
    { id: 3, kind: 'plan', plannedFor: '2027-01-04' },
    { id: 4, kind: 'plan', plannedFor: '2027-01-06' },
  ];
  const assigned = [
    { id: 10, kind: 'plan', plannedFor: '2027-01-06', from: 'x' },
    { id: 11, kind: 'routine', plannedFor: null, from: 'x' },
    { id: 12, kind: 'plan', plannedFor: '2027-01-05', from: 'x' },
    { id: 13, kind: 'plan', plannedFor: '2027-01-01', from: 'x' },
  ];
  assert.deepStrictEqual(
    homePlanned(mine, assigned, today, 10).map((p) => p.id),
    [12, 4, 10, 1],
  );
  assert.deepStrictEqual(
    homePlanned(mine, assigned, today).map((p) => p.id),
    [12, 4, 10],
  );
});

test('pickable and nextAssignees', async () => {
  const { pickable, nextAssignees } = await load();
  const friends = [
    { username: 'alex_lifts', assigned: false },
    { username: 'emma', assigned: false },
    { username: 'flagpost', assigned: true },
  ];
  assert.deepStrictEqual(
    pickable(friends).map((f) => f.username),
    ['alex_lifts', 'emma'],
  );
  assert.deepStrictEqual(
    pickable(friends, '@EM').map((f) => f.username),
    ['emma'],
  );
  const cur = [{ username: 'flagpost' }];
  assert.deepStrictEqual(nextAssignees(cur, 'emma', true), ['flagpost', 'emma']);
  assert.deepStrictEqual(nextAssignees(cur, 'flagpost', false), []);
  assert.deepStrictEqual(nextAssignees(cur, 'flagpost', true), ['flagpost']);
});
