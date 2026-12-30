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

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
