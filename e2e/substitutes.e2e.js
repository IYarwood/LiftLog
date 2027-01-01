// Plan substitutes e2e (migrations/2027-01-01-plan-substitutes.sql), against
// the same local server as liftlog.e2e.js (server.js: backend/.env, *_test DB):
//   - plan editor: "⇄ add substitute" opens ADD SUBSTITUTE · for X; cardio is
//     greyed out for a strength exercise; a same-kind sub takes an optional
//     weight, a timed one asks for its own time ("counts time, not reps");
//   - the plan card's "or …" line;
//   - live: "plan subs: …" and a count on ⇄ swap; the swap sheet lists the
//     plan's subs first with their targets; after the swap the saved set
//     stays, the new card says "instead of X" with the sub's weight as the
//     target, and "swap back" brings the planned exercise and its targets back;
//   - history: "sub for X, from <plan>".
// Own users ("zze2s_") and library rows ("Zze2s "), cleaned up afterwards.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const PASSWORD = 'e2e-password-1';
const PROJECTS = [
  { name: 'webkit-375', browser: webkit, device: devices['iPhone SE'], user: 'zze2s_wk375' },
  {
    name: 'chromium-iphone13',
    browser: chromium,
    device: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    user: 'zze2s_cr13',
  },
].filter((p) => !process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT);

const BENCH = 'Zze2s Bench';
const DB = 'Zze2s Dumbbell Press';
const PLANK = 'Zze2s Plank Hold';
const BIKE = 'Zze2s Bike';
const SIDE = 'Zze2s Side Plank';
const CRUNCH = 'Zze2s Crunch';

let srv;
async function cleanup() {
  await srv.pool.query("DELETE FROM users WHERE username LIKE 'zze2s\\_%'");
  await srv.pool.query("DELETE FROM exercises WHERE name LIKE 'Zze2s %'");
}
before(async () => {
  srv = await start();
  await cleanup();
  const hash = backendRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const p of PROJECTS)
    await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2)', [p.user, hash]);
  await srv.pool.query(
    `INSERT INTO exercises (name, tracks, muscle_group) VALUES
       ($1, 'reps_weight', 'chest'), ($2, 'reps_weight', 'chest'), ($3, 'time', 'chest'), ($4, 'cardio', 'cardio'),
       ($5, 'time', 'core'), ($6, 'reps_weight', 'core')`,
    [BENCH, DB, PLANK, BIKE, SIDE, CRUNCH],
  );
});
after(async () => {
  if (!srv) return;
  await cleanup();
  await srv.close();
  await srv.pool.end();
});

for (const project of PROJECTS) {
  describe(project.name, () => {
    let browser, page, routineId;
    const errors = [];
    const api = (method, url, body) =>
      page.evaluate(
        async ([method, url, body]) => {
          const r = await fetch('/api' + url, {
            method,
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + localStorage.getItem('liftlog_token'),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          return { status: r.status, body: await r.json().catch(() => null) };
        },
        [method, url, body],
      );
    const press = (sel) => (project.browser === chromium ? page.click(sel) : page.tap(sel));
    const card = (name) =>
      page.locator('#exercises-list .ex-card', { has: page.locator('.disp-md', { hasText: name }) });
    // Pick a name in the open sheet: search for it, then tap its row.
    async function pick(name, rowSel = '.ex-pick-btn') {
      await page.fill('#ex-filter', name);
      await page.locator(`#ex-list ${rowSel}[data-name="${name}"]`).first().click();
    }

    before(async () => {
      browser = await project.browser.launch();
      const ctx = await browser.newContext({ ...project.device, timezoneId: 'America/New_York', locale: 'en-US' });
      page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => d.accept()); // "Keep your 1 saved set on … and move the rest?"
      await page.goto(`${srv.url}/login.html`);
      await page.fill('#username', project.user);
      await page.fill('#password', PASSWORD);
      await page.click('.login-btn');
      await page.waitForSelector('#view-home.active');
      const r = await api('POST', '/plans', {
        kind: 'routine',
        name: `Push ${project.name}`,
        exercises: [{ name: BENCH, sets: 3, reps: 6, weight: 185 }],
      });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      routineId = r.body.id;
      await page.reload();
      await page.waitForSelector('#view-home.active');
    });
    after(async () => {
      if (browser) await browser.close();
    });

    test('plan editor: add a same-kind and a timed substitute; cardio greyed out', async () => {
      await page.evaluate((id) => {
        openPlans('routine');
        editPlan(id);
      }, routineId);
      await page.waitForSelector('#pe-list .pe-card');
      await press('#pe-card-0 .link-btn.sb');
      await page.waitForSelector('#overlay.open');
      assert.strictEqual((await page.textContent('#overlay-title')).trim(), 'ADD SUBSTITUTE');
      assert.match(await page.textContent('#overlay-sub'), new RegExp(`for ${BENCH}`));
      await page.fill('#ex-filter', 'Zze2s');
      assert.ok(await page.locator(`#ex-list .ex-pick-btn[data-name="${BIKE}"]`).isDisabled(), 'cardio is greyed out');
      assert.ok(await page.locator(`#ex-list .ex-pick-btn[data-name="${BENCH}"]`).isDisabled(), 'itself is greyed out');
      await pick(DB);
      await page.waitForSelector('#pe-sbw-0-0');
      assert.match(await page.textContent('#pe-card-0 .sub-block'), new RegExp(`if ${BENCH} is taken`));
      assert.match(await page.textContent('#pe-card-0 .sub-row'), /3 × 6/);
      assert.strictEqual(await page.inputValue('#pe-sbw-0-0'), '', 'weight blank by default');
      await page.fill('#pe-sbw-0-0', '70');

      await press('#pe-card-0 .link-btn.sb');
      await page.waitForSelector('#overlay.open');
      await pick(PLANK);
      await page.waitForSelector('#pe-sbr-0-1');
      assert.match(await page.textContent('#pe-card-0 .sub-row:nth-of-type(3)'), /counts time, not reps/);
      assert.strictEqual(await page.inputValue('#pe-sbr-0-1'), '0:30', 'the usual default time');
      assert.strictEqual(await page.locator('#pe-sbw-0-1').count(), 0, 'a time-only exercise takes no weight');
      await page.fill('#pe-sbr-0-1', '');
      await page.type('#pe-sbr-0-1', '45');
      // Every tap target in a substitute row is at least 44px tall.
      for (const sel of ['#pe-sbw-0-0', '#pe-card-0 .sub-row .ex-del']) {
        const bb = await page.locator(sel).first().boundingBox();
        assert.ok(bb.height >= 44 || sel.includes('w-input'), `${sel} ${bb.height}px`);
      }
      await page.click('#pe-save');
      await page.waitForSelector('#view-plan-edit:not(.active)', { state: 'attached' });
      const saved = await api('GET', `/plans/${routineId}`);
      assert.deepStrictEqual(saved.body.exercises[0].substitutes, [
        { name: DB, weight: 70 },
        { name: PLANK, duration: 45 },
      ]);
    });

    test('plan card: the quiet "or" line', async () => {
      await page.evaluate(() => openPlans('routine'));
      await page.waitForSelector('.plan-or');
      assert.strictEqual((await page.textContent('.plan-or')).trim(), `or ${DB}, ${PLANK}`);
    });

    test('live: plan subs first in the swap sheet, "instead of", swap back', async () => {
      await page.evaluate((id) => startPlan(id), routineId);
      await page.waitForSelector('#view-workout.active');
      const bench = card(BENCH);
      assert.match(await bench.locator('.ex-alt').textContent(), new RegExp(`plan subs: ${DB}, ${PLANK}`));
      assert.strictEqual((await bench.locator('.ex-swap .cnt').textContent()).trim(), '2');
      // Save set 1, then swap.
      const row1 = bench.locator('.set-row').first();
      await row1.locator('input[data-field=reps]').fill('6');
      await row1.locator('input[data-field=weight]').fill('185');
      await row1.locator('.set-save-btn').click();
      await row1.locator('.set-saved-check').waitFor();
      await bench.locator('.ex-swap').click();
      await page.waitForSelector('#overlay.open');
      const subs = page.locator('#ex-list .sub-pick');
      assert.strictEqual(await subs.count(), 2);
      assert.match(await subs.nth(0).textContent(), /2 sets left, 6 reps @ 70 lb/);
      assert.match(await subs.nth(1).textContent(), /2 sets left, 0:45/);
      assert.match(await page.textContent('#ex-list'), /or anything else/);
      await subs.nth(0).click();
      const sub = card(DB);
      await sub.locator('.ex-alt', { hasText: 'instead of' }).waitFor();
      assert.match(await sub.locator('.ex-alt').textContent(), new RegExp(`instead of ${BENCH}`));
      assert.match(await sub.locator('.ex-target').textContent(), /6 reps @ 70 lb/);
      assert.match(
        await card(BENCH).locator('.ex-alt').textContent(),
        new RegExp(`1 set done, the rest moved to ${DB}`),
      );

      // The bench freed up.
      await sub.locator('.ex-alt .link-btn').click();
      await card(DB).waitFor({ state: 'detached' });
      const live = (await api('GET', '/sessions/active')).body;
      const back = live.exercises[0].sets.map((s) => [s.targetReps, s.targetWeight, !!s.savedAt]);
      assert.deepStrictEqual(back, [
        [6, 185, true],
        [6, 185, false],
        [6, 185, false],
      ]);
      assert.match(await card(BENCH).locator('.ex-alt').textContent(), /plan subs:/);
    });

    test('history: "sub for X, from <plan>"', async () => {
      await card(BENCH).locator('.ex-swap').click();
      await page.waitForSelector('#overlay.open');
      await page.locator(`#ex-list .sub-pick[data-name="${DB}"]`).click();
      const sub = card(DB);
      await sub.locator('.ex-alt', { hasText: 'instead of' }).waitFor();
      const row = sub.locator('.set-row').first();
      await row.locator('input[data-field=reps]').fill('6');
      await row.locator('input[data-field=weight]').fill('70');
      await row.locator('.set-save-btn').click();
      await row.locator('.set-saved-check').waitFor();
      const id = (await api('GET', '/sessions/active')).body.id;
      assert.strictEqual((await api('PATCH', `/sessions/${id}/finish`)).status, 200);
      await page.reload();
      await page.waitForSelector('#view-home.active');
      await page.evaluate((sid) => openDetail(sid), id);
      await page.waitForSelector('.hist-sub');
      assert.strictEqual((await page.textContent('.hist-sub')).trim(), `sub for ${BENCH}, from Push ${project.name}`);
    });

    // The tester's repros: a sub → a second sub of the other kind keeps its target.
    async function startRoutine(body) {
      const a = await api('GET', '/sessions/active');
      if (a.body && a.body.id) await api('DELETE', `/sessions/${a.body.id}?discard=1`);
      const r = await api('POST', '/plans', { kind: 'routine', ...body });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      await page.reload();
      await page.waitForSelector('#view-home.active');
      await page.evaluate((id) => startPlan(id), r.body.id);
      await page.waitForSelector('#view-workout.active');
    }
    // Open the swap sheet on `from`, check the plan sub's line, pick it.
    async function swapVia(from, to, line) {
      await card(from).locator('.ex-swap').click();
      await page.waitForSelector('#overlay.open');
      const row = page.locator(`#ex-list .sub-pick[data-name="${to}"]`);
      assert.match(await row.textContent(), line, `${from} → ${to}`);
      await row.click();
      await card(to).locator('.ex-alt', { hasText: 'instead of' }).waitFor();
    }
    const liveTargets = async () =>
      (await api('GET', '/sessions/active')).body.exercises[0].sets.map((x) => [
        x.targetReps,
        x.targetDuration,
        x.targetWeight,
      ]);

    test('time plan → reps sub → time sub with no own time: keeps the planned 0:30', async () => {
      await startRoutine({
        name: `Core ${project.name}`,
        exercises: [{ name: PLANK, sets: 3, duration: 30, substitutes: [{ name: CRUNCH, reps: 15 }, { name: SIDE }] }],
      });
      await swapVia(PLANK, CRUNCH, /3 sets left, 15 reps/);
      await swapVia(CRUNCH, SIDE, /3 sets left, 0:30/);
      assert.deepStrictEqual(
        await liveTargets(),
        [0, 1, 2].map(() => [null, 30, null]),
      );
    });

    test('reps plan → time sub → reps sub with a weight: keeps the planned reps; order stable after swap back', async () => {
      await startRoutine({
        name: `Chest ${project.name}`,
        exercises: [
          {
            name: BENCH,
            sets: 3,
            reps: 5,
            weight: 200,
            substitutes: [
              { name: DB, weight: 60 },
              { name: SIDE, duration: 40 },
            ],
          },
        ],
      });
      await swapVia(BENCH, SIDE, /3 sets left, 0:40/);
      await swapVia(SIDE, DB, /3 sets left, 5 reps @ 60 lb/);
      assert.deepStrictEqual(
        await liveTargets(),
        [0, 1, 2].map(() => [5, null, 60]),
      );
      await card(DB).locator('.ex-alt .link-btn').click();
      await card(DB).waitFor({ state: 'detached' });
      assert.match(await card(BENCH).locator('.ex-alt').textContent(), new RegExp(`plan subs: ${DB}, ${SIDE}`));
      assert.deepStrictEqual(
        await liveTargets(),
        [0, 1, 2].map(() => [5, null, 200]),
      );
    });

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
