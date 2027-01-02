// Theme guard: every colour in frontend/ comes from css/theme.css.
//
// Fails when a colour literal (hex, rgb()/rgba()/hsl()/hsla() with numbers,
// or a named colour in a colour declaration / canvas / style assignment)
// appears anywhere in frontend/ outside css/theme.css. Use var(--token) in
// CSS and cssVar('--token') / readColors() from js/theme.js in JS; for an
// alpha variant use rgba(var(--accent-rgb), 0.3). Comments are ignored.
//
// Also checks the theme itself: each --x-rgb triplet equals its --x hex, every
// var(--name) used in frontend/ is defined, the share card's colour tokens
// exist, and <meta name="theme-color"> (which can't read CSS) equals --bg.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '../..');
const FRONT = path.join(ROOT, 'frontend');
const THEME = path.join(FRONT, 'css', 'theme.css');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// Literals that may stay, with the reason. A hit is allowed only when it is
// exactly `text`, in `file`, on a line matching `line` (so "#000" doesn't let
// "#000000" through, and "#080b0f" is fine only in the theme-color meta).
// `count` = how many such hits there must be (stale entries fail).
const ALLOW = [
  {
    file: 'frontend/index.html',
    text: '#080b0f',
    line: /^<meta name="theme-color" content="#080b0f">$/,
    count: 1,
    reason: '<meta name="theme-color"> is read before CSS and cannot use var(); checked equal to --bg below',
  },
  {
    file: 'frontend/login.html',
    text: '#080b0f',
    line: /^<meta name="theme-color" content="#080b0f">$/,
    count: 1,
    reason: '<meta name="theme-color"> is read before CSS and cannot use var(); checked equal to --bg below',
  },
  {
    file: 'frontend/index.html',
    text: '#000',
    line: /^\s*(?:-webkit-)?mask-image: linear-gradient\(90deg, #000 calc\(100% - 36px\), transparent\);$/,
    count: 2,
    reason:
      '.chips fade-out mask-image (and its -webkit- twin): only the alpha channel is used, the colour never shows',
  },
];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p) : [p];
  });
}
const sources = walk(FRONT).filter((p) => /\.(html|js|css|json|webmanifest|svg)$/.test(p));

// Blank out comments but keep line numbers and offsets (same length out).
// A small tokenizer, not regexes: it knows CSS strings and /* */, JS strings,
// template literals (with ${} nesting), regex literals, // and /* */, and in
// HTML it switches to CSS inside <style> and JS inside <script>, with <!-- -->
// comments elsewhere. So "// see /api/x/*" is a line comment (it does not open
// a block comment), and a "//" or "/*" inside a string stays code. Anything it
// can't close (an unterminated string or comment) goes in `problems`, and the
// test fails on those too, so a mis-parse can't silently hide code.
const REGEX_AFTER_WORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);
function stripComments(text, file) {
  const out = text.split('');
  const problems = [];
  const lineAt = (i) => text.slice(0, i).split('\n').length;
  const blank = (a, b) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const closeQuote = (i, q, stop) => {
    // i is just past the opening quote; returns the index past the closing one
    for (let k = i; k < text.length; k++) {
      if (stop && text.startsWith(stop, k)) break;
      const c = text[k];
      if (c === '\\') k++;
      else if (c === q) return k + 1;
      else if (c === '\n') break;
    }
    problems.push(`${file}:${lineAt(i)} unterminated string`);
    return text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
  };
  const scanCss = (i, stop) => {
    while (i < text.length) {
      if (stop && text.startsWith(stop, i)) return i;
      const c = text[i];
      if (c === '/' && text[i + 1] === '*') {
        const e = text.indexOf('*/', i + 2);
        if (e < 0) {
          problems.push(`${file}:${lineAt(i)} unterminated /* comment`);
          blank(i, text.length);
          return text.length;
        }
        blank(i, e + 2);
        i = e + 2;
      } else if (c === '"' || c === "'") i = closeQuote(i + 1, c, stop);
      else i++;
    }
    return i;
  };
  const scanJs = (i, stop) => {
    const stack = [{ t: 'code', depth: 0 }];
    let prev = ''; // last token: '' | punctuation char | 'word' | a keyword
    const regexOk = () => prev === '' || REGEX_AFTER_WORDS.has(prev) || /^[(,=:[!&|?{};+\-*%~^<>]$/.test(prev);
    while (i < text.length) {
      if (stop && text.startsWith(stop, i)) break;
      const top = stack[stack.length - 1];
      const c = text[i];
      const n = text[i + 1];
      if (top.t === 'tmpl') {
        if (c === '\\') i += 2;
        else if (c === '`') {
          stack.pop();
          prev = 'word';
          i++;
        } else if (c === '$' && n === '{') {
          stack.push({ t: 'code', depth: 0 });
          prev = '{';
          i += 2;
        } else i++;
        continue;
      }
      if (c === '/' && n === '/') {
        let e = text.indexOf('\n', i);
        if (e < 0) e = text.length;
        if (stop) {
          const s2 = text.indexOf(stop, i);
          if (s2 >= 0 && s2 < e) e = s2;
        }
        blank(i, e);
        i = e;
      } else if (c === '/' && n === '*') {
        const e = text.indexOf('*/', i + 2);
        if (e < 0) {
          problems.push(`${file}:${lineAt(i)} unterminated /* comment`);
          blank(i, text.length);
          return text.length;
        }
        blank(i, e + 2);
        i = e + 2;
      } else if (c === '"' || c === "'") {
        i = closeQuote(i + 1, c, stop);
        prev = 'word';
      } else if (c === '`') {
        stack.push({ t: 'tmpl' });
        i++;
      } else if (c === '/' && regexOk()) {
        let k = i + 1;
        let cls = false;
        for (; k < text.length; k++) {
          const d = text[k];
          if (d === '\\') k++;
          else if (d === '[') cls = true;
          else if (d === ']') cls = false;
          else if (d === '/' && !cls) break;
          else if (d === '\n') {
            problems.push(`${file}:${lineAt(i)} unterminated regex`);
            break;
          }
        }
        i = k + 1;
        while (/[a-z]/i.test(text[i] || '')) i++;
        prev = 'word';
      } else if (c === '{') {
        top.depth++;
        prev = c;
        i++;
      } else if (c === '}') {
        if (top.depth === 0 && stack.length > 1) stack.pop();
        else top.depth--;
        prev = c === '}' && stack[stack.length - 1].t === 'tmpl' ? 'word' : '}';
        i++;
      } else if (/\s/.test(c)) i++;
      else if (/[\w$]/.test(c)) {
        let k = i;
        while (/[\w$]/.test(text[k] || '')) k++;
        const w = text.slice(i, k);
        prev = REGEX_AFTER_WORDS.has(w) ? w : 'word';
        i = k;
      } else {
        prev = c === ')' || c === ']' ? 'word' : c;
        i++;
      }
    }
    if (stack.length !== 1)
      problems.push(`${file}: unclosed template literal / \${} (ends in ${stack[stack.length - 1].t})`);
    return i;
  };
  const scanHtml = () => {
    let i = 0;
    while (i < text.length) {
      const m = /<!--|<script\b[^>]*>|<style\b[^>]*>/gi;
      m.lastIndex = i;
      const hit = m.exec(text);
      if (!hit) break;
      if (hit[0] === '<!--') {
        const e = text.indexOf('-->', hit.index);
        if (e < 0) {
          problems.push(`${file}:${lineAt(hit.index)} unterminated <!--`);
          blank(hit.index, text.length);
          break;
        }
        blank(hit.index, e + 3);
        i = e + 3;
      } else if (/^<script/i.test(hit[0])) {
        i = scanJs(hit.index + hit[0].length, '</script');
      } else {
        i = scanCss(hit.index + hit[0].length, '</style');
      }
    }
  };
  if (/\.css$/.test(file)) scanCss(0, null);
  else if (/\.js$/.test(file)) scanJs(0, null);
  else if (/\.(html|svg)$/.test(file)) scanHtml();
  return { text: out.join(''), problems };
}

const NAMED = [
  'aliceblue',
  'antiquewhite',
  'aqua',
  'aquamarine',
  'azure',
  'beige',
  'bisque',
  'black',
  'blanchedalmond',
  'blue',
  'blueviolet',
  'brown',
  'burlywood',
  'cadetblue',
  'chartreuse',
  'chocolate',
  'coral',
  'cornflowerblue',
  'cornsilk',
  'crimson',
  'cyan',
  'darkblue',
  'darkcyan',
  'darkgoldenrod',
  'darkgray',
  'darkgreen',
  'darkgrey',
  'darkkhaki',
  'darkmagenta',
  'darkolivegreen',
  'darkorange',
  'darkorchid',
  'darkred',
  'darksalmon',
  'darkseagreen',
  'darkslateblue',
  'darkslategray',
  'darkslategrey',
  'darkturquoise',
  'darkviolet',
  'deeppink',
  'deepskyblue',
  'dimgray',
  'dimgrey',
  'dodgerblue',
  'firebrick',
  'floralwhite',
  'forestgreen',
  'fuchsia',
  'gainsboro',
  'ghostwhite',
  'gold',
  'goldenrod',
  'gray',
  'green',
  'greenyellow',
  'grey',
  'honeydew',
  'hotpink',
  'indianred',
  'indigo',
  'ivory',
  'khaki',
  'lavender',
  'lavenderblush',
  'lawngreen',
  'lemonchiffon',
  'lightblue',
  'lightcoral',
  'lightcyan',
  'lightgoldenrodyellow',
  'lightgray',
  'lightgreen',
  'lightgrey',
  'lightpink',
  'lightsalmon',
  'lightseagreen',
  'lightskyblue',
  'lightslategray',
  'lightslategrey',
  'lightsteelblue',
  'lightyellow',
  'lime',
  'limegreen',
  'linen',
  'magenta',
  'maroon',
  'mediumaquamarine',
  'mediumblue',
  'mediumorchid',
  'mediumpurple',
  'mediumseagreen',
  'mediumslateblue',
  'mediumspringgreen',
  'mediumturquoise',
  'mediumvioletred',
  'midnightblue',
  'mintcream',
  'mistyrose',
  'moccasin',
  'navajowhite',
  'navy',
  'oldlace',
  'olive',
  'olivedrab',
  'orange',
  'orangered',
  'orchid',
  'palegoldenrod',
  'palegreen',
  'paleturquoise',
  'palevioletred',
  'papayawhip',
  'peachpuff',
  'peru',
  'pink',
  'plum',
  'powderblue',
  'purple',
  'rebeccapurple',
  'red',
  'rosybrown',
  'royalblue',
  'saddlebrown',
  'salmon',
  'sandybrown',
  'seagreen',
  'seashell',
  'sienna',
  'silver',
  'skyblue',
  'slateblue',
  'slategray',
  'slategrey',
  'snow',
  'springgreen',
  'steelblue',
  'tan',
  'teal',
  'thistle',
  'tomato',
  'turquoise',
  'violet',
  'wheat',
  'white',
  'whitesmoke',
  'yellow',
  'yellowgreen',
].join('|');
const COLOR_PROPS =
  'color|background(?:-color)?|border(?:-(?:top|right|bottom|left|block|inline))?(?:-color)?|outline(?:-color)?|' +
  'fill|stroke|box-shadow|text-shadow|caret-color|accent-color|text-decoration(?:-color)?|column-rule(?:-color)?|' +
  'flood-color|lighting-color|stop-color|scrollbar-color|-webkit-text-fill-color|-webkit-tap-highlight-color';

const PATTERNS = [
  // hex: #rgb #rgba #rrggbb #rrggbbaa, not an id selector / URL fragment (#add-ex-btn, #feed {).
  // Limitation: a JS selector string for an all-hex id ('#fade') reads as a colour; use getElementById.
  { name: 'hex', re: /(?<![\w/&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])(?!\s*[{.:[>+~])/g },
  { name: 'rgb/hsl', re: /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(\s*[-+\d.]/gi },
  // named colour as a CSS value: "color: red", style="background:white"
  {
    name: 'named (CSS)',
    re: new RegExp(`(?<![\\w-])(?:${COLOR_PROPS})\\s*:[^;{}"'\`<>]*?(?<![\\w-])(?:${NAMED})(?![\\w-])`, 'gi'),
  },
  // named colour assigned from JS (anywhere in the assigned expression, so
  // ternaries count: ctx.fillStyle = ok ? 'green' : 'red'), via setProperty,
  // or in an SVG/HTML attribute
  {
    name: 'named (JS/SVG)',
    re: new RegExp(
      `(?:(?:fillStyle|strokeStyle|shadowColor)\\s*=(?!=)|\\.style\\.\\w*(?:[cC]olor|[bB]ackground|[fF]ill|[sS]troke|[bB]order\\w*)\\s*=(?!=)|` +
        `\\.setProperty\\(\\s*['"\`][\\w-]+['"\`]\\s*,|\\baddColorStop\\([^,]*,)[^;\\n]*?['"\`](?:${NAMED})['"\`]` +
        `|\\b(?:fill|stroke|stop-color|flood-color|color|bgcolor)=['"](?:${NAMED})['"]`,
      'gi',
    ),
  },
];

function findLiterals(file, source = fs.readFileSync(file, 'utf8')) {
  const { text, problems } = stripComments(source, file);
  const lines = source.split('\n');
  const hits = problems.map((p) => ({ name: 'parse', text: p, line: 0, lineText: '' }));
  for (const { name, re } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const line = text.slice(0, m.index).split('\n').length;
      hits.push({ name, text: m[0], line, lineText: lines[line - 1] });
    }
  }
  return hits;
}

test('no colour literals in frontend/ outside css/theme.css', () => {
  const bad = [];
  const used = new Map(ALLOW.map((a) => [a, 0]));
  for (const file of sources) {
    if (file === THEME) continue;
    for (const h of findLiterals(file)) {
      const a = ALLOW.find((x) => x.file === rel(file) && h.text === x.text && x.line.test(h.lineText));
      if (a) {
        used.set(a, used.get(a) + 1);
        continue;
      }
      bad.push(`${rel(file)}:${h.line}  ${h.name}  ${h.text.trim()}`);
    }
  }
  assert.deepStrictEqual(
    bad,
    [],
    `Hard-coded colours outside frontend/css/theme.css. Add a token there and use var(--token)\n` +
      `(JS: cssVar('--token') from js/theme.js), or, if it truly can't be a variable, add it to ALLOW\n` +
      `in backend/test/theme-colors.test.js with the reason:\n  ${bad.join('\n  ')}`,
  );
  const off = ALLOW.filter((a) => used.get(a) !== a.count).map(
    (a) => `${a.file} ${a.text}: ${used.get(a)} hits, want ${a.count}`,
  );
  assert.deepStrictEqual(off, [], 'ALLOW entries whose hit count changed (update or remove them)');
});

test('the guard catches literals (self-check)', () => {
  const caught = [
    ['a.css', 'a { color: #fff; }'],
    ['a.css', 'a { background: linear-gradient(#000, #fff); }'],
    ['a.css', 'a { border: 1px solid rgba(0,0,0,.5); }'],
    ['a.css', 'a { background: white; }'],
    ['a.css', 'a { content: "/*"; color: #abcdef; }'],
    ['a.html', '<div style="color:red">'],
    ['a.html', '<circle fill="red"/>'],
    ['a.html', '<style>a { color: #123; }</style>'],
    ['a.js', "ctx.fillStyle = 'black';"],
    ['a.js', 'el.style.backgroundColor = "tomato";'],
    ['a.js', "ctx.fillStyle = ok ? 'green' : 'red';"],
    ['a.js', "el.style.setProperty('color', 'red');"],
    ['a.js', "el.style.setProperty('--x', 'white');"],
    ['a.js', "const c = 'hsl(10, 50%, 50%)';"],
    // a "/*" inside a // comment must not open a block comment
    ['a.js', '// see /api/x/*\nel.style.color="#fff";\n/* real */'],
    // "//" inside a string is not a comment
    ['a.js', "const u = 'https://x.y/'; const c = '#0f0';"],
    ['a.js', 'const s = "a // b #ff0000";'],
    ['a.js', 'const t = `<b style="color:#fff">${a ? `x` : "//"}</b>`; // ok'],
    ['a.js', "const r = /['\"]/g; const c = '#fff';"],
    ['a.js', 'const q = a / b; const c = "#fff"; // x / y'],
    ['a.html', '<script>// see /api/x/*\nconst c = "#fff";</script>'],
    ['a.html', "<p>it's fine</p><script>const c = '#fff';</script>"],
    // unclosed constructs are reported, never silently skipped
    ['a.js', 'const s = `never closed'],
    ['a.js', '/* never closed'],
  ];
  for (const [f, s] of caught) assert.ok(findLiterals(f, s).length > 0, `not caught (${f}): ${s}`);
  const clean = [
    ['a.css', '#add-ex-btn { color: var(--text); }'],
    ['a.css', '#feed { white-space: nowrap; }'],
    ['a.css', 'a { border: 1px solid rgba(var(--accent-rgb), 0.3); background: transparent; color: currentColor; }'],
    ['a.css', '/* green means saved: #fff */'],
    ['a.js', '// it turns red: #fff\n/* green means saved #000 */'],
    ['a.js', "const u = 'see https://example.com/#abc';"],
    ['a.js', 'const t = `a ${b} c`; // #fff'],
    ['a.js', "if (a.style.color === 'red') x();"],
    ['a.html', '<b>&#8595;</b><!-- #fff --><script>/* #fff */ x(); // #fff\n</script>'],
  ];
  for (const [f, s] of clean) assert.deepStrictEqual(findLiterals(f, s), [], `false positive (${f}): ${s}`);
});

test('frontend files parse cleanly (the comment stripper never loses track)', () => {
  const problems = sources.flatMap((f) => stripComments(fs.readFileSync(f, 'utf8'), rel(f)).problems);
  assert.deepStrictEqual(problems, []);
});

// ── the theme file itself ──
const themeText = fs.readFileSync(THEME, 'utf8');
const tokens = new Map(
  [...stripComments(themeText, THEME).text.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
);

test('each --x-rgb triplet equals its --x hex colour', () => {
  const rgbTokens = [...tokens.keys()].filter((k) => k.endsWith('-rgb'));
  assert.ok(rgbTokens.length > 0);
  for (const k of rgbTokens) {
    const base = k.slice(0, -4);
    const hex = tokens.get(base);
    assert.match(hex || '', /^#[0-9a-f]{6}$/i, `${base} (for ${k}) should be a #rrggbb colour`);
    const want = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(',');
    assert.strictEqual(tokens.get(k).replace(/\s+/g, ''), want, `${k} must match ${base} ${hex}`);
  }
});

test('every var(--name) used in frontend/ is defined', () => {
  const defined = new Set();
  for (const f of sources) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/(--[\w-]+)\s*:/g)) defined.add(m[1]);
  }
  const missing = [];
  for (const f of sources) {
    for (const m of stripComments(fs.readFileSync(f, 'utf8'), f).text.matchAll(/var\(\s*(--[\w-]+)/g)) {
      if (!defined.has(m[1])) missing.push(`${rel(f)} ${m[1]}`);
    }
  }
  assert.deepStrictEqual([...new Set(missing)], []);
});

test('both pages load css/theme.css before their other styles', () => {
  for (const page of ['index.html', 'login.html']) {
    const html = fs.readFileSync(path.join(FRONT, page), 'utf8');
    const theme = html.indexOf('css/theme.css?v=');
    assert.ok(theme > 0, `${page} must link css/theme.css`);
    const others = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"|<style>/g)]
      .filter((m) => !(m[1] || '').includes('css/theme.css'))
      .map((m) => m.index);
    const firstStyle = Math.min(...others);
    assert.ok(theme < firstStyle, `${page}: css/theme.css must come before other stylesheets`);
  }
});

test('<meta name="theme-color"> equals --bg', () => {
  for (const page of ['index.html', 'login.html']) {
    const html = fs.readFileSync(path.join(FRONT, page), 'utf8');
    const m = html.match(/<meta name="theme-color" content="([^"]+)">/);
    assert.ok(m, `${page}: theme-color meta`);
    assert.strictEqual(m[1].toLowerCase(), tokens.get('--bg').toLowerCase(), `${page}: theme-color must equal --bg`);
  }
});

test('share card colour roles all map to theme tokens, and drawCard paints only through the palette', async () => {
  const { COLOR_VARS, COLORS, drawCard } = await import(pathToFileURL(path.join(FRONT, 'js', 'shareCard.js')).href);
  for (const [role, v] of Object.entries(COLOR_VARS)) {
    assert.ok(tokens.has(v), `${role}: ${v} is not in css/theme.css`);
    assert.strictEqual(COLORS[role], role);
  }
  // fake canvas: record every colour set; each must come from the palette
  const palette = Object.fromEntries(Object.keys(COLOR_VARS).map((k) => [k, `P:${k}`]));
  const seen = [];
  const ctx = new Proxy(
    {},
    {
      get: (o, k) =>
        k in o
          ? o[k]
          : k === 'createLinearGradient'
            ? () => ({ addColorStop: (_, c) => seen.push(c) })
            : k === 'measureText'
              ? () => ({ width: 10 })
              : () => {},
      set: (o, k, v) => {
        if (k === 'fillStyle' && typeof v === 'string') seen.push(v);
        o[k] = v;
        return true;
      },
    },
  );
  drawCard(
    ctx,
    {
      width: 100,
      height: 100,
      items: [
        { kind: 'rect', x: 0, y: 0, w: 1, h: 1, r: 0, color: COLORS.warn },
        { kind: 'line', x1: 0, x2: 9, y: 0, color: COLORS.dash, dash: true },
        { kind: 'text', text: 'x', x: 0, y: 0, font: '', align: 'left', color: COLORS.ink },
      ],
    },
    palette,
  );
  assert.ok(seen.length >= 5);
  for (const c of seen) assert.match(c, /^P:/, `drawCard used a colour not from the palette: ${c}`);

  // Missing tokens: no throw (WebKit's addColorStop('') throws; the glow is
  // skipped) and share-only roles fall back to a core colour.
  const strict = {
    set fillStyle(v) {
      this.fills.push(v);
    },
    fills: [],
    createLinearGradient: () => ({
      addColorStop: (_, c) => {
        if (!c) throw new SyntaxError('addColorStop: empty colour');
      },
    }),
    fillRect() {},
    beginPath() {},
    moveTo() {},
    arcTo() {},
    closePath() {},
    fill() {},
    fillText() {},
    measureText: () => ({ width: 10 }),
  };
  const partial = { bg: 'B', text: 'T', accent: 'A', border: 'R', glow: '', glowEnd: '' };
  drawCard(
    strict,
    {
      width: 10,
      height: 10,
      items: [
        { kind: 'text', text: 'x', x: 0, y: 0, font: '', align: 'left', color: COLORS.ink },
        { kind: 'line', x1: 0, x2: 9, y: 0, color: COLORS.dash },
      ],
    },
    partial,
  );
  assert.deepStrictEqual(strict.fills, ['B', 'T', 'R']);
});
