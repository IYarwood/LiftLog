// Rest timer e2e (frontend/js/rest.js + its UI in index.html), against the
// same local server as liftlog.e2e.js (server.js: backend/.env, *_test DB only).
//   - narrow phones: the peek bar stays one row at 375px and 320px, in the
//     countdown and in overtime, nothing spills sideways;
//   - keyboard up: the nav pill opens the sheet on a mouse press (Chromium)
//     and a tap (WebKit), and nothing moves under the pointer mid-press;
//   - no signal: a save that fails and is queued still starts the rest.
// Own users ("zze2r_") and library rows ("Zze2r "), cleaned up afterwards.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const PASSWORD = 'e2e-password-1';
const PROJECTS = [
  { name: 'webkit-375', browser: webkit, device: devices['iPhone SE'], user: 'zze2r_wk375' },
  {
    name: 'webkit-320',
    browser: webkit,
    device: { ...devices['iPhone SE'], viewport: { width: 320, height: 568 } },
    user: 'zze2r_wk320',
  },
  {
    name: 'chromium-iphone13',
    browser: chromium,
    device: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    user: 'zze2r_cr13',
  },
].filter((p) => !process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT);

let srv;
async function cleanup() {
  await srv.pool.query("DELETE FROM users WHERE username LIKE 'zze2r\\_%'");
  await srv.pool.query("DELETE FROM exercises WHERE name LIKE 'Zze2r %'");
}
before(async () => {
  srv = await start();
  await cleanup();
  const hash = backendRequire('bcryptjs').hashSync(PASSWORD, 4);
  for (const p of PROJECTS)
    await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2)', [p.user, hash]);
  // A long name: the peek's "… next" line must cut, not wrap.
  await srv.pool.query(
    "INSERT INTO exercises (name, tracks) VALUES ('Zze2r Incline Dumbbell Bench Press', 'reps_weight')",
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
    const sid = `_zr${project.name.replace(/\W/g, '')}`;
    const ex = `${sid}_e`;
    const row = (n) => `#setrow-${ex}_s${n}`;
    const press = (sel) => (project.browser === chromium ? page.click(sel) : page.tap(sel));
    async function openWorkout() {
      await page.reload();
      await page.waitForSelector('#in-progress-banner.visible');
      await page.evaluate(() => showView('workout'));
      await page.waitForSelector(row(0));
    }
    async function saveRow(n, reps = '8', lb = '135') {
      await page.fill(`${row(n)} input[data-field=reps]`, reps);
      await page.fill(`${row(n)} input[data-field=weight]`, lb);
      await press(`${row(n)} .set-save-btn`);
    }
    // The peek bar's layout facts.
    const peekFacts = () =>
      page.evaluate(() => {
        const peek = document.getElementById('rest-peek'),
          r = peek.querySelector('.rtb-row'),
          sub = document.getElementById('rest-peek-sub');
        const btns = [...peek.querySelectorAll('.rt-btns button')].map((b) => b.getBoundingClientRect());
        return {
          rowH: r.getBoundingClientRect().height,
          subShown: getComputedStyle(sub).display !== 'none',
          subH: sub.getBoundingClientRect().height,
          subLine: parseFloat(getComputedStyle(sub).lineHeight),
          overflowX: peek.scrollWidth - peek.clientWidth,
          btnsRight: Math.max(...btns.map((b) => b.right)),
          btnsTop: [...new Set(btns.map((b) => Math.round(b.top)))].length,
          vw: innerWidth,
        };
      });
    const checkPeek = async (what) => {
      const f = await peekFacts();
      assert.ok(f.rowH <= 48, `${what}: peek row ${f.rowH}px tall (one row is 44)`);
      assert.ok(f.overflowX <= 0, `${what}: spills ${f.overflowX}px sideways`);
      assert.ok(f.btnsRight <= f.vw, `${what}: buttons end at ${f.btnsRight} > ${f.vw}`);
      assert.strictEqual(f.btnsTop, 1, `${what}: buttons on one line`);
      if (f.vw < 360) assert.ok(!f.subShown, `${what}: the label is hidden under 360px`);
      else assert.ok(f.subShown && f.subH <= f.subLine + 1, `${what}: label is one line (${f.subH}px)`);
    };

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
      await api('POST', '/sessions', { id: sid, startedAt: new Date().toISOString() });
      await api('POST', `/sessions/${sid}/exercises`, { id: ex, name: 'Zze2r Incline Dumbbell Bench Press' });
      for (let i = 0; i < 5; i++) await api('POST', `/sessions/${sid}/exercises/${ex}/sets`, { id: `${ex}_s${i}` });
      await openWorkout();
    });
    after(async () => {
      if (browser) await browser.close();
    });

    test('the peek bar stays one row: countdown and overtime', async () => {
      await saveRow(0);
      await page.waitForSelector('body.has-rest');
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
      await page.waitForSelector('#rest-peek', { state: 'visible' });
      await checkPeek('countdown');
      // Overtime ("set 2 is up", +15 / dismiss): as if the phone had been locked.
      await page.evaluate(() => {
        const r = JSON.parse(localStorage.getItem('liftlog.rest'));
        const len = r.endsAt - r.startedAt;
        r.endsAt = Date.now() - 12000;
        r.startedAt = r.endsAt - len;
        r.beeped = true;
        localStorage.setItem('liftlog.rest', JSON.stringify(r));
      });
      await openWorkout();
      await page.waitForSelector('#rest-peek.over');
      assert.match(await page.textContent('#rest-peek-t'), /^\+0:1\d$/);
      await checkPeek('overtime');
    });

    test('keyboard up: the pill opens the sheet, nothing moves mid-press', async () => {
      await page.click(`${row(1)} input[data-field=reps]`);
      await page.waitForSelector('#rest-pill', { state: 'visible' });
      assert.ok(!(await page.isVisible('#rest-peek')), 'peek folded away while typing');
      const box = await page.locator('#rest-pill').boundingBox();
      const cx = box.x + box.width / 2,
        cy = box.y + box.height / 2;
      if (project.browser === chromium) {
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        // Between press and release the pill is still the thing under the pointer.
        assert.strictEqual(
          await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('#rest-pill') != null, [cx, cy]),
          true,
          'pill still under the pointer',
        );
        assert.deepStrictEqual(await page.locator('#rest-pill').boundingBox(), box, 'pill did not move');
        await page.mouse.up();
      } else {
        await page.touchscreen.tap(cx, cy);
      }
      await page.waitForSelector('body.rest-open #rest-sheet', { state: 'visible' });
      await page.click('#rest-dim', { position: { x: 20, y: 20 } });
      await page.waitForFunction(() => !document.body.classList.contains('rest-open'));
    });

    test('no signal: a queued save still starts the rest', async () => {
      await page.evaluate(() => restSkip());
      assert.ok(!(await page.evaluate(() => document.body.classList.contains('has-rest'))));
      await page.route('**/api/sessions/**', (route) =>
        route.request().method() === 'PATCH' ? route.abort('internetdisconnected') : route.continue(),
      );
      await saveRow(2);
      await page.waitForSelector('body.has-rest', { timeout: 20000 });
      const r = await page.evaluate(() => JSON.parse(localStorage.getItem('liftlog.rest')));
      assert.strictEqual(r.setId, `${ex}_s2`);
      await page.unroute('**/api/sessions/**');
      await page.evaluate(() => restSkip());
    });

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
