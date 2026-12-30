// Timing races in the live workout, against the same local server as
// liftlog.e2e.js (server.js: backend/.env, *_test DB only). Each one holds a
// request back with page.route so the race happens every run, not 1 in 4.
//   - "+ add set" twice, typing in row 1 before the second add lands: the
//     re-render must not take the field away mid-typing (the digits typed
//     after it went nowhere and the set saved with 0 reps);
//   - START WORKOUT before the boot GET /sessions returns: the boot must not
//     put back "no live workout" over the one just started (+ ADD EXERCISE
//     then did nothing).
// Own users ("zze2x_") and library rows ("Zze2x "), cleaned up afterwards.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const PASSWORD = 'e2e-password-1';
const EX = 'Zze2x Row';
const PROJECTS = [
  { name: 'webkit-iphone13', browser: webkit, device: devices['iPhone 13'], user: 'zze2x_wk13' },
  {
    name: 'chromium-iphone13',
    browser: chromium,
    device: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    user: 'zze2x_cr13',
  },
].filter((p) => !process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT);

let srv;
async function cleanup() {
  await srv.pool.query("DELETE FROM users WHERE username LIKE 'zze2x\\_%'");
  await srv.pool.query("DELETE FROM exercises WHERE name LIKE 'Zze2x %'");
}
before(async () => {
  srv = await start();
  await cleanup();
  const hash = backendRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const p of PROJECTS)
    await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2)', [p.user, hash]);
  await srv.pool.query("INSERT INTO exercises (name, tracks) VALUES ($1, 'reps_weight')", [EX]);
});
after(async () => {
  if (!srv) return;
  await cleanup();
  await srv.close();
  await srv.pool.end();
});

// A gate: hold matching requests until open() (each held route continues then).
function gate() {
  const held = [];
  let opened = false;
  return {
    hold(route) {
      if (opened) return route.continue();
      held.push(route);
    },
    async open() {
      opened = true;
      await Promise.all(held.splice(0).map((r) => r.continue()));
    },
    get count() {
      return held.length;
    },
  };
}

// Wait (up to 5s) for a test-side condition, e.g. a request reaching a gate.
async function until(cond, what) {
  for (let t = Date.now(); !cond(); await new Promise((r) => setTimeout(r, 20)))
    if (Date.now() - t > 5000) assert.fail(`timed out: ${what}`);
}

for (const project of PROJECTS) {
  describe(project.name, () => {
    let browser, page;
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
    const rows = '#exercises-list .set-row:has(input[data-field="reps"])';

    before(async () => {
      browser = await project.browser.launch();
      const ctx = await browser.newContext({ ...project.device, timezoneId: 'America/New_York', locale: 'en-US' });
      page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => d.accept());
      await page.goto(`${srv.url}/login.html`);
      await page.fill('#username', project.user);
      await page.fill('#password', PASSWORD);
      await page.click('.login-btn');
      await page.waitForSelector('#view-home.active');
    });
    after(async () => {
      if (browser) await browser.close();
    });

    test('add set twice, type in row 1 meanwhile: nothing typed is lost', async () => {
      const sid = `_zx${project.name.replace(/\W/g, '')}`;
      const ex = `${sid}_e`;
      await api('POST', '/sessions', { id: sid, startedAt: new Date().toISOString() });
      await api('POST', `/sessions/${sid}/exercises`, { id: ex, name: EX });
      await page.reload();
      await page.waitForSelector('#in-progress-banner.visible');
      await page.evaluate(() => showView('workout'));
      await page.waitForSelector(`#excard-${ex}`);

      // Let the first add through, hold the second.
      const g = gate();
      let adds = 0;
      await page.route(
        (u) => u.pathname.endsWith(`/exercises/${ex}/sets`),
        (route) => (route.request().method() === 'POST' && ++adds === 2 ? g.hold(route) : route.continue()),
      );
      const add = `#excard-${ex} button:text-is("+ add set")`;
      await press(add);
      await press(add);
      await page.waitForSelector(`${rows} >> nth=0`);
      await until(() => g.count === 1, 'second add is held');

      const reps0 = `${rows} >> nth=0 >> input[data-field="reps"]`;
      await press(reps0);
      await page.keyboard.type('1');
      await g.open(); // the second add lands: the card re-renders
      await page.waitForSelector(`${rows} >> nth=1`);
      await page.keyboard.type('2');
      await page.unroute((u) => u.pathname.endsWith(`/exercises/${ex}/sets`));

      assert.strictEqual(await page.inputValue(reps0), '12', 'row 1 keeps every digit typed');
      assert.ok(
        await page.evaluate(() => document.activeElement && document.activeElement.dataset.field === 'reps'),
        'still typing in row 1',
      );
      // The kept-focus render builds the same card as a plain one (values aside).
      const markup = () =>
        page.evaluate(
          () =>
            document
              .getElementById('exercises-list')
              .innerHTML.replace(/ value="[^"]*"/g, '')
              .replace(/\s+/g, ' ')
              .replace(/ "/g, '"'), // (classList.toggle trims class="a ")
        );
      const kept = await markup();
      await page.evaluate(() => {
        document.activeElement.blur();
        showView('workout'); // a plain re-render
      });
      assert.strictEqual(kept, await markup(), 'same markup as a plain render');
      assert.strictEqual(await page.inputValue(reps0), '12');
      await page.fill(`${rows} >> nth=0 >> input[data-field="weight"]`, '135');
      await press(`${rows} >> nth=0 >> .set-save-btn`);
      await page.waitForFunction(() => /\b1 set/.test(document.querySelector('#workout-sub').textContent));
      const { body } = await api('GET', '/sessions/active');
      const saved = body.exercises[0].sets.filter((s) => s.savedAt);
      assert.strictEqual(saved.length, 1);
      assert.strictEqual(Number(saved[0].reps), 12, 'saved with the reps typed');
      assert.strictEqual(Number(saved[0].weight), 135);
      await api('DELETE', `/sessions/${sid}`);
    });

    test('START WORKOUT before the boot load returns: + ADD EXERCISE still adds', async () => {
      const { body: live } = await api('GET', '/sessions/active');
      if (live) await api('DELETE', `/sessions/${live.id}`); // left over by a failed test above
      // Hold the boot's history load (GET /sessions) until the workout is started.
      const g = gate();
      const isHistory = (u) => u.pathname === '/api/sessions';
      await page.route(isHistory, (route) => (route.request().method() === 'GET' ? g.hold(route) : route.continue()));
      await page.reload();
      await page.waitForSelector('#view-home.active #start-btn');
      await until(() => g.count === 1, 'boot load is held');
      await press('#start-btn');
      await page.waitForSelector('#view-workout.active');
      // init() asks for /plans last, once it has set the state: that's "booted".
      const booted = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/plans');
      await g.open(); // the boot finishes after the start
      await booted;
      await page.unroute(isHistory);

      await press('#add-ex-btn');
      await page.fill('#ex-filter', 'zze2x');
      await press(`#ex-list .ex-pick-btn[data-name="${EX}"]`);
      await page.waitForSelector('#overlay', { state: 'hidden', timeout: 5000 });
      await page.waitForSelector(`#exercises-list :text("${EX}")`);
      const { body } = await api('GET', '/sessions/active');
      assert.ok(body, 'the started workout is live');
      assert.deepStrictEqual(
        body.exercises.map((e) => e.name),
        [EX],
      );
      await api('DELETE', `/sessions/${body.id}`);
    });

    const clearSessions = () =>
      srv.pool.query('DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = $1)', [project.user]);

    test('a re-render while a save is out keeps the row locked (and focused)', async () => {
      await clearSessions();
      const sid = `_zl${project.name.replace(/\W/g, '')}`;
      const ex = `${sid}_e`;
      await api('POST', '/sessions', { id: sid, startedAt: new Date().toISOString() });
      await api('POST', `/sessions/${sid}/exercises`, { id: ex, name: EX });
      await api('POST', `/sessions/${sid}/exercises/${ex}/sets`, { id: `${ex}_s0` });
      await page.reload();
      await page.waitForSelector('#in-progress-banner.visible');
      await page.evaluate(() => showView('workout'));
      const row = `#setrow-${ex}_s0`;
      await page.fill(`${row} input[data-field="weight"]`, '135');
      await press(`${row} input[data-field="reps"]`);
      await page.keyboard.type('8');
      // Hold the save tap's PATCH (the one carrying savedAt).
      const g = gate();
      const isSet = (u) => u.pathname.endsWith(`/sets/${ex}_s0`);
      await page.route(isSet, (route) =>
        route.request().method() === 'PATCH' && /savedAt/.test(route.request().postData() || '')
          ? g.hold(route)
          : route.continue(),
      );
      // The save, as a tap that leaves the focus in the box (iOS).
      await page.evaluate(([ex, set]) => void saveSet(ex, set), [ex, `${ex}_s0`]);
      await until(() => g.count === 1, 'save is held');
      const state = () =>
        page.evaluate((row) => {
          const r = document.querySelector(row);
          const reps = r.querySelector('input[data-field="reps"]');
          return {
            focused: document.activeElement === reps,
            locked: [...r.querySelectorAll('.set-input')].map((i) => i.readOnly),
          };
        }, row);
      assert.deepStrictEqual(await state(), { focused: true, locked: [true, true] }, 'locked while the save is out');
      await page.evaluate(() => showView('workout')); // a re-render meanwhile
      assert.deepStrictEqual(await state(), { focused: true, locked: [true, true] }, 'still locked after a re-render');
      await page.keyboard.type('9');
      assert.strictEqual(await page.inputValue(`${row} input[data-field="reps"]`), '8', 'nothing typed into it');
      await g.open();
      await page.unroute(isSet);
      await page.waitForFunction(() => /\b1 set/.test(document.querySelector('#workout-sub').textContent));
      const { body } = await api('GET', '/sessions/active');
      assert.strictEqual(Number(body.exercises[0].sets[0].reps), 8);
      await clearSessions();
    });

    test('a workout finished before the boot load returns joins the history, not replaces it', async () => {
      await clearSessions();
      // One older finished workout, already in the history.
      const old = `_zo${project.name.replace(/\W/g, '')}`;
      await api('POST', '/sessions', { id: old, startedAt: new Date(Date.now() - 2 * 864e5).toISOString() });
      await api('POST', `/sessions/${old}/exercises`, { id: `${old}_e`, name: EX });
      await api('POST', `/sessions/${old}/exercises/${old}_e/sets`, { id: `${old}_s` });
      await api('PATCH', `/sessions/${old}/exercises/${old}_e/sets/${old}_s`, {
        reps: 5,
        weight: 100,
        savedAt: new Date().toISOString(),
      });
      assert.strictEqual((await api('PATCH', `/sessions/${old}/finish`)).status, 200);

      const g = gate();
      const isHistory = (u) => u.pathname === '/api/sessions';
      await page.route(isHistory, (route) => (route.request().method() === 'GET' ? g.hold(route) : route.continue()));
      await page.reload();
      await page.waitForSelector('#view-home.active #start-btn');
      await until(() => g.count === 1, 'boot load is held');
      // Start, log a set and finish, all before the boot load returns.
      await press('#start-btn');
      await page.waitForSelector('#view-workout.active');
      await press('#add-ex-btn');
      await page.fill('#ex-filter', 'zze2x');
      await press(`#ex-list .ex-pick-btn[data-name="${EX}"]`);
      await page.waitForSelector('#overlay', { state: 'hidden' });
      await press('#exercises-list button:text-is("+ add set")');
      await page.fill(`${rows} >> nth=0 >> input[data-field="reps"]`, '10');
      await page.fill(`${rows} >> nth=0 >> input[data-field="weight"]`, '120');
      await press(`${rows} >> nth=0 >> .set-save-btn`);
      await page.waitForFunction(() => /\b1 set/.test(document.querySelector('#workout-sub').textContent));
      const { body: live } = await api('GET', '/sessions/active');
      await press('#finish-btn');
      await page.waitForSelector('#view-home.active');
      assert.strictEqual(g.count, 1, 'boot load still held');
      // init() asks for /friends only once it has set the state.
      const booted = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/friends');
      await g.open();
      await booted;
      await page.unroute(isHistory);
      await page.evaluate(() => showView('history'));
      const ids = await page.$$eval('#history-list .card.clickable', (cs) =>
        cs.map((c) => (c.getAttribute('onclick').match(/openDetail\("([^"]+)"\)/) || [])[1]),
      );
      assert.deepStrictEqual(ids, [live.id, old], 'just finished first, then the older one');
      await clearSessions();
    });

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
