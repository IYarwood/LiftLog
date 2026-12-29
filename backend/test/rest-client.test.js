// Rest timer on the client (frontend/js/rest.js): where a rest's length comes
// from, the countdown / overtime math from stored timestamps (so it survives
// a locked phone), ±15 and presets, the beep rule, screen-reader
// announcements, the plan editor's rest box, and storage.
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const planValidation = require('../src/validation/plan');

const load = () => import(pathToFileURL(path.resolve(__dirname, '../../frontend/js/rest.js')).href);

// A Storage stand-in (Map-backed); `broken` throws like a blocked localStorage.
function memStorage(broken = false) {
  const m = new Map();
  const guard = () => {
    if (broken) throw new Error('blocked');
  };
  return {
    getItem: (k) => {
      guard();
      return m.has(k) ? m.get(k) : null;
    },
    setItem: (k, v) => {
      guard();
      m.set(k, String(v));
    },
    removeItem: (k) => {
      guard();
      m.delete(k);
    },
    _m: m,
  };
}

test('limits match the server (validation/plan.js)', async () => {
  const r = await load();
  assert.deepStrictEqual(r.REST_LIMITS, [planValidation.MIN_REST, planValidation.MAX_REST]);
  assert.strictEqual(r.DEFAULT_REST, 90);
  assert.deepStrictEqual(r.PRESETS, [60, 90, 120, 180]);
});

test('rest length: plan, else remembered, else 1:30 (names ignore case)', async () => {
  const { restFor } = await load();
  assert.strictEqual(restFor('Bench Press'), 90);
  assert.strictEqual(restFor('Bench Press', { byExercise: { 'bench press': 120 } }), 120);
  assert.strictEqual(
    restFor('bench press', { planRests: { 'bench press': 180 }, byExercise: { 'bench press': 120 } }),
    180,
  );
  assert.strictEqual(restFor('Squat', { planRests: { 'bench press': 180 }, byExercise: { 'bench press': 120 } }), 90);
  // junk in storage is ignored
  assert.strictEqual(restFor('Squat', { planRests: { squat: 'x' }, byExercise: { squat: 99999 } }), 90);
});

test('countdown is computed from the stored end time (locked phone, background tab)', async () => {
  const { newRest, restView } = await load();
  const t0 = 1_000_000;
  const r = newRest({ sessionId: 's', exId: 'e', name: 'Bench Press', setId: 'x' }, 120, t0);
  assert.deepStrictEqual(
    { ...restView(r, t0) },
    { over: false, secs: 120, total: 120, text: '2:00', totalText: '2:00', frac: 1 },
  );
  const v = restView(r, t0 + 36_000);
  assert.strictEqual(v.text, '1:24');
  assert.ok(Math.abs(v.frac - 0.7) < 1e-9);
  assert.strictEqual(restView(r, t0 + 119_200).text, '0:01', 'shows the second it is in');
  // 10 minutes later (the phone was locked the whole time): the true overtime
  const late = restView(r, t0 + 600_000);
  assert.deepStrictEqual([late.over, late.text, late.frac], [true, '+8:00', 0]);
});

test('overtime counts up from +0:00 with no limit', async () => {
  const { newRest, restView } = await load();
  const r = newRest({ sessionId: 's', exId: 'e', name: 'n', setId: 'x' }, 60, 0);
  assert.strictEqual(restView(r, 60_000).text, '+0:00');
  assert.strictEqual(restView(r, 72_400).text, '+0:12');
  assert.strictEqual(restView(r, 60_000 + 3 * 3600_000).text, '+180:00');
  assert.strictEqual(restView(r, 72_400).totalText, '1:00');
});

test('−15 / +15 change only the current rest', async () => {
  const { newRest, adjustRest, restView } = await load();
  const r = newRest({ sessionId: 's', exId: 'e', name: 'n', setId: 'x' }, 90, 0);
  const plus = adjustRest(r, 15, 10_000);
  assert.strictEqual(restView(plus, 10_000).text, '1:35');
  assert.strictEqual(restView(plus, 10_000).totalText, '1:45');
  const minus = adjustRest(r, -15, 10_000);
  assert.strictEqual(restView(minus, 10_000).text, '1:05');
  // −15 with 5 s left ends the rest now, never in the past
  const end = adjustRest(r, -15, 85_000);
  assert.strictEqual(end.endsAt, 85_000);
  assert.strictEqual(restView(end, 85_000).text, '+0:00');
  // +15 in overtime: a fresh 15 s from now
  const again = adjustRest({ ...r, beeped: true }, 15, 200_000);
  assert.strictEqual(restView(again, 200_000).text, '0:15');
  assert.strictEqual(again.beeped, false, 'it may beep again at the new zero');
  assert.strictEqual(r.endsAt, 90_000, 'the original is not mutated');
});

test('a preset sets this rest from when it started, and is remembered for the exercise', async () => {
  const { newRest, presetRest, restView, rememberRest, loadPrefs } = await load();
  const r = newRest({ sessionId: 's', exId: 'e', name: 'Bench Press', setId: 'x' }, 90, 0);
  const p = presetRest(r, 120, 36_000);
  assert.strictEqual(restView(p, 36_000).text, '1:24');
  assert.strictEqual(restView(p, 36_000).totalText, '2:00');
  const prefs = rememberRest(loadPrefs(null), 'Bench Press', 120);
  assert.deepStrictEqual(prefs.byExercise, { 'bench press': 120 });
  assert.deepStrictEqual(
    rememberRest(prefs, 'Squat', 5000).byExercise,
    { 'bench press': 120 },
    'out of limits: ignored',
  );
});

test('beep only when zero is reached with the app in front', async () => {
  const { newRest, beepDue } = await load();
  const r = newRest({ sessionId: 's', exId: 'e', name: 'n', setId: 'x' }, 60, 0);
  assert.strictEqual(beepDue(r, 59_999), false);
  assert.strictEqual(beepDue(r, 60_000), true);
  assert.strictEqual(beepDue(r, 62_000), true);
  assert.strictEqual(beepDue(r, 64_000), false, 'came back from the lock screen late: no beep');
  assert.strictEqual(beepDue({ ...r, beeped: true }, 60_500), false, 'once');
});

test('screen reader: a few announcements, never every second', async () => {
  const { newRest, signedLeft, restAnnouncement } = await load();
  const r = newRest({ sessionId: 's', exId: 'e', name: 'n', setId: 'x' }, 120, 0);
  const said = [];
  let prev = null;
  for (let t = 0; t <= 200_000; t += 250) {
    const now = signedLeft(r, t);
    const m = restAnnouncement(prev, now, 120, 'Next: Bench Press, set 3.');
    prev = now;
    if (m) said.push([t / 1000, m]);
  }
  assert.deepStrictEqual(said, [
    [60, '1 minute left.'],
    [110, '10 seconds left.'],
    [120, 'Rest over. Next: Bench Press, set 3.'],
    [180, '1 minute over.'],
  ]);
  // a 1:00 rest doesn't say "1 minute left" at its very start
  assert.strictEqual(restAnnouncement(61, 60, 60), null);
  // time added (+15) says nothing
  assert.strictEqual(restAnnouncement(20, 35, 120), null);
});

test('accessible name rounds to 15 s; spoken times read naturally', async () => {
  const { spokenSecs, restLabel, newRest, restView } = await load();
  assert.strictEqual(spokenSecs(84), '1 minute 24 seconds');
  assert.strictEqual(spokenSecs(60), '1 minute');
  assert.strictEqual(spokenSecs(1), '1 second');
  assert.strictEqual(spokenSecs(0), '0 seconds');
  const r = newRest({ sessionId: 's', exId: 'e', name: 'n', setId: 'x' }, 120, 0);
  assert.strictEqual(restLabel(restView(r, 36_000)), 'Rest, about 1 minute 30 seconds left');
  assert.strictEqual(restLabel(restView(r, 37_000)), restLabel(restView(r, 44_000)), 'same name for a 15 s stretch');
  assert.strictEqual(restLabel(restView(r, 130_000)), 'Rest over by less than a minute');
  assert.strictEqual(restLabel(restView(r, 250_000)), 'Rest over by 2 minutes');
});

test("plan editor's rest box: m:ss or seconds, 0:05–10:00, blank = not set", async () => {
  const { parseRest, restError, fmtRest } = await load();
  assert.strictEqual(parseRest(''), null);
  assert.strictEqual(parseRest('  '), null);
  assert.strictEqual(parseRest('1:30'), 90);
  assert.strictEqual(parseRest('90'), 90);
  assert.strictEqual(parseRest('0:90'), 90, 'the TIME-style box shows 0:90 while typing');
  assert.strictEqual(parseRest('10:00'), 600);
  assert.strictEqual(parseRest('0:05'), 5);
  for (const bad of ['0:04', '4', '10:01', '601', 'abc', '1:3', '1:30:00', '-5']) {
    assert.ok(Number.isNaN(parseRest(bad)), bad);
    assert.ok(restError(bad), bad);
  }
  assert.strictEqual(restError(''), '');
  assert.strictEqual(fmtRest(90), '1:30');
  assert.strictEqual(fmtRest(5), '0:05');
  assert.strictEqual(fmtRest(600), '10:00');
});

test('storage: rest, prefs (sound + auto on by default) and plan rests; blocked storage is harmless', async () => {
  const r = await load();
  const st = memStorage();
  assert.strictEqual(r.loadRest(st), null);
  const rest = r.newRest({ sessionId: 's1', exId: 'e', name: 'Bench Press', setId: 'x' }, 90, 1000);
  r.saveRest(st, rest);
  assert.deepStrictEqual(r.loadRest(st), rest);
  r.clearRest(st);
  assert.strictEqual(r.loadRest(st), null);
  st.setItem('liftlog.rest', '{bad json');
  assert.strictEqual(r.loadRest(st), null);
  st.setItem('liftlog.rest', JSON.stringify({ sessionId: 's1', setId: 'x' }));
  assert.strictEqual(r.loadRest(st), null, 'missing fields');

  assert.deepStrictEqual(r.loadPrefs(st), { sound: true, auto: true, byExercise: {} });
  r.savePrefs(st, { sound: false, auto: false, byExercise: { squat: 180, junk: 'x' } });
  assert.deepStrictEqual(r.loadPrefs(st), { sound: false, auto: false, byExercise: { squat: 180 } });

  // plan rests belong to one workout
  const plan = { exercises: [{ name: 'Bench Press', rest: 120 }, { name: 'Squat' }, { name: 'Dips', rest: 9999 }] };
  assert.deepStrictEqual(r.planRestsOf(plan), { 'bench press': 120 });
  assert.deepStrictEqual(r.planRestsOf(undefined), {});
  r.savePlanRests(st, 's1', r.planRestsOf(plan));
  assert.deepStrictEqual(r.loadPlanRests(st, 's1'), { 'bench press': 120 });
  assert.strictEqual(r.loadPlanRests(st, 's2'), null, 'another workout');
  r.savePlanRests(st, 's3', {});
  assert.strictEqual(st.getItem('liftlog.restPlan'), null, 'a plan without rests clears it');

  // the keys are frozen once shipped
  r.clearRest(st);
  assert.deepStrictEqual([...st._m.keys()].sort(), ['liftlog.restPrefs']);
  r.saveRest(st, rest);
  r.savePlanRests(st, 's1', { a: 60 });
  assert.deepStrictEqual([...st._m.keys()].sort(), ['liftlog.rest', 'liftlog.restPlan', 'liftlog.restPrefs']);

  const blocked = memStorage(true);
  assert.doesNotThrow(() => {
    r.saveRest(blocked, rest);
    r.clearRest(blocked);
    r.savePrefs(blocked, {});
    r.savePlanRests(blocked, 's', { a: 60 });
  });
  assert.strictEqual(r.loadRest(blocked), null);
  assert.deepStrictEqual(r.loadPrefs(blocked), { sound: true, auto: true, byExercise: {} });
  assert.strictEqual(r.loadPlanRests(null, 's'), null);
});

// A fake navigator.wakeLock: request() resolves when the test says so.
function fakeNav() {
  const requests = [];
  const nav = {
    wakeLock: {
      request: () =>
        new Promise((resolve) => {
          const lock = {
            released: false,
            listeners: [],
            release() {
              this.released = true;
              return Promise.resolve();
            },
            addEventListener(_, f) {
              this.listeners.push(f);
            },
          };
          requests.push({ lock, grant: () => resolve(lock) });
        }),
    },
  };
  return { nav, requests };
}

test('wake lock: two keep() calls in one tick make ONE request (no orphaned lock)', async () => {
  const { createWakeLock } = await load();
  const { nav, requests } = fakeNav();
  const w = createWakeLock({ nav, isVisible: () => true, want: () => true });
  const a = w.keep(),
    b = w.keep();
  assert.strictEqual(requests.length, 1, 'one request in flight');
  requests[0].grant();
  await Promise.all([a, b]);
  assert.ok(w.held());
  w.keep();
  assert.strictEqual(requests.length, 1, 'already held: no new request');
  w.release();
  assert.ok(requests[0].lock.released, 'the one lock is the one let go');
  assert.ok(!w.held());
});

test('wake lock: released while the request is out -> handed straight back', async () => {
  const { createWakeLock } = await load();
  const { nav, requests } = fakeNav();
  let want = true;
  const w = createWakeLock({ nav, isVisible: () => true, want: () => want });
  const p = w.keep();
  want = false; // the rest was skipped meanwhile
  w.release();
  requests[0].grant();
  await p;
  assert.ok(requests[0].lock.released);
  assert.ok(!w.held());
  // the system taking the lock away (page hidden) forgets it; keep() asks again
  want = true;
  const q = w.keep();
  requests[1].grant();
  await q;
  assert.ok(w.held());
  requests[1].lock.listeners.forEach((f) => f());
  assert.ok(!w.held());
  w.keep();
  assert.strictEqual(requests.length, 3);
});

test('wake lock: no support, hidden page, or a refusal does nothing', async () => {
  const { createWakeLock } = await load();
  await createWakeLock({ nav: {}, isVisible: () => true, want: () => true }).keep();
  const { nav, requests } = fakeNav();
  const hidden = createWakeLock({ nav, isVisible: () => false, want: () => true });
  await hidden.keep();
  assert.strictEqual(requests.length, 0);
  const refusing = createWakeLock({
    nav: { wakeLock: { request: () => Promise.reject(new Error('NotAllowed')) } },
    isVisible: () => true,
    want: () => true,
  });
  await refusing.keep();
  assert.ok(!refusing.held());
});

test('restKey trims and lower-cases like the stored keys', async () => {
  const { restKey, restFor, rememberRest, loadPrefs } = await load();
  assert.strictEqual(restKey('  Bench Press '), 'bench press');
  const prefs = rememberRest(loadPrefs(null), ' Bench Press ', 120);
  assert.strictEqual(restFor('bench press', { byExercise: prefs.byExercise }), 120);
});
