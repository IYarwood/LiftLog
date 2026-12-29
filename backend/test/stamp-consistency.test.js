// Cache-busting consistency (stamp-assets.sh). There is no service worker and
// no build step: iOS Safari only fetches a new copy of a JS/CSS file when its
// URL changes, and stamp-assets.sh changes the URLs by rewriting every
// "?v=<x>" in the files listed in its FILES variable. So:
//   1. every local script / stylesheet / module import in frontend/ carries ?v=,
//   2. every file that contains a ?v= reference is listed in FILES (else its
//      references are never stamped and stay stale after a deploy),
//   3. every FILES entry exists, and every reference points at a real file,
//   4. the committed text says ?v=dev (a stamped SHA was never committed).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const FRONT = path.join(ROOT, 'frontend');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p) : [p];
  });
}
const sources = walk(FRONT).filter((p) => /\.(html|js|css)$/.test(p));

const stampFiles = (() => {
  const sh = fs.readFileSync(path.join(ROOT, 'stamp-assets.sh'), 'utf8');
  const m = sh.match(/^FILES="([^"]+)"/m);
  assert.ok(m, 'FILES="..." not found in stamp-assets.sh');
  return m[1].trim().split(/\s+/);
})();

// Local JS/CSS references: <script src>, <link href>, static and dynamic
// import, CSS @import. Remote (http/https, //) URLs are ignored.
function refs(file) {
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  const patterns = [
    /<script\b[^>]*\bsrc=["']([^"']+)["']/g,
    /<link\b[^>]*\bhref=["']([^"']+\.css[^"']*)["']/g,
    /\bimport\s+(?:[^'"()]*?\bfrom\s+)?["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /@import\s+(?:url\()?["']([^"']+)["']/g,
  ];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const url = m[1];
      if (/^(https?:)?\/\//.test(url) || url.startsWith('data:')) continue;
      if (!/\.(js|css)(\?|$)/.test(url)) continue;
      out.push({ url, line: text.slice(0, m.index).split('\n').length });
    }
  }
  return out;
}

test('stamp-assets.sh FILES: every entry exists', () => {
  for (const f of stampFiles) assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} is in FILES but does not exist`);
});

test('every local JS/CSS reference carries ?v= and points at a real file', () => {
  const problems = [];
  let n = 0;
  for (const file of sources) {
    for (const { url, line } of refs(file)) {
      n++;
      const [p, query = ''] = url.split('?');
      if (!/(^|&)v=/.test(query)) problems.push(`${rel(file)}:${line} ${url} has no ?v= (add ?v=dev)`);
      const target = p.startsWith('/') ? path.join(FRONT, p) : path.resolve(path.dirname(file), p);
      if (!fs.existsSync(target)) problems.push(`${rel(file)}:${line} ${url} -> missing ${rel(target)}`);
    }
  }
  assert.ok(n >= 20, `expected the scan to find the app's imports, found ${n}`);
  assert.deepStrictEqual(problems, []);
});

test('every file with a ?v= reference is listed in stamp-assets.sh FILES', () => {
  const need = sources
    .filter((f) => /\?v=/.test(fs.readFileSync(f, 'utf8')))
    .map(rel)
    .sort();
  const missing = need.filter((f) => !stampFiles.includes(f));
  assert.deepStrictEqual(missing, [], 'add these to FILES in stamp-assets.sh');
  // And nothing in FILES is dead weight (a file with no ?v= to stamp).
  const idle = stampFiles.filter((f) => !need.includes(f));
  assert.deepStrictEqual(idle, [], 'these FILES entries contain no ?v= reference');
});

test('committed references say ?v=dev (never a stamped SHA)', () => {
  const stamped = [];
  for (const file of sources) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\?v=([A-Za-z0-9._-]+)/g)) {
      if (m[1] !== 'dev') stamped.push(`${rel(file)}: ?v=${m[1]}`);
    }
  }
  assert.deepStrictEqual(stamped, [], 'run ./stamp-assets.sh --reset before committing');
});
