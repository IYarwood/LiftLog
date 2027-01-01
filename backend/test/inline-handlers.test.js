// Inline-handler parity for frontend/index.html. The app script is a module,
// so its functions are not globals: an onclick="fn(...)" only works if fn is
// in the Object.assign(window, { ... }) list near the end of the script. A
// missed name fails only when that button is tapped. This test reads every
// on*="..." handler (static markup and the HTML built in template strings) and
// checks both directions against that list.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

// Line comments are dropped (one documents the onclick="fn(...)" pattern).
const html = fs.readFileSync(path.resolve(__dirname, '../../frontend/index.html'), 'utf8').replace(/^\s*\/\/.*$/gm, '');

const exported = (() => {
  const m = html.match(/Object\.assign\(window,\s*\{([\s\S]*?)\}\);/);
  assert.ok(m, 'Object.assign(window, { ... }) not found');
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
})();

// Called names in a handler body: identifiers followed by "(" that are not
// methods (no "." before them). ${...} parts run at render time inside the
// module (jsArg, esc, ...), not in the handler, so they are removed first.
const NOT_CALLS = new Set(['if', 'for', 'while', 'switch', 'return', 'typeof', 'function', 'catch']);
function callsIn(code) {
  let body = code;
  for (let prev; prev !== body;) {
    prev = body;
    body = body.replace(/\$\{[^{}]*\}/g, '0');
  }
  return [...body.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)].map((c) => c[1]).filter((n) => !NOT_CALLS.has(n));
}
const lineOf = (i) => html.slice(0, i).split('\n').length;

// 1. on*="..." attributes written out in markup or template strings.
const handlers = [...html.matchAll(/[\s`]on([a-z]+)="([^"]*)"/g)].map((m) => ({
  where: `on${m[1]}="${m[2]}"`,
  calls: callsIn(m[2]),
  line: lineOf(m.index),
}));

// 2. Handler code handed to a helper that puts it in an attribute
//    (onclick="${onclick}" etc.). SINKS lists those helpers and how their
//    callers pass the code; a new helper of this kind fails the test below.
const SINKS = {
  onclick: { fn: 'sessionCard', re: /\bsessionCard\([^,]+,\s*`([^`]*)`/g },
  open: { fn: 'planCard', re: /\bplanCard\([^)]*?\bopen:\s*`([^`]*)`/g },
  // planCard's open: planOpen(p) — an assigned plan opens read-only (viewAssignedPlan), mine the editor.
  planOpen: { fn: 'planOpen', re: /\bconst planOpen = \(p\) => ([^\n]*)/g },
  fn: { fn: 'moreButton', re: /\bmoreButton\(\s*'([A-Za-z_$][\w$]*)'\s*\)/g, suffix: '()' },
};
for (const sink of Object.values(SINKS)) {
  for (const m of html.matchAll(sink.re)) {
    const code = m[1] + (sink.suffix || '');
    handlers.push({ where: `${sink.fn}(... ${code} ...)`, calls: callsIn(code), line: lineOf(m.index) });
  }
}

test('handler code is only interpolated by the known helpers', () => {
  const dyn = [...html.matchAll(/[\s`]on[a-z]+="\$\{([A-Za-z_$][\w$]*)\}(?:\(\))?"/g)].map((m) => m[1]);
  assert.ok(dyn.length >= 3);
  assert.deepStrictEqual(
    [...new Set(dyn)].filter((v) => !(v in SINKS)),
    [],
    'a new helper builds onclick="${...}": add it to SINKS so its callers are checked',
  );
});

test("the scan finds the app's handlers", () => {
  assert.ok(handlers.length >= 140, `found ${handlers.length} on* handlers`);
  assert.ok(exported.length >= 90, `found ${exported.length} window exports`);
});

test('every function an inline handler calls is exported to window', () => {
  const missing = handlers.flatMap((h) =>
    h.calls.filter((n) => !exported.includes(n)).map((n) => `index.html:${h.line} ${h.where} -> ${n}`),
  );
  assert.deepStrictEqual(missing, [], 'add these to Object.assign(window, { ... })');
});

test('every window export is called by some inline handler', () => {
  const used = new Set(handlers.flatMap((h) => h.calls));
  const unused = exported.filter((n) => !used.has(n));
  assert.deepStrictEqual(
    unused,
    [],
    'no handler calls these: drop them from the window list (or this test is missing a handler form)',
  );
});

test('the window list has no duplicates and names only functions defined in the script', () => {
  assert.deepStrictEqual(
    exported.filter((n, i) => exported.indexOf(n) !== i),
    [],
  );
  const undefinedNames = exported.filter(
    (n) => !new RegExp(`(?:^|\\n)\\s*(?:async\\s+)?function\\s+${n}\\s*\\(|(?:const|let)\\s+${n}\\s*=`).test(html),
  );
  assert.deepStrictEqual(undefinedNames, []);
});
