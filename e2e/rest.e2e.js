// Rest timer e2e (frontend/js/rest.js + its UI in index.html), against the
// same local server as liftlog.e2e.js (server.js: backend/.env, *_test DB only).
//   - narrow phones: the peek bar stays one row at 375px and 320px, in the
//     countdown and in overtime, nothing spills sideways;
//   - keyboard up: the nav pill opens the sheet on a mouse press (Chromium)
//     and a tap (WebKit), and nothing moves under the pointer mid-press;
//   - no signal: a save that fails and is queued still starts the rest.
//   - auto rest off: the "auto rest" switch on the "N sets saved" line, the
//     "start rest 1:30" button under the set just saved (beside "add drop"),
//     gone once typing the next set; the sheet's "start after each set / I start
//     it" is the same setting.
// Own users ("zze2r_") and library rows ("Zze2r "), cleaned up afterwards.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const PASSWORD = 'e2e-password-1';
const FRIEND = 'zze2r_averyverylongplanfriendname';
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
  await srv.pool.query("INSERT INTO exercises (name, tracks, muscle_group) VALUES ('Zze2r Rower', 'cardio', 'cardio')");
  // A friend with a long unbreakable username: "· from X's plan" on the header.
  await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2)', [FRIEND, hash]);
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
      for (let i = 0; i < 8; i++) await api('POST', `/sessions/${sid}/exercises/${ex}/sets`, { id: `${ex}_s${i}` });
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

    const autoOn = () => page.getAttribute('#rest-auto', 'aria-checked');
    const restRunning = () => page.evaluate(() => document.body.classList.contains('has-rest'));

    test('auto rest off: the switch, then "start rest" under the saved set', async () => {
      assert.ok(!(await restRunning()), 'no rest running at the start');
      // Always visible, on the "N sets saved" line, inside the screen, 44px tall.
      const sw = await page.locator('#rest-auto').boundingBox();
      const vw = await page.evaluate(() => innerWidth);
      assert.ok(sw && sw.x + sw.width <= vw, `switch inside the screen (${sw && sw.x + sw.width} <= ${vw})`);
      assert.ok(sw.height >= 44, `switch tap area ${sw.height}px`);
      assert.strictEqual(await page.getAttribute('#rest-auto', 'role'), 'switch');
      assert.strictEqual(await autoOn(), 'true');
      await press('#rest-auto');
      assert.strictEqual(await autoOn(), 'false');
      assert.strictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('liftlog.restPrefs')).auto), false);
      // A per-phone setting: still off after a reload.
      await openWorkout();
      assert.strictEqual(await autoOn(), 'false');

      await saveRow(3);
      await page.waitForSelector(`[data-after="${ex}_s3"] #rest-go`);
      assert.ok(!(await restRunning()), 'auto off: saving does not start the rest');
      assert.match(await page.textContent('#rest-go'), /^start rest \d+:\d\d$/);
      // Same line as "add drop" (at 375px and up; 320px may wrap), inside the screen.
      const go = await page.locator('#rest-go').boundingBox();
      const drop = await page.locator(`[data-after="${ex}_s3"] .drop-add`).boundingBox();
      if (vw >= 375) assert.ok(Math.abs(go.y - drop.y) <= 2, `one line (${go.y} vs ${drop.y})`);
      assert.ok(drop.x + drop.width <= vw, 'add drop inside the screen');
      assert.ok(go.height >= 44, `start rest tap area ${go.height}px`);

      await press('#rest-go');
      await page.waitForSelector('body.has-rest');
      assert.strictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('liftlog.rest')).setId), `${ex}_s3`);
      assert.strictEqual(await page.locator('#rest-go').count(), 0, 'button gone once the rest starts');
      await page.evaluate(() => restSkip());
    });

    test('auto rest off: typing the next set takes "start rest" away', async () => {
      await saveRow(4);
      await page.waitForSelector(`[data-after="${ex}_s4"] #rest-go`);
      const input = `${row(5)} input[data-field=reps]`;
      await page.click(input);
      const before = await page.locator(input).boundingBox();
      await page.type(input, '8');
      assert.strictEqual(await page.locator('#rest-go').count(), 0, 'button gone while typing the next set');
      const after = await page.locator(input).boundingBox();
      assert.ok(Math.abs(after.y - before.y) <= 2, `the row being typed in did not move (${before.y} → ${after.y})`);
      assert.ok(!(await restRunning()), 'still no rest');
      await page.evaluate(() => document.activeElement && document.activeElement.blur());
    });

    test('the sheet says "start after each set / I start it": same setting', async () => {
      await page.evaluate(() => {
        startRestByHand();
        restShowAdjust();
      });
      const auto = '#rest-sheet [data-f=auto]',
        hand = '#rest-sheet [data-f=hand]';
      assert.strictEqual((await page.textContent(auto)).trim(), 'start after each set');
      assert.strictEqual((await page.textContent(hand)).trim(), 'I start it');
      assert.strictEqual(await page.getAttribute(hand, 'aria-pressed'), 'true');
      await press(auto);
      assert.strictEqual(await page.getAttribute(auto, 'aria-pressed'), 'true');
      assert.strictEqual(await autoOn(), 'true', 'the workout screen switch follows the sheet');
      await page.evaluate(() => {
        restCollapse();
        restSkip();
      });
      // Back on: a save starts the rest by itself, and offers nothing.
      await saveRow(6);
      await page.waitForSelector('body.has-rest');
      assert.strictEqual(await page.locator('#rest-go').count(), 0);
      await page.evaluate(() => restSkip());
    });

    test('header: a long "from X\'s plan" breaks, nothing overlaps, same height while a rest runs', async () => {
      await srv.pool.query(
        'UPDATE sessions SET plan_owner_id = (SELECT id FROM users WHERE username = $1) WHERE id = $2',
        [FRIEND, sid],
      );
      await openWorkout();
      await page.waitForSelector('#workout-sub .ex-from');
      const facts = () =>
        page.evaluate(() => {
          const box = (id) => document.getElementById(id).getBoundingClientRect();
          const sub = document.getElementById('workout-sub');
          return {
            vw: innerWidth,
            sub: box('workout-sub'),
            link: box('rest-start'),
            sw: box('rest-auto'),
            subOverflow: sub.scrollWidth - sub.clientWidth,
            headH: document.querySelector('.wk-sub').getBoundingClientRect().height,
            // From the header's top: the page may scroll when the peek bar shows.
            listTop: box('exercises-list').top - document.querySelector('.wk-sub').getBoundingClientRect().top,
          };
        });
      // The link and switch have a 44px tap area with -12px margins: compare the visible band.
      const overlap = (a, b) =>
        a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 13 && b.top < a.bottom - 13;
      const idle = await facts();
      assert.ok(idle.subOverflow <= 0, `the plan text spills ${idle.subOverflow}px`);
      assert.ok(idle.sub.right <= idle.vw, 'the plan text inside the screen');
      assert.ok(!overlap(idle.sub, idle.link), 'the plan text does not run into "rest 1:30"');
      assert.ok(!overlap(idle.sub, idle.sw), 'the plan text does not run into the switch');
      assert.ok(!overlap(idle.link, idle.sw), 'the link and the switch do not overlap');
      assert.ok(idle.sw.right <= idle.vw && idle.link.right <= idle.vw, 'link and switch inside the screen');
      await page.evaluate(() => {
        startRestByHand();
        restCollapse();
      });
      await page.waitForSelector('body.has-rest');
      const running = await facts();
      assert.ok(Math.abs(running.headH - idle.headH) <= 1, `header ${idle.headH}px idle, ${running.headH}px resting`);
      assert.ok(Math.abs(running.listTop - idle.listTop) <= 1, `cards moved ${running.listTop - idle.listTop}px`);
      await page.evaluate(() => restSkip());
      await page.waitForSelector('body:not(.has-rest)');
      const after = await facts();
      assert.ok(Math.abs(after.headH - idle.headH) <= 1, `header ${after.headH}px after the rest`);
      await srv.pool.query('UPDATE sessions SET plan_owner_id = NULL WHERE id = $1', [sid]);
    });

    test('superset, auto off: "start rest" under the folded round (a cardio member finishes it)', async () => {
      // A fresh workout: press + rower superset, 2 rounds.
      await api('DELETE', `/sessions/${sid}?discard=1`);
      const s2 = `${sid}ss`,
        a = `${s2}_a`,
        b = `${s2}_b`;
      assert.ok((await api('POST', '/sessions', { id: s2, startedAt: new Date().toISOString() })).status < 300);
      await api('POST', `/sessions/${s2}/exercises`, { id: a, name: 'Zze2r Incline Dumbbell Bench Press' });
      await api('POST', `/sessions/${s2}/exercises`, { id: b, name: 'Zze2r Rower', supersetWith: a });
      for (const e of [a, b])
        for (let i = 0; i < 2; i++) await api('POST', `/sessions/${s2}/exercises/${e}/sets`, { id: `${e}_s${i}` });
      await page.evaluate(() => {
        const p = JSON.parse(localStorage.getItem('liftlog.restPrefs') || '{}');
        localStorage.setItem('liftlog.restPrefs', JSON.stringify({ ...p, auto: false }));
      });
      await page.reload();
      await page.waitForSelector('#in-progress-banner.visible');
      await page.evaluate(() => showView('workout'));
      await page.waitForSelector(`#setrow-${a}_s0`);
      assert.strictEqual(await autoOn(), 'false');

      await page.fill(`#setrow-${a}_s0 input[data-field=reps]`, '8');
      await page.fill(`#setrow-${a}_s0 input[data-field=weight]`, '135');
      await press(`#setrow-${a}_s0 .set-save-btn`);
      await page.waitForSelector(`#setrow-${a}_s0 .set-saved-check`);
      assert.strictEqual(await page.locator('#rest-go').count(), 0, 'round not done yet: nothing offered');

      await page.fill(`#setrow-${b}_s0 input[data-field=duration]`, '500');
      await press(`#setrow-${b}_s0 .set-save-btn`);
      await page.waitForSelector(`.rd-after[data-after="${b}_s0"] #rest-go`);
      assert.ok(!(await restRunning()), 'auto off: finishing the round does not start the rest');
      assert.match(await page.textContent('#rest-go'), /^start rest \d+:\d\d$/);
      const vw = await page.evaluate(() => innerWidth);
      const go = await page.locator('#rest-go').boundingBox();
      const line = await page.locator('.round-done').first().boundingBox();
      assert.ok(go.y >= line.y + line.height - 1, 'under the folded round line');
      assert.ok(go.x + go.width <= vw && go.height >= 44, 'inside the screen, 44px tall');

      await press('#rest-go');
      await page.waitForSelector('body.has-rest');
      const st = await page.evaluate(() => JSON.parse(localStorage.getItem('liftlog.rest')));
      assert.strictEqual(st.setId, `${b}_s0`);
      assert.strictEqual(await page.locator('#rest-go').count(), 0, 'button gone once the rest starts');
      assert.strictEqual(await page.locator('.rd-after').count(), 0, 'its line goes with it');
      assert.strictEqual(
        await page.evaluate(() => document.activeElement && document.activeElement.id),
        'rest-peek-t',
        'focus moves to the timer',
      );
      await page.evaluate(() => restSkip());
    });

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
