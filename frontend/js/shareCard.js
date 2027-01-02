// "Share workout as image" (browser ES module; the pure parts are also imported
// by backend/test/share-card.test.js).
//
//   buildShareModel(session, history, username) -> what goes on the card
//   shareCaption(model)                         -> the one-line share text
//   layoutCard(model, measure)                  -> a draw list + canvas height
//   drawCard(ctx, layout, palette)              -> paints the draw list (palette: role -> colour)
//   renderShareImage(model)                     -> { blob } PNG (browser only)
//
// The card is 1080 wide and exactly as tall as its content (a typical
// 6-exercise workout is close to 4:5). It never clips: a row with more than
// SETS_PER_LINE sets wraps onto a second line and the image grows taller. Ported from the designer's mockup
// (liftlog-share-mockups/src/workout.js + card.css, drawn there at 360x450 x3).

import {
  isTimed,
  isCardio,
  fmtSecs,
  timedPrIndex,
  unitOf,
  UNITS,
  cardioTotals,
  cardioPrs,
  fmtDistance,
  fmtPace,
  fmtIncline,
  toMiles,
  hasWeight,
} from './timed.js?v=dev';
import { readColors } from './theme.js?v=dev';

// ─── Pure logic ──────────────────────────────────────────────────────────────
const sameName = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v) || 0);

// Estimated 1RM (Epley) — "best set" is the set with the highest one.
export const e1rm = (w, r) => w * (1 + r / 30);

// Index of the best set: highest e1RM among weighted sets; if nothing in the
// exercise has a weight (bodyweight work), the set with the most reps.
// First one wins a tie. -1 if there is nothing to pick.
export function bestSetIndex(sets) {
  let best = -1,
    bestVal = -1;
  const weighted = sets.some((s) => s.weight > 0 && s.reps > 0);
  sets.forEach((s, i) => {
    const v = weighted ? (s.weight > 0 && s.reps > 0 ? e1rm(s.weight, s.reps) : -1) : s.reps;
    if (v > bestVal) {
      best = i;
      bestVal = v;
    }
  });
  return bestVal > 0 ? best : -1;
}

// Heaviest weight logged for this exercise (any casing) in earlier workouts,
// or null if it was never done before. Same rule as the app's "all-time PR"
// (exerciseStats in index.html): the max weight of any set.
export function priorMaxWeight(exName, session, history) {
  const t = new Date(session.startedAt).getTime();
  let max = null;
  for (const s of history || []) {
    if (!s || s.id === session.id || !s.finishedAt) continue;
    if (!(new Date(s.startedAt).getTime() < t)) continue;
    for (const ex of s.exercises || []) {
      if (!sameName(ex.name, exName)) continue;
      for (const set of ex.sets || []) {
        if (num(set.duration) > 0) continue; // a timed set is not a lift
        const w = num(set.weight);
        if (w > 0 && (max === null || w > max)) max = w;
      }
    }
  }
  return max;
}

// Index of the personal-record set: this workout's heaviest set when it beats
// every earlier workout's heaviest set (most reps at that weight, first on a
// tie). An exercise done for the first time is not a PR — there is nothing to
// beat, and marking every set of a first workout amber would be noise. -1 if none.
export function prSetIndex(sets, priorMax) {
  if (priorMax === null || priorMax === undefined) return -1;
  let idx = -1;
  sets.forEach((s, i) => {
    if (!(s.weight > priorMax) || !(s.reps > 0)) return;
    if (idx === -1 || s.weight > sets[idx].weight || (s.weight === sets[idx].weight && s.reps > sets[idx].reps))
      idx = i;
  });
  return idx;
}

// Every earlier TIMED set of this exercise ({ duration, weight }), for the
// timed PR rule (js/timed.js timedPrIndex). Same "earlier workout" rule as
// priorMaxWeight.
export function priorTimedSets(exName, session, history) {
  const t = new Date(session.startedAt).getTime();
  const out = [];
  for (const s of history || []) {
    if (!s || s.id === session.id || !s.finishedAt) continue;
    if (!(new Date(s.startedAt).getTime() < t)) continue;
    for (const ex of s.exercises || []) {
      if (!sameName(ex.name, exName)) continue;
      for (const set of ex.sets || [])
        if (num(set.duration) > 0) out.push({ duration: num(set.duration), weight: num(set.weight) });
    }
  }
  return out;
}
// Every earlier interval with a time of this exercise ({ duration, distance }),
// for the cardio PR rule (js/timed.js cardioPrs). A distance only counts when
// it was logged in the same unit (an old km entry is not compared with miles).
export function priorCardioSets(exName, unit, session, history) {
  const t = new Date(session.startedAt).getTime();
  const out = [];
  for (const s of history || []) {
    if (!s || s.id === session.id || !s.finishedAt) continue;
    if (!(new Date(s.startedAt).getTime() < t)) continue;
    for (const ex of s.exercises || []) {
      if (!sameName(ex.name, exName)) continue;
      const sameUnit = isCardio(ex.tracks) && unitOf(ex.unit) === unitOf(unit);
      for (const set of ex.sets || []) {
        if (num(set.duration) > 0)
          out.push({ duration: num(set.duration), distance: sameUnit ? num(set.distance) : 0 });
      }
    }
  }
  return out;
}
// Index of the longest set (first on a tie), -1 if none.
export function longestSetIndex(sets) {
  let best = -1;
  sets.forEach((s, i) => {
    if (s.duration > 0 && (best === -1 || s.duration > sets[best].duration)) best = i;
  });
  return best;
}

export function fmtWeight(w) {
  if (!(w > 0)) return 'BW';
  return String(Math.round(w * 100) / 100);
}

const DAY = { weekday: 'long', month: 'short', day: 'numeric' };
const DAY_SHORT = { weekday: 'short', month: 'short', day: 'numeric' };
function fmtDay(iso, opts, now) {
  const d = new Date(iso);
  const o = d.getFullYear() === now.getFullYear() ? opts : { ...opts, year: 'numeric' };
  return d.toLocaleDateString('en-US', o);
}
export function fmtDuration(startIso, endIso) {
  if (!startIso || !endIso) return '';
  const mins = Math.round((new Date(endIso) - new Date(startIso)) / 60000);
  if (!(mins > 0)) return '';
  const h = Math.floor(mins / 60),
    m = mins % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
}

// A set's logged drops on the card ({ weight, reps } or, timed, { weight,
// duration }), only on an exercise that logs a weight and only when it has
// some: a drop never takes a column, a colour or a PR. `set` keeps its shape.
function withDrops(set, raw, tracks) {
  const t = tracks || 'reps_weight';
  if (!hasWeight(t) || !Array.isArray(raw.drops) || !raw.drops.length) return set;
  const timed = isTimed(t);
  const ds = raw.drops
    .map((d) =>
      timed ? { weight: num(d.weight), duration: num(d.duration) } : { weight: num(d.weight), reps: num(d.reps) },
    )
    .filter((d) => (timed ? d.duration > 0 : d.reps > 0));
  return ds.length ? { ...set, drops: ds } : set;
}

// Everything the card and the caption need. Sets with neither reps nor weight
// are left out (an empty "+ add set" row), and so are exercises left empty.
// A timed exercise (`timed: true`) keeps sets with a time; its best set is the
// longest and its PR follows the timed rule (js/timed.js timedPrIndex).
// Supersets: neighbours sharing a supersetId (2+ of them still on the card)
// get `group` (1, 2, ...); the card draws them as one block with a rail.
export function buildShareModel(session, history, username, now = new Date()) {
  const exercises = [];
  const gids = [];
  for (const ex of session.exercises || []) {
    if (isCardio(ex.tracks)) {
      // Cardio: four summary cells (time, distance, pace, incline) and the
      // intervals on one line. PRs per record: longest / farthest / pace.
      const unit = unitOf(ex.unit);
      const sets = (ex.sets || [])
        .map((s) => ({
          duration: num(s.duration),
          distance: num(s.distance) || null,
          incline: s.incline == null || s.incline === '' ? null : num(s.incline),
        }))
        .filter((s) => s.duration > 0);
      if (!sets.length) continue;
      const prs = cardioPrs(sets, priorCardioSets(ex.name, unit, session, history), unit);
      const pr = [prs.pace, prs.farthest, prs.longest].find((i) => i >= 0) ?? -1;
      exercises.push({
        name: String(ex.name).trim(),
        cardio: true,
        unit,
        sets,
        totals: cardioTotals(sets, unit),
        prs,
        best: -1,
        pr,
      });
    } else if (isTimed(ex.tracks)) {
      const sets = (ex.sets || [])
        .filter((s) => num(s.duration) > 0)
        .map((s) => withDrops({ weight: num(s.weight), duration: num(s.duration) }, s, ex.tracks));
      if (!sets.length) continue;
      const pr = timedPrIndex(sets, priorTimedSets(ex.name, session, history));
      exercises.push({ name: String(ex.name).trim(), timed: true, sets, best: longestSetIndex(sets), pr });
    } else {
      const sets = (ex.sets || [])
        .filter((s) => num(s.weight) > 0 || num(s.reps) > 0)
        .map((s) => withDrops({ weight: num(s.weight), reps: num(s.reps) }, s, ex.tracks));
      if (!sets.length) continue;
      const pr = prSetIndex(sets, priorMaxWeight(ex.name, session, history));
      exercises.push({ name: String(ex.name).trim(), sets, best: bestSetIndex(sets), pr });
    }
    gids.push(ex.supersetId || null);
    if (ex.supersetId && ex.roundOffset > 0) exercises[exercises.length - 1].offset = ex.roundOffset;
  }
  let group = 0;
  for (let i = 0; i < exercises.length;) {
    let j = i;
    if (gids[i]) while (j + 1 < exercises.length && gids[j + 1] === gids[i]) j++;
    if (j > i) {
      group++;
      for (let k = i; k <= j; k++) exercises[k].group = group;
    } else delete exercises[i].offset; // alone on the card: no rounds to line up with
    i = j + 1;
  }
  // Drops (js/drops.js) are never sets, but they are lifted: in the volume.
  const setCount = exercises.reduce((a, e) => a + e.sets.length, 0);
  const volume = exercises.reduce(
    (a, e) =>
      a +
      (e.timed || e.cardio
        ? 0
        : e.sets.reduce(
            (b, s) => b + s.weight * s.reps + (s.drops || []).reduce((c, d) => c + d.weight * d.reps, 0),
            0,
          )),
    0,
  );
  const drops = exercises.reduce((a, e) => a + e.sets.reduce((b, s) => b + (s.drops ? s.drops.length : 0), 0), 0);
  const timedTotal = exercises.reduce((a, e) => a + (e.timed ? e.sets.reduce((b, s) => b + s.duration, 0) : 0), 0);
  const cardioTime = exercises.reduce((a, e) => a + (e.cardio ? e.totals.time : 0), 0);
  const cardioMiles = exercises.reduce(
    (a, e) => a + (e.cardio && e.totals.distance ? toMiles(e.totals.distance, e.unit) : 0),
    0,
  );
  return {
    username: username || '',
    dateLong: fmtDay(session.startedAt, DAY, now),
    dateShort: fmtDay(session.startedAt, DAY_SHORT, now),
    duration: fmtDuration(session.startedAt, session.finishedAt),
    setCount,
    volume: Math.round(volume),
    // Seconds of timed sets (the subtitle's "4:36 timed"); 0 = none.
    ...(timedTotal > 0 ? { timed: timedTotal } : {}),
    // Cardio time (s) and distance in miles (all units added up), for "45:00 cardio, 3.9 mi".
    ...(cardioTime > 0 ? { cardio: cardioTime } : {}),
    ...(cardioMiles > 0 ? { cardioMiles: Math.round(cardioMiles * 10) / 10 } : {}),
    // How many drops are on the card (the key's "↓ drop"); only when there are.
    ...(drops > 0 ? { drops } : {}),
    exercises,
  };
}

// Is there anything to put on a card? (at least one set with reps or weight)
export function hasShareableSets(session) {
  return (session.exercises || []).some((ex) =>
    (ex.sets || []).some((s) => num(s.reps) > 0 || num(s.weight) > 0 || num(s.duration) > 0),
  );
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// "Sat, Nov 21 · 22 sets · new Bench Press PR 205×5"  (or "· 3 new PRs")
export function shareCaption(model) {
  const parts = [model.dateShort, plural(model.setCount, 'set')];
  const prs = model.exercises.filter((e) => e.pr >= 0);
  if (prs.length === 1 && prs[0].cardio) {
    const e = prs[0],
      s = e.sets[e.pr];
    const what =
      e.prs.pace >= 0
        ? fmtPace((s.duration / s.distance) * UNITS[e.unit].per, e.unit)
        : e.prs.farthest >= 0
          ? `${fmtDistance(s.distance, e.unit)} ${UNITS[e.unit].label}`
          : fmtSecs(s.duration);
    parts.push(`new ${e.name} PR ${what}`);
  } else if (prs.length === 1) {
    const s = prs[0].sets[prs[0].pr];
    parts.push(
      prs[0].timed
        ? `new ${prs[0].name} PR ${fmtSecs(s.duration)}${s.weight > 0 ? ` @ ${fmtWeight(s.weight)} lb` : ''}`
        : `new ${prs[0].name} PR ${fmtWeight(s.weight)}×${s.reps}`,
    );
  } else if (prs.length > 1) {
    parts.push(`${prs.length} new PRs`);
  }
  return parts.join(' · ');
}

// Cache key for a rendered image. It covers the built model, not just this
// workout's sets: best/PR marks depend on the OTHER workouts too (an earlier
// one edited or deleted can add or remove a PR here), and on the username.
export function shareCacheKey(session, model) {
  return JSON.stringify([session.id, session.startedAt, model]);
}

export function shareFileName(session) {
  const d = new Date(session.startedAt);
  const p = (n) => String(n).padStart(2, '0');
  return `liftlog-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.png`;
}

// ─── Layout ──────────────────────────────────────────────────────────────────
export const W = 1080,
  SETS_PER_LINE = 5;
// Colours are theme tokens (css/theme.css). The layout stores the role name
// (COLORS.warn === 'warn'); drawCard resolves roles to colours through a
// palette read from the page's CSS variables (COLOR_VARS) at render time.
export const COLOR_VARS = {
  bg: '--bg',
  border: '--border',
  accent: '--accent',
  warn: '--warn',
  text: '--text',
  text2: '--text-2',
  ink: '--share-ink',
  link: '--link',
  dim: '--share-dim',
  dash: '--share-rule', // superset rail / round numbers / divider
  glow: '--share-glow',
  glowEnd: '--share-glow-end',
};
const COLOR_FALLBACK = { ink: 'text', text2: 'text', dim: 'text2', dash: 'border', link: 'accent', warn: 'accent' };
// Roles the card can't be drawn without (renderShareImage throws, like a missing font).
export const REQUIRED_COLORS = ['bg', 'text', 'accent', 'border'];
export const COLORS = Object.fromEntries(Object.keys(COLOR_VARS).map((k) => [k, k]));
const DISP = "'Barlow Condensed'",
  MONO = "'JetBrains Mono'";
export const FONTS = {
  logo: `700 45px ${DISP}`,
  user: `400 30px ${MONO}`,
  date: `600 108px ${DISP}`,
  sub: `400 31.5px ${MONO}`,
  name: `500 51px ${DISP}`,
  badge: `500 25.5px ${MONO}`,
  weight: `600 57px ${DISP}`,
  reps: `400 28.5px ${MONO}`,
  key: `400 27px ${MONO}`,
};
// Every face the card uses, for document.fonts.load() before drawing.
export const FONT_LOADS = [...new Set(Object.values(FONTS))];

const PAD_X = 66,
  PAD_TOP = 66,
  PAD_BOT = 54;
const CONTENT_W = W - 2 * PAD_X;
const COL_W = 114; // one set column
const SETS_W = COL_W * SETS_PER_LINE; // 570
const GAP = 30;
const NAME_W = CONTENT_W - SETS_W - GAP; // 348
const NAME_LH = 54; // line height for exercise names
const SET_LINE_H = 104; // weight + reps, one line of sets
const ROW_PAD = 19; // space above/below a row's content
// Superset block: a header line ("superset · 4 rounds" + round numbers over
// the set columns), then its exercises indented past a rail, split by dashes.
const RAIL = 30; // indent of a superset's rows (8px rail + gap)
const GROUP_ROW_PAD = 10;
const GHEAD_H = 56;
const IV_LINE_H = 46; // a cardio row's intervals line
// Drops stack under their own set: a short rule, then "↓ 135×4" lines.
const DROP_RULE = 12; // from the reps line to the rule
const DROP_LINE_H = 38;
export const DROP_FONTS = {
  arrow: `400 25px ${"'JetBrains Mono'"}`,
  weight: `600 36px ${"'Barlow Condensed'"}`,
  reps: `400 25px ${"'JetBrains Mono'"}`,
};
// Extra height a line of sets needs for its drops (0 when it has none).
// `n` counts text lines: a timed drop with a weight takes two ("↓ 0:30" over "50 lb").
const dropsH = (n) => (n > 0 ? DROP_RULE + 8 + n * DROP_LINE_H : 0);
const dropLines = (st, timed) => (st.drops || []).reduce((a, d) => a + (timed && d.weight > 0 ? 2 : 1), 0);

// fontSize from a CSS font shorthand ("600 57px 'X'") -> 57
const sizeOf = (font) => Number(/([\d.]+)px/.exec(font)[1]);
function withSize(font, px) {
  return font.replace(/[\d.]+px/, `${px}px`);
}

// Largest size <= the font's own that makes `text` fit `maxW`.
function fitFont(text, font, maxW, measure, spacing = 0) {
  let px = sizeOf(font);
  let f = font;
  while (px > 8 && measure(text, f, spacing) > maxW) {
    px -= 1;
    f = withSize(font, px);
  }
  return f;
}

// Greedy word wrap; a word wider than the line is broken by characters.
export function wrapText(text, font, maxW, measure) {
  const lines = [];
  let line = '';
  const push = (w) => {
    const cand = line ? `${line} ${w}` : w;
    if (measure(cand, font) <= maxW) {
      line = cand;
      return;
    }
    if (line) {
      lines.push(line);
      line = '';
    }
    if (measure(w, font) <= maxW) {
      line = w;
      return;
    }
    let chunk = '';
    for (const ch of w) {
      if (chunk && measure(chunk + ch, font) > maxW) {
        lines.push(chunk);
        chunk = '';
      }
      chunk += ch;
    }
    line = chunk;
  };
  String(text).split(/\s+/).filter(Boolean).forEach(push);
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

// measure(text, font, letterSpacing?) -> width in px. Returns
// { width, height, items } where items are drawn in order by drawCard().
// Item kinds: rect {x,y,w,h,r,color}, line {x1,x2,y,color}, text {text,x,y,font,color,align,spacing}
// (text y is the alphabetic baseline; `w` is the measured width, for tests).
export function layoutCard(model, measure) {
  const items = [];
  const text = (t, x, y, font, color, align = 'left', spacing = 0) => {
    const w = measure(t, font, spacing);
    items.push({
      kind: 'text',
      text: t,
      x,
      y,
      font,
      color,
      align,
      spacing,
      w,
      left: align === 'center' ? x - w / 2 : align === 'right' ? x - w : x,
    });
  };

  // Header: logo left, @username right, sharing one baseline.
  let y = PAD_TOP;
  const headBase = y + 45;
  text('LIFTLOG', PAD_X, headBase, FONTS.logo, COLORS.accent, 'left', 7.5);
  const logoW = measure('LIFTLOG', FONTS.logo, 7.5);
  if (model.username) {
    const u = '@' + model.username;
    text(u, W - PAD_X, headBase, fitFont(u, FONTS.user, CONTENT_W - logoW - 40, measure), COLORS.text2, 'right');
  }
  y = headBase + 6;

  // Date + summary line
  const dateFont = fitFont(model.dateLong, FONTS.date, CONTENT_W, measure);
  y += 50;
  text(model.dateLong, PAD_X, y + sizeOf(dateFont) * 0.86, dateFont, COLORS.ink);
  y += sizeOf(dateFont);
  const subParts = [model.duration, plural(model.setCount, 'set')];
  if (model.volume > 0) subParts.push(`${model.volume.toLocaleString('en-US')} lb lifted`);
  if (model.timed > 0) subParts.push(`${fmtSecs(model.timed)} timed`);
  if (model.cardio > 0) subParts.push(`${fmtSecs(model.cardio)} cardio`);
  if (model.cardioMiles > 0) subParts.push(`${model.cardioMiles} mi`);
  let sub = subParts.filter(Boolean).join(', ');
  // Crowded (it would shrink): with cardio on the card, "… timed" goes first.
  if (model.cardio > 0 && model.timed > 0 && measure(sub, FONTS.sub) > CONTENT_W) {
    sub = subParts.filter((p) => p && !/ timed$/.test(p)).join(', ');
  }
  const subFont = fitFont(sub, FONTS.sub, CONTENT_W, measure);
  y += 21;
  text(sub, PAD_X, y + sizeOf(subFont) * 0.8, subFont, COLORS.text2);
  y += sizeOf(subFont) * 1.2;

  // Rows
  y += 42;
  const rowsTop = y;
  const rows = model.exercises.map((ex) => {
    const grouped = ex.group != null;
    const nameW = grouped ? NAME_W - RAIL : NAME_W;
    const lines = wrapText(ex.name, FONTS.name, nameW, measure);
    // PR badge goes after the name, or on its own line if it doesn't fit.
    let badgeOnOwnLine = false;
    if (ex.pr >= 0) {
      const last = lines[lines.length - 1];
      badgeOnOwnLine = measure(last, FONTS.name) + 18 + badgeWidth(measure) > nameW;
    }
    const nameH = (lines.length + (badgeOnOwnLine ? 1 : 0)) * NAME_LH;
    // A superset member that joined late (roundOffset) starts in a later column.
    // Cardio: one line of summary cells, plus the intervals line when there are 2+.
    const setLines = ex.cardio ? 1 : Math.ceil((ex.sets.length + (ex.offset || 0)) / SETS_PER_LINE);
    // A line of sets grows only when one of its sets has drops.
    const lineDrops = Array.from({ length: setLines }, () => 0);
    if (!ex.cardio)
      ex.sets.forEach((st, i) => {
        const ln = Math.floor((i + (ex.offset || 0)) / SETS_PER_LINE);
        lineDrops[ln] = Math.max(lineDrops[ln], dropLines(st, ex.timed));
      });
    const lineTops = [];
    let acc = 0;
    for (let k = 0; k < setLines; k++) {
      lineTops.push(acc);
      acc += SET_LINE_H + dropsH(lineDrops[k]);
    }
    const setsH = acc + (ex.cardio && ex.sets.length > 1 ? IV_LINE_H : 0);
    return {
      ex,
      lines,
      badgeOnOwnLine,
      nameH,
      setsH,
      lineTops,
      natural: Math.max(nameH, setsH) + 2 * (grouped ? GROUP_ROW_PAD : ROW_PAD),
    };
  });
  // Each row is as tall as its content; the card is as tall as its rows.
  rows.forEach((r) => {
    r.h = r.natural;
  });
  // One weight size for the whole card, so columns read as one grid. Times
  // ("1:05") are the big number of a timed row: one size for all of them,
  // shrunk to fit the column.
  const bigText = (ex, st) => (ex.timed ? fmtSecs(st.duration) : fmtWeight(st.weight));
  const weightFont = model.exercises
    .filter((ex) => !ex.timed && !ex.cardio)
    .flatMap((ex) => ex.sets.map((st) => fmtWeight(st.weight)))
    .reduce((f, t) => fitFont(t, f, COL_W - 26, measure), FONTS.weight);
  const timeFont = model.exercises
    .filter((ex) => ex.timed)
    .flatMap((ex) => ex.sets.map((st) => fmtSecs(st.duration)))
    .reduce((f, t) => fitFont(t, f, COL_W - 12, measure), FONTS.weight);

  const colX = (col) => W - PAD_X - SETS_W + col * COL_W + COL_W / 2;
  items.push({ kind: 'line', x1: PAD_X, x2: W - PAD_X, y: rowsTop, color: COLORS.border });
  const drawRow = (r, nameX) => {
    const top = y,
      mid = y + r.h / 2;
    // name block, vertically centred
    let ny = mid - r.nameH / 2;
    r.lines.forEach((ln, i) => {
      text(ln, nameX, ny + NAME_LH * 0.78, FONTS.name, COLORS.ink);
      if (i === r.lines.length - 1 && r.ex.pr >= 0) {
        const bx = r.badgeOnOwnLine ? nameX : nameX + measure(ln, FONTS.name) + 18;
        const by = r.badgeOnOwnLine ? ny + NAME_LH : ny;
        badge(items, text, bx, by + (NAME_LH - 42) / 2, measure);
      }
      ny += NAME_LH;
    });
    // sets, SETS_PER_LINE per line, vertically centred
    let sy = mid - r.setsH / 2;
    if (r.ex.cardio) {
      drawCardio(r.ex, sy);
      y = top + r.h;
      return;
    }
    r.ex.sets.forEach((s, i) => {
      const at = i + (r.ex.offset || 0);
      const col = at % SETS_PER_LINE,
        line = Math.floor(at / SETS_PER_LINE);
      const cx = colX(col);
      const ly = sy + r.lineTops[line];
      const isPr = i === r.ex.pr,
        isTop = !isPr && r.ex.sets.length > 1 && i === r.ex.best;
      const wt = bigText(r.ex, s);
      text(
        wt,
        cx,
        ly + 10 + 48,
        r.ex.timed ? timeFont : weightFont,
        isPr ? COLORS.warn : isTop ? COLORS.accent : COLORS.text,
        'center',
      );
      // The small line: "×8" under a weight; under a time its weight spelled
      // out ("10 lb", so it isn't read as reps), or nothing.
      const rp = r.ex.timed ? (s.weight > 0 ? `${fmtWeight(s.weight)} lb` : '') : `×${s.reps}`;
      if (rp) {
        const rFont = fitFont(rp, FONTS.reps, COL_W - 6, measure);
        text(rp, cx, ly + 10 + 48 + 9 + 28, rFont, isPr || isTop ? COLORS.text : COLORS.text2, 'center');
      }
      if (s.drops) drawDrops(r.ex, s.drops, cx, ly + SET_LINE_H);
    });
    y = top + r.h;
  };
  // A set's drops under its column: a short rule, then one small grey line
  // each ("↓ 135×4", timed "↓ 0:30·50"), shrunk to fit the column. Never a colour.
  function drawDrops(ex, ds, cx, top) {
    const ruleY = top + DROP_RULE - 10;
    items.push({ kind: 'line', x1: cx - COL_W / 2 + 18, x2: cx + COL_W / 2 - 18, y: ruleY, color: COLORS.dash });
    let ln = 0;
    ds.forEach((d) => {
      const big = ex.timed ? fmtSecs(d.duration) : fmtWeight(d.weight);
      // Reps: "↓ 135×4". Timed: two lines like its set's cell, "↓ 0:30" over "50 lb".
      const segs = [
        ['↓ ', DROP_FONTS.arrow, COLORS.text2],
        [big, DROP_FONTS.weight, COLORS.text],
        [ex.timed ? '' : `×${d.reps}`, DROP_FONTS.reps, COLORS.text2],
      ].filter((x) => x[0]);
      const wOf = (sc) => segs.reduce((a, [t, f]) => a + measure(t, withSize(f, Math.round(sizeOf(f) * sc))), 0);
      let scale = 1;
      while (scale > 0.5 && wOf(scale) > COL_W - 4) scale -= 0.05;
      let x = cx - wOf(scale) / 2;
      const base = ruleY + 8 + ++ln * DROP_LINE_H - 8;
      if (ex.timed && d.weight > 0) {
        const lb = `${fmtWeight(d.weight)} lb`;
        text(
          lb,
          cx,
          ruleY + 8 + ++ln * DROP_LINE_H - 12,
          fitFont(lb, DROP_FONTS.reps, COL_W - 6, measure),
          COLORS.text2,
          'center',
        );
      }
      for (const [t, f, color] of segs) {
        const font = withSize(f, Math.round(sizeOf(f) * scale));
        text(t, x, base, font, color);
        x += measure(t, font);
      }
    });
  }
  // A cardio row: up to four cells from the left of the sets area — time,
  // distance (its unit under it), average pace, top incline — then the
  // intervals ("5:00 · 0.25 → 20:00 · 1.17") on one line when there are 2+.
  // A record (longest / farthest / best pace) is amber.
  const CELL_W = SETS_W / 4;
  const setsLeft = W - PAD_X - SETS_W;
  function drawCardio(ex, sy) {
    const u = UNITS[ex.unit],
      t = ex.totals;
    // One interval: the cells ARE that interval, so a record shows on its cell.
    // Several: the cells are totals / averages, so the record interval is
    // amber in the intervals line instead.
    const one = ex.sets.length === 1;
    const cells = [
      [fmtSecs(t.time), 'time', one && ex.prs.longest >= 0],
      t.distance ? [fmtDistance(t.distance, ex.unit), u.label, one && ex.prs.farthest >= 0] : null,
      t.pace ? [fmtPace(t.pace, ex.unit, true), u.pace.replace('/500m', '/500 m'), one && ex.prs.pace >= 0] : null,
      t.incline != null ? [fmtIncline(t.incline), 'incline', false] : null,
    ].filter(Boolean);
    cells.forEach(([big, small, rec], k) => {
      const cx = setsLeft + k * CELL_W + CELL_W / 2;
      text(
        big,
        cx,
        sy + 10 + 48,
        fitFont(big, FONTS.weight, CELL_W - 14, measure),
        rec ? COLORS.warn : COLORS.text,
        'center',
      );
      text(
        small,
        cx,
        sy + 10 + 48 + 9 + 28,
        fitFont(small, FONTS.reps, CELL_W - 6, measure),
        rec ? COLORS.text : COLORS.text2,
        'center',
      );
    });
    if (!one) {
      const recs = new Set([ex.prs.longest, ex.prs.farthest, ex.prs.pace].filter((i) => i >= 0));
      const line = intervalLine(ex, recs, SETS_W - 8, measure);
      let x = setsLeft + 8;
      for (const [str, rec] of line.segs) {
        text(str, x, sy + SET_LINE_H + 30, line.font, rec ? COLORS.warn : COLORS.text2);
        x += measure(str, line.font);
      }
    }
  }
  for (let i = 0; i < rows.length;) {
    const g = rows[i].ex.group;
    if (g == null) {
      drawRow(rows[i], PAD_X);
      items.push({ kind: 'line', x1: PAD_X, x2: W - PAD_X, y, color: COLORS.border });
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].ex.group === g) j++;
    // Header: "superset · N rounds", and round numbers over the set columns
    // (set n of each exercise is round n, so the columns already line up).
    const rounds = Math.max(...rows.slice(i, j + 1).map((r) => r.ex.sets.length + (r.ex.offset || 0)));
    const hb = y + 46;
    text(`superset · ${plural(rounds, 'round')}`, PAD_X + RAIL, hb, FONTS.key, COLORS.link);
    // (Not over a group with cardio: its rows show totals, not one column per round.)
    const anyCardio = rows.slice(i, j + 1).some((r) => r.ex.cardio);
    if (!anyCardio)
      for (let k = 0; k < Math.min(rounds, SETS_PER_LINE); k++)
        text(String(k + 1), colX(k), hb, FONTS.key, COLORS.dim, 'center');
    y += GHEAD_H;
    const railTop = y + 4;
    for (let k = i; k <= j; k++) {
      if (k > i) items.push({ kind: 'line', x1: PAD_X + RAIL, x2: W - PAD_X, y, color: COLORS.dash, dash: true });
      drawRow(rows[k], PAD_X + RAIL);
    }
    items.push({
      kind: 'rect',
      x: PAD_X,
      y: railTop,
      w: 8,
      h: Math.max(8, y - 14 - railTop),
      r: 4,
      color: COLORS.link,
    });
    items.push({ kind: 'line', x1: PAD_X, x2: W - PAD_X, y, color: COLORS.border });
    i = j + 1;
  }

  // Key right under the rows, with only the markers that appear on this card.
  const keys = [];
  if (model.exercises.some((ex) => ex.sets.length > 1 && ex.best >= 0 && ex.best !== ex.pr))
    keys.push(['best set', COLORS.accent]);
  if (model.exercises.some((ex) => ex.pr >= 0)) keys.push(['personal record', COLORS.warn]);
  if (model.exercises.some((ex) => ex.group != null)) keys.push(['superset', COLORS.link]);
  if (model.drops > 0) keys.push(['drop', null]); // "↓ drop": an arrow, not a colour swatch
  let height = Math.ceil(y + PAD_BOT);
  if (keys.length) {
    const keyBase = y + 61;
    let kx = PAD_X;
    for (const [label, color] of keys) {
      if (color) {
        items.push({ kind: 'rect', x: kx, y: keyBase - 20, w: 21, h: 21, r: 6, color });
        kx += 21 + 18;
      } else {
        text('↓', kx, keyBase, FONTS.key, COLORS.text);
        kx += measure('↓', FONTS.key) + 14;
      }
      text(label, kx, keyBase, FONTS.key, COLORS.text2);
      kx += measure(label, FONTS.key) + 42;
    }
    height = Math.ceil(keyBase + 6 + PAD_BOT);
  }

  return { width: W, height, items };
}

// A cardio row's intervals line: "5:00 · 0.25 · 0% → 20:00 · 1.17 · 8%",
// never smaller than IV_MIN_PX. Too long: the incline goes when it's 0 or
// the same in every interval (the incline cell shows it); still too long:
// the intervals that fit, in order, with the number skipped where the gap is
// ("4:00 · 1,000 → +1 → 4:00 · 1,040") — always keeping the record ones
// (amber). Returns { font, segs: [[text, isRecord], ...] }.
const IV_MIN_PX = 22;
export function intervalLine(ex, recs, maxW, measure) {
  const sep = ' → ';
  const incs = ex.sets.map((s) => (s.incline == null ? null : Number(s.incline)));
  const sameInc = incs.every((v) => v === incs[0]) || incs.every((v) => !v);
  const partsOf = (withInc) =>
    ex.sets.map((s) =>
      [
        fmtSecs(s.duration),
        s.distance ? fmtDistance(s.distance, ex.unit) : '',
        withInc && s.incline != null && Number(s.incline) > 0 ? fmtIncline(s.incline) : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
  const n = ex.sets.length;
  const segsOf = (parts, idx) => {
    const segs = [];
    idx.forEach((k, j) => {
      const gap = k - (j ? idx[j - 1] + 1 : 0);
      if (gap > 0) segs.push([`${j ? sep : ''}+${gap}${sep}`, false]);
      else if (j) segs.push([sep, false]);
      segs.push([parts[k], recs.has(k)]);
    });
    const tail = n - 1 - (idx.length ? idx[idx.length - 1] : -1);
    if (tail > 0) segs.push([`${idx.length ? sep : ''}+${tail}`, false]);
    return segs;
  };
  const width = (segs, font) => segs.reduce((a, [t]) => a + measure(t, font), 0);
  const all = ex.sets.map((_, k) => k);
  for (const withInc of sameInc ? [true, false] : [true]) {
    const segs = segsOf(partsOf(withInc), all);
    const font = fitFont(segs.map((s) => s[0]).join(''), FONTS.reps, maxW, measure);
    if (sizeOf(font) >= IV_MIN_PX) return { font, segs };
  }
  const font = withSize(FONTS.reps, IV_MIN_PX);
  const parts = partsOf(!sameInc);
  let idx = [...recs].sort((a, b) => a - b);
  for (const k of all) {
    if (idx.includes(k)) continue;
    const next = [...idx, k].sort((a, b) => a - b);
    if (width(segsOf(parts, next), font) > maxW) break;
    idx = next;
  }
  return { font, segs: segsOf(parts, idx) };
}

function badgeWidth(measure) {
  return measure('PR', FONTS.badge) + 24;
}
function badge(items, text, x, y, measure) {
  const w = badgeWidth(measure);
  items.push({ kind: 'rect', x, y, w, h: 42, r: 9, color: COLORS.warn });
  text('PR', x + w / 2, y + 30, FONTS.badge, COLORS.bg, 'center');
}

// ─── Drawing ─────────────────────────────────────────────────────────────────
export function drawCard(ctx, layout, palette) {
  const { width, height } = layout;
  // A role with no value (theme token missing) falls back to a related one;
  // the glow is decoration and is skipped (addColorStop('') throws in WebKit).
  const col = (role) => palette[role] || palette[COLOR_FALLBACK[role]] || palette.text || '';
  ctx.fillStyle = col('bg');
  ctx.fillRect(0, 0, width, height);
  if (palette.glow && palette.glowEnd) {
    const g = ctx.createLinearGradient(0, 0, 0, 420);
    g.addColorStop(0, palette.glow);
    g.addColorStop(1, palette.glowEnd);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, 420);
  }
  ctx.textBaseline = 'alphabetic';
  for (const it of layout.items) {
    if (it.kind === 'rect') {
      ctx.fillStyle = col(it.color);
      roundRect(ctx, it.x, it.y, it.w, it.h, it.r);
      ctx.fill();
    } else if (it.kind === 'line') {
      ctx.fillStyle = col(it.color);
      if (it.dash) {
        // dashed divider between exercises of one superset
        for (let x = it.x1; x < it.x2; x += 21) ctx.fillRect(x, Math.round(it.y) - 1.5, Math.min(12, it.x2 - x), 3);
      } else {
        ctx.fillRect(it.x1, Math.round(it.y) - 1.5, it.x2 - it.x1, 3);
      }
    } else {
      ctx.font = it.font;
      ctx.fillStyle = col(it.color);
      if (it.spacing) {
        // Letter-spaced text drawn glyph by glyph (ctx.letterSpacing isn't in
        // every Safari we care about).
        ctx.textAlign = 'left';
        let x = it.left;
        for (const ch of it.text) {
          ctx.fillText(ch, x, it.y);
          x += ctx.measureText(ch).width + it.spacing;
        }
      } else {
        ctx.textAlign = it.align;
        ctx.fillText(it.text, it.x, it.y);
      }
    }
  }
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// ─── Browser: fonts -> canvas -> PNG ─────────────────────────────────────────
// Waits for the self-hosted fonts first so the image never has fallback fonts;
// throws if they can't be loaded.
export async function renderShareImage(model) {
  if (document.fonts) {
    await Promise.all(FONT_LOADS.map((f) => document.fonts.load(f, 'LIFTLOG@×0')));
    await document.fonts.ready;
    if (!FONT_LOADS.every((f) => document.fonts.check(f, 'LIFTLOG@×0'))) throw new Error('share fonts not loaded');
  }
  const palette = readColors(COLOR_VARS);
  if (!REQUIRED_COLORS.every((r) => palette[r])) throw new Error('share colours not loaded (css/theme.css)');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const measure = (t, font, spacing = 0) => {
    ctx.font = font;
    return ctx.measureText(t).width + spacing * [...t].length;
  };
  const layout = layoutCard(model, measure);
  canvas.width = layout.width;
  canvas.height = layout.height;
  drawCard(ctx, layout, palette);
  const blob = await new Promise((res, rej) =>
    canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob failed'))), 'image/png'),
  );
  canvas.width = canvas.height = 0; // free the bitmap now (iOS caps total canvas memory)
  return { blob, width: layout.width, height: layout.height };
}
