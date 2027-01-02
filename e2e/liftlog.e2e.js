// LiftLog end-to-end suite: the whole app in a real browser, iPhone first.
//
// Projects: WebKit as iPhone 13, WebKit as iPhone SE, and Chromium (iPhone 13
// viewport). Each runs the same flow with its own throwaway user against a
// local server (server.js: frontend/ + the real API on a random port, backend/
// .env, which must point at a *_test DB). Nothing touches staging or prod.
//
// Flow: login -> empty home -> start a workout -> add a reps and a timed
// exercise -> log + save sets -> finish -> history -> workout detail ->
// plans: create a plan, start it, discard it -> feed / friends / ranks ->
// log out.
//
// Screenshots at each step are compared with e2e/baselines/<project>/<step>.png
// (pixelmatch; a few stray anti-aliased pixels are tolerated). The browser
// clock is frozen (2026-12-15 10:00 America/New_York) so dates and timers
// render the same every run.
//   npm test                      run (from e2e/: npm install once first)
//   npm run update-baselines      re-record after an intended UI change,
//                                 then LOOK at the new PNGs before committing
// A failed comparison writes <step>.actual.png and <step>.diff.png next to the
// baseline (git-ignored).
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const pixelmatch = require('pixelmatch');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const UPDATE = process.env.UPDATE_BASELINES === '1';
const BASE = path.join(__dirname, 'baselines');
const CLOCK = new Date('2026-12-15T15:00:00Z'); // 10:00 in New York
const PASSWORD = 'e2e-password-1';
// Pixels allowed to differ (font rasterising can move a handful).
const MAX_DIFF_RATIO = 0.002;

const PROJECTS = [
  { name: 'webkit-iphone13', browser: webkit, device: devices['iPhone 13'], user: 'zze2e_wk13' },
  { name: 'webkit-iphonese', browser: webkit, device: devices['iPhone SE'], user: 'zze2e_wkse' },
  {
    name: 'chromium-iphone13',
    browser: chromium,
    device: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    user: 'zze2e_cr13',
  },
].filter((p) => !process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT); // E2E_PROJECT=webkit-iphone13 runs one

let srv;
before(async () => {
  srv = await start();
  const bcrypt = backendRequire('bcryptjs');
  await cleanup();
  const hash = bcrypt.hashSync(PASSWORD, 4);
  for (const p of PROJECTS) {
    await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2)', [p.user, hash]);
  }
  // Library rows for the flow (global table, so a unique "Zze2e" prefix).
  await srv.pool.query(`INSERT INTO exercises (name, tracks, muscle_group) VALUES
    ('Zze2e Press', 'reps_weight', 'chest'), ('Zze2e Plank', 'time', 'core')`);
});
after(async () => {
  if (!srv) return;
  await cleanup();
  await srv.close();
  await srv.pool.end();
});
async function cleanup() {
  await srv.pool.query("DELETE FROM users WHERE username LIKE 'zze2e\\_%'"); // sessions, plans cascade
  await srv.pool.query("DELETE FROM exercises WHERE name LIKE 'Zze2e %'");
}

function compare(project, step, png) {
  const dir = path.join(BASE, project);
  const file = path.join(dir, `${step}.png`);
  const actualFile = file.replace(/\.png$/, '.actual.png');
  const diffFile = file.replace(/\.png$/, '.diff.png');
  fs.rmSync(actualFile, { force: true });
  fs.rmSync(diffFile, { force: true });
  if (UPDATE || !fs.existsSync(file)) {
    if (!UPDATE) assert.fail(`no baseline ${path.relative(__dirname, file)}: run npm run update-baselines`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, png);
    return;
  }
  const want = PNG.sync.read(fs.readFileSync(file));
  const got = PNG.sync.read(png);
  if (want.width !== got.width || want.height !== got.height) {
    fs.writeFileSync(actualFile, png);
    assert.fail(`${project}/${step}: size ${got.width}x${got.height}, baseline ${want.width}x${want.height}`);
  }
  const diff = new PNG({ width: want.width, height: want.height });
  const n = pixelmatch(want.data, got.data, diff.data, want.width, want.height, { threshold: 0.1 });
  if (n / (want.width * want.height) > MAX_DIFF_RATIO) {
    fs.writeFileSync(actualFile, png);
    fs.writeFileSync(diffFile, PNG.sync.write(diff));
    assert.fail(`${project}/${step}: ${n} pixels differ (see ${path.relative(__dirname, diffFile)})`);
  }
}

for (const project of PROJECTS) {
  describe(project.name, () => {
    let browser, page;
    const errors = [];
    const shot = async (step, opts = {}) => {
      await page.evaluate(() => document.fonts.ready);
      // Wait out smooth scrolls (the app scrolls new cards into view): every
      // scroll position unchanged for 3 checks in a row.
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            const pos = () =>
              [document.scrollingElement, ...document.querySelectorAll('#main, #overlay-sheet')]
                .map((e) => (e ? `${e.scrollTop},${e.scrollLeft}` : ''))
                .join('|');
            let last = pos(),
              same = 0;
            const t = setInterval(() => {
              const now = pos();
              same = now === last ? same + 1 : 0;
              last = now;
              if (same >= 3) {
                clearInterval(t);
                resolve();
              }
            }, 100);
          }),
      );
      compare(project.name, step, await page.screenshot({ animations: 'disabled', caret: 'hide', ...opts }));
    };
    const view = (name) => page.waitForSelector(`#view-${name}.active`);

    before(async () => {
      browser = await project.browser.launch();
      const ctx = await browser.newContext({ ...project.device, timezoneId: 'America/New_York', locale: 'en-US' });
      page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => d.accept()); // confirm() in finish / discard
      await page.clock.setFixedTime(CLOCK);
    });
    after(async () => {
      if (browser) await browser.close();
    });

    test('login', async () => {
      await page.goto(`${srv.url}/`);
      await page.waitForURL('**/login.html');
      await shot('01-login');
      await page.fill('#password', 'wrong-password');
      await page.fill('#username', project.user);
      await page.click('.login-btn');
      await page.waitForFunction(() => document.getElementById('login-error').textContent.trim() !== '');
      await page.fill('#password', PASSWORD);
      await page.click('.login-btn');
      await page.waitForSelector('#view-home.active #start-btn');
      await shot('02-home-empty');
    });

    test('start a workout, add a reps and a timed exercise', async () => {
      await page.click('#start-btn');
      await view('workout');
      for (const name of ['Zze2e Press', 'Zze2e Plank']) {
        await page.click('#add-ex-btn');
        await page.fill('#ex-filter', 'zze2e');
        await page.click(`#ex-list .ex-pick-btn[data-name="${name}"]`);
        await page.waitForSelector('#overlay', { state: 'hidden' });
        await page.waitForSelector(`#exercises-list :text("${name}")`);
      }
      await shot('03-workout-added');
    });

    test('log and save sets', async () => {
      const addSet = page.locator('#exercises-list button:text-is("+ add set")');
      await addSet.nth(0).click(); // Zze2e Press (cards are in add order)
      const reps = page.locator('#exercises-list .set-row input[data-field="reps"]').first();
      await reps.fill('8');
      await page
        .locator('#exercises-list .set-row:has(input[data-field="reps"]) input[data-field="weight"]')
        .first()
        .fill('135');
      await page.locator('#exercises-list .set-row:has(input[data-field="reps"]) .set-save-btn').first().click();
      await page.waitForFunction(() => /\b1 set/.test(document.querySelector('#workout-sub').textContent));
      await addSet.nth(1).click(); // Zze2e Plank
      const time = page.locator('#exercises-list .set-row input[data-field="duration"]').first();
      await time.click();
      await time.pressSequentially('45');
      await page.locator('#exercises-list .set-row:has(input[data-field="duration"]) .set-save-btn').first().click();
      await page.waitForFunction(() => /\b2 sets/.test(document.querySelector('#workout-sub').textContent));
      await page.locator('#exercises-list').evaluate((e) => e.scrollIntoView());
      await shot('04-workout-logged');
    });

    test('finish -> home shows the finished workout', async () => {
      await page.click('#finish-btn');
      await view('home');
      await page.waitForSelector('#finished-slot :text("Zze2e Press")', { timeout: 15000 }).catch(() => {});
      await shot('05-finished');
    });

    test('history and workout detail', async () => {
      await page.click('#tab-history');
      await view('history');
      await page.waitForSelector('#history-list .card.clickable');
      await shot('06-history');
      await page.click('#history-list .card.clickable:has-text("Zze2e Press")');
      await view('session-detail');
      await page.waitForSelector('#detail-exercises :text("Zze2e Press")');
      await shot('07-detail');
    });

    test('plans: create a plan, start it, discard it', async () => {
      await page.click('#tab-home');
      await view('home');
      await page.click('button:text("plans & routines")');
      await view('plans');
      await shot('08-plans-empty');
      await page.click('#view-plans :text("plan a workout"), #view-plans :text("new plan")');
      await view('plan-edit');
      await page.click('#view-plan-edit button:text("+ ADD EXERCISE")');
      await page.fill('#ex-filter', 'zze2e');
      await page.click('#ex-list .ex-pick-btn[data-name="Zze2e Press"]');
      await page.waitForSelector('#overlay', { state: 'hidden' });
      await page.waitForSelector('#pe-list :text("Zze2e Press")');
      // The new card is scrolled into view 120 ms later (flashPlanCard), and a
      // smooth scroll may not have begun when shot() starts watching: wait for
      // the flash class, which is set in the same tick as the scroll starts.
      await page.waitForSelector('#pe-list .ex-flash');
      await shot('09-plan-edit');
      await page.click('#pe-save');
      await page.waitForSelector(
        '#view-plans.active #plans-list :text("Zze2e Press"), #view-home.active #home-plans :text("Zze2e Press")',
      );
      await shot('10-plan-saved');
      await page.click(':is(#plans-list, #home-plans) button:text-matches("start", "i")');
      await view('workout');
      await page.waitForSelector('#exercises-list :text("Zze2e Press")');
      // A started plan's title (date) and time come from the SERVER's clock
      // (not frozen): mask their whole row, a full-width box, so the mask's
      // size doesn't change with the length of today's date.
      await shot('11-plan-workout', { mask: [page.locator('#workout-title').locator('xpath=..')] });
      await page.click('#discard-btn');
      await view('home');
      await shot('12-home-after-discard');
    });

    test('feed, friends, ranks', async () => {
      for (const [tab, v, step] of [
        ['feed', 'feed', '13-feed'],
        ['friends', 'friends', '14-friends'],
        ['leaderboard', 'leaderboard', '15-ranks'],
      ]) {
        await page.click(`#tab-${tab}`);
        await view(v);
        await page.waitForLoadState('networkidle');
        // The board's week and reset countdown come from the server clock: masked.
        await shot(step, tab === 'leaderboard' ? { mask: [page.locator('#lb-head')] } : {});
      }
    });

    test('log out -> login page; no page errors', async () => {
      await page.click('#btn-logout');
      await page.waitForURL('**/login.html');
      assert.deepStrictEqual(errors, []);
    });
  });
}
