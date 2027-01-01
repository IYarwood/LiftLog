// E2E for assigning plans to friends (docs/handoff/plan-assign.md), in
// iPhone-sized WebKit and Chromium: the owner assigns from the plan editor's
// sheet; the friend sees it on Home "from @owner", opens it read-only and
// starts it; the owner's card then says how far they got. Uses the *_test DB
// only (server.js refuses anything else). Users have the prefix "zze2a_".
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert');
const { webkit, chromium, devices } = require('playwright');
const { start, backendRequire } = require('./server');

const PASSWORD = 'e2e-password-1';
const PROJECTS = [
  {
    name: 'webkit-320',
    browser: webkit,
    device: { ...devices['iPhone SE'], viewport: { width: 320, height: 568 } },
    key: 'w320',
  },
  { name: 'webkit-375', browser: webkit, device: devices['iPhone SE'], key: 'w375' },
  {
    name: 'chromium-iphone13',
    browser: chromium,
    device: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    key: 'c13',
  },
].filter((p) => !process.env.E2E_PROJECT || p.name === process.env.E2E_PROJECT);

let srv;
const cleanup = () => srv.pool.query("DELETE FROM users WHERE username LIKE 'zze2a\\_%'");
before(async () => {
  srv = await start();
  await cleanup();
});
after(async () => {
  if (!srv) return;
  await cleanup();
  await srv.close();
  await srv.pool.end();
});

for (const project of PROJECTS) {
  describe(project.name, () => {
    // owner, a friend with a long unbreakable name (assigned), another friend (not).
    const owner = `zze2a_own_${project.key}`;
    const friend = `zze2a_averyverylongfriendusername_${project.key}`;
    const other = `zze2a_oth_${project.key}`;
    let browser, op, fp, xp, planId;
    const errors = [];
    const press = (page, sel) => (project.browser === chromium ? page.click(sel) : page.tap(sel));
    const api = (page, method, url, body) =>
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
    async function login(user) {
      const ctx = await browser.newContext({ ...project.device, timezoneId: 'America/New_York', locale: 'en-US' });
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`${user}: ${e.message}`));
      page.on('dialog', (d) => d.accept());
      await page.goto(`${srv.url}/login.html`);
      await page.fill('#username', user);
      await page.fill('#password', PASSWORD);
      await page.click('.login-btn');
      await page.waitForSelector('#view-home.active');
      return page;
    }
    const noSideways = (page) =>
      page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

    before(async () => {
      const hash = backendRequire('bcryptjs').hashSync(PASSWORD, 4);
      const ids = {};
      for (const u of [owner, friend, other]) {
        const r = await srv.pool.query('INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id', [
          u,
          hash,
        ]);
        ids[u] = r.rows[0].id;
      }
      const f =
        "INSERT INTO friendships (requester_id, addressee_id, status, accepted_at) VALUES ($1, $2, 'accepted', NOW())";
      await srv.pool.query(f, [ids[owner], ids[friend]]);
      await srv.pool.query(f, [ids[other], ids[owner]]);
      browser = await project.browser.launch();
      op = await login(owner);
      fp = await login(friend);
      xp = await login(other);
      const today = await op.evaluate(() => new Date().toLocaleDateString('en-CA'));
      const r = await api(op, 'POST', '/plans', {
        kind: 'plan',
        name: 'Upper A',
        plannedFor: today,
        exercises: [{ name: 'Bench Press', sets: 1, reps: 6, weight: 185 }],
      });
      assert.strictEqual(r.status, 200);
      planId = r.body.id;
    });
    after(async () => {
      if (browser) await browser.close();
    });

    test('owner: "who it\'s for" row, assign sheet (friends only), add one', async () => {
      await op.reload();
      await op.waitForSelector('#view-home.active');
      await op.evaluate((id) => editPlan(id), planId);
      await op.waitForSelector('#pe-who');
      assert.strictEqual((await op.textContent('#pe-who .t')).trim(), 'Only you');
      await press(op, '#pe-who .mini-btn');
      await op.waitForSelector('#assign-overlay.open');
      await op.waitForSelector(`#assign-list button[aria-label="assign to @${friend}"]`);
      const names = await op.$$eval('#assign-list .u', (els) => els.map((e) => e.textContent.trim()));
      assert.deepStrictEqual(names.sort(), [`@${friend}`, `@${other}`].sort(), 'accepted friends only');
      await press(op, `#assign-list button[aria-label="assign to @${friend}"]`);
      await op.waitForSelector(`#assign-list button[aria-label="remove @${friend}"]`);
      assert.match(await op.textContent('#assign-list'), /not started/);
      assert.ok((await noSideways(op)) <= 0, 'the sheet never scrolls sideways (long username)');
      const row = await op.locator(`#assign-list button[aria-label="remove @${friend}"]`).boundingBox();
      const vw = await op.evaluate(() => innerWidth);
      assert.ok(row.x + row.width <= vw && row.height >= 44, 'remove is on screen, 44px tall');
      await op.evaluate(() => closeAssign());
      await op.waitForFunction((f) => document.querySelector('#pe-who .t')?.textContent.includes('@' + f), friend);
    });

    test('friend: on Home "from @owner"; read-only view; start makes a copy', async () => {
      await fp.reload();
      await fp.waitForSelector('#home-plans .plan-card .who');
      assert.strictEqual((await fp.textContent('#home-plans .plan-card .who')).trim(), `from @${owner}`);
      assert.ok((await noSideways(fp)) <= 0);
      await press(fp, '#home-plans .plan-card:has(.who)');
      await fp.waitForSelector('#view-plan-view.active');
      const text = await fp.textContent('#pv-body');
      assert.match(text, /only they can change it/);
      assert.match(text, /COPY TO MY PLANS/);
      assert.match(text, /remove from my plans/);
      assert.strictEqual(await fp.locator('#pv-body input').count(), 0, 'nothing to edit');
      await press(fp, '#pv-body .btn-primary');
      await fp.waitForSelector('#view-workout.active');
      await fp.waitForSelector('#workout-sub .ex-from');
      assert.match(await fp.textContent('#workout-sub'), new RegExp(`from ${owner}'s plan`));
    });

    test("other friend: doesn't see it on Home or in the feed", async () => {
      await xp.reload();
      await xp.waitForSelector('#view-home.active');
      assert.strictEqual(await xp.locator('#home-plans .plan-card').count(), 0);
      const feed = await api(xp, 'GET', '/feed/planned');
      assert.ok(!feed.body.items.some((p) => p.id === planId), 'out of the all-friends feed');
    });

    test("owner's card: with @friend, in progress, then done", async () => {
      await op.evaluate(() => showView('home'));
      await op.reload();
      await op.waitForSelector('#home-plans .plan-with');
      assert.match(await op.textContent('#home-plans .plan-with'), /with @.*in progress/s);
      // The friend logs the set and finishes.
      const s = await api(fp, 'GET', '/sessions/active');
      const ex = s.body.exercises[0];
      await api(fp, 'PATCH', `/sessions/${s.body.id}/exercises/${ex.id}/sets/${ex.sets[0].id}`, {
        reps: 6,
        weight: 185,
        savedAt: new Date().toISOString(),
      });
      assert.strictEqual((await api(fp, 'PATCH', `/sessions/${s.body.id}/finish`)).status, 200);
      await op.reload();
      await op.waitForSelector('#home-plans .plan-with .st.ok');
      assert.match(await op.textContent('#home-plans .plan-with .st'), /^done \d{1,2}:\d\d [AP]M$/);
      assert.ok((await noSideways(op)) <= 0);
    });

    test('no page errors', () => {
      assert.deepStrictEqual(errors, []);
    });
  });
}
