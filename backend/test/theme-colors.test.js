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

// Literals that may stay, with the reason. `file` + exact `text` (the match).
const ALLOW = [
  {
    file: 'frontend/index.html',
    text: '#080b0f',
    reason: '<meta name="theme-color"> is read before CSS and cannot use var(); checked equal to --bg below',
  },
  {
    file: 'frontend/login.html',
    text: '#080b0f',
    reason: '<meta name="theme-color"> is read before CSS and cannot use var(); checked equal to --bg below',
  },
  {
    file: 'frontend/index.html',
    text: '#000',
    reason: 'mask-image gradient: only the alpha channel is used, the colour never shows',
  },
];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    return d.isDirectory() ? walk(p) : [p];
  });
}
const sources = walk(FRONT).filter((p) => /\.(html|js|css|json|webmanifest|svg)$/.test(p));

// Blank out comments but keep line numbers (newlines survive).
function stripComments(text, file) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  let out = text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/<!--[\s\S]*?-->/g, blank);
  // JS line comments (in .js and inline <script>); not "https://".
  if (/\.(js|html)$/.test(file))
    out = out.replace(/(^|[^:\\'"`])\/\/[^\n]*/g, (m, pre) => pre + blank(m.slice(pre.length)));
  return out;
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
  // named colour assigned from JS / in an SVG attribute
  {
    name: 'named (JS/SVG)',
    re: new RegExp(
      `(?:(?:fillStyle|strokeStyle|shadowColor)\\s*=|\\.style\\.\\w*(?:[cC]olor|[bB]ackground|[fF]ill|[sS]troke)\\s*=|` +
        `\\b(?:fill|stroke|stop-color|flood-color|color)=)\\s*['"\`](?:${NAMED})['"\`]`,
      'gi',
    ),
  },
];

function findLiterals(file, source = fs.readFileSync(file, 'utf8')) {
  const text = stripComments(source, file);
  const hits = [];
  for (const { name, re } of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const line = text.slice(0, m.index).split('\n').length;
      hits.push({ name, text: m[0], line });
    }
  }
  return hits;
}

test('no colour literals in frontend/ outside css/theme.css', () => {
  const bad = [];
  const usedAllow = new Set();
  for (const file of sources) {
    if (file === THEME) continue;
    for (const h of findLiterals(file)) {
      const a = ALLOW.find((x) => x.file === rel(file) && h.text.includes(x.text));
      if (a) {
        usedAllow.add(a);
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
  const stale = ALLOW.filter((a) => !usedAllow.has(a)).map((a) => `${a.file} ${a.text}`);
  assert.deepStrictEqual(stale, [], 'ALLOW entries that no longer match anything (remove them)');
});

test('the guard catches literals (self-check)', () => {
  const probe = 'probe.html';
  const samples = [
    'a { color: #fff; }',
    'a { background: linear-gradient(#000, #fff); }',
    'a { border: 1px solid rgba(0,0,0,.5); }',
    'a { background: white; }',
    '<div style="color:red">',
    "ctx.fillStyle = 'black';",
    'el.style.backgroundColor = "tomato";',
    '<circle fill="red"/>',
    "const c = 'hsl(10, 50%, 50%)';",
  ];
  {
    for (const s of samples) assert.ok(findLiterals(probe, s).length > 0, `not caught: ${s}`);
    const clean = [
      '#add-ex-btn { color: var(--text); }',
      '#feed { white-space: nowrap; }',
      'a { border: 1px solid rgba(var(--accent-rgb), 0.3); background: transparent; color: currentColor; }',
      '// it turns red\n/* green means saved */',
      'see https://example.com/#abc',
      '<b>&#8595;</b>',
    ];
    for (const s of clean) assert.deepStrictEqual(findLiterals(probe, s), [], `false positive: ${s}`);
  }
});

// ── the theme file itself ──
const themeText = fs.readFileSync(THEME, 'utf8');
const tokens = new Map(
  [...stripComments(themeText, THEME).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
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
    for (const m of stripComments(fs.readFileSync(f, 'utf8'), f).matchAll(/var\(\s*(--[\w-]+)/g)) {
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
});
