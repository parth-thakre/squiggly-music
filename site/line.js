import { records, stage, still } from './stage.js';
import { clock } from './live.js';

const $ = selector => document.querySelector(selector), root = document.documentElement;
// Two colours off each sleeve: the page, and the line with everything written on the page.
const PAIRS = [['#0d5a46', '#ffb3d1'], ['#b23a13', '#ffe6b8'], ['#123a63', '#f6e545'], ['#7d2212', '#ffbca8'], ['#43256a', '#dcbcf9'], ['#00708f', '#e3faff'], ['#c3e6f5', '#b01c2a'], ['#f2b544', '#57220a']];

/* Sleeves on the string */
const hung = $('[data-hung]');
const sleeves = records.map(record => {
  const item = document.createElement('li'), button = document.createElement('button'), image = new Image(300, 300);
  image.src = record.cover; image.alt = ''; button.type = 'button'; button.setAttribute('aria-label', `Play ${record.title} by ${record.artist}`);
  button.append(image); item.append(button); hung.append(item);
  const sleeve = { item, button, angle: 0, speed: 0 };
  button.addEventListener('click', () => { player.press(record); if (!still.matches) sleeve.speed += 90; });
  button.addEventListener('pointerenter', event => { if (!still.matches) sleeve.speed += Math.sign(event.movementX || 1) * 45; });
  return sleeve;
});

/* The path: a list of places the pen goes through, taken from where things are on the page. */
const LETTERS = (() => {
  const g = o => [[o + .62, .92], [o + .3, 1.02], [o, .5], [o + .27, 0], [o + .58, .35], [o + .69, .95], [o + .66, .1], [o + .6, -.85], [o + .3, -1.2], [o + .08, -.9], [o + .42, -.35], [o + .9, .25]];
  return [[-.9, .12], [-.4, .02], [.15, .4], [.5, 1.12], [.62, .8], [.86, .35], [.66, -.02], [.38, .1], [.7, .1], [1.05, .3],
    [1.78, .92], [1.45, 1.02], [1.15, .5], [1.42, 0], [1.72, .35], [1.86, .95], [1.82, .1], [1.8, -.9], [1.95, -1.22], [2.1, -.9], [2.05, -.3], [2.25, .4],
    [2.48, 1], [2.46, .35], [2.68, 0], [2.98, .35], [3.12, 1], [3.1, .35], [3.3, 0], [3.5, .35], [3.66, 1], [3.64, .35], [3.82, 0], [4.05, .3], ...g(4.2), ...g(5.35),
    [6.5, .95], [6.72, 1.8], [6.6, 2.2], [6.42, 1.8], [6.4, .8], [6.46, .2], [6.68, 0], [6.95, .35], [7.1, 1], [7.08, .35], [7.3, 0], [7.6, .35], [7.76, 1], [7.72, .1], [7.64, -.85], [7.34, -1.2], [7.1, -.9], [7.5, -.3], [8.0, .2]];
})();

let page = 0, high = 0, X, Y, NX, NY, KIND, U, TOP, EASE, count = 0, width = 0, tall = 0, line = 10, dot = null, nameEnd = 0, seekEnds = [0, 0], disc = null;
const FREE = 0, NAME = 1, GROOVE = 2, SEEK = 3, STILL = 4, SHARP = 5;
function build() {
  width = root.clientWidth; tall = innerHeight; line = Math.max(5.5, Math.min(13, width * .0092));
  const small = matchMedia('(max-width: 52rem)').matches, pen = [];
  let kind = FREE;
  const go = (x, y, u = 0) => pen.push([x, y, kind, u]);
  const place = element => { const r = element.getBoundingClientRect(); return { l: r.left, t: r.top + scrollY, r: r.right, b: r.bottom + scrollY, w: r.width, h: r.height, x: r.left + r.width / 2, y: r.top + scrollY + r.height / 2 }; };
  const straight = (x0, y0, x1, y1, step = 26) => { const n = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0) / step)); for (let i = 0; i <= n; i++) go(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n, i / n); };
  // Clockwise round a box from its top left corner, `far` sides (4 is all the way).
  const box = (b, pad, round, sides) => {
    const l = b.l - pad, t = b.t - pad, r = b.r + pad, d = b.b + pad, corner = (cx, cy, from) => { for (let i = 0; i <= 6; i++) { const a = from + Math.PI / 2 * i / 6; go(cx + round * Math.cos(a), cy + round * Math.sin(a)); } };
    for (let s = 0; s < sides; s++) {
      if (s % 4 === 0) { straight(l + round, t, r - round, t); corner(r - round, t + round, -Math.PI / 2); }
      if (s % 4 === 1) { straight(r, t + round, r, d - round); corner(r - round, d - round, 0); }
      if (s % 4 === 2) { straight(r - round, d, l + round, d); corner(l + round, d - round, Math.PI / 2); }
      if (s % 4 === 3) { straight(l, d - round, l, t + round); corner(l + round, t + round, Math.PI); }
    }
  };
  const edge = small ? line * 1.8 : Math.max(30, width * .03);
  root.style.setProperty('--edge', `${edge}px`);

  // The name
  const size = small ? width / 9.9 : Math.max(60, Math.min(width / 10.3, (tall - 295) / 3.85)), // what's under it fits in the window too
    left = (width - size * 8.1) / 2 + size * .1, base = (small ? 100 : 40) + size * 2.5;
  root.style.setProperty('--foot', `${Math.round(base + size * 1.35 + 34)}px`);
  kind = NAME;
  for (const [x, y] of LETTERS) go(left + x * size + y * size * .12, base - y * size);
  dot = [left + 3.7 * size + .18 * size, base - 1.5 * size];
  const named = pen.length;

  // Down the right side and round into the record, in on every other groove and out on the rest
  kind = FREE;
  const d = place($('[data-disc]')), R = d.w / 2, s = place($('[data-seek]')), pitch = Math.max(line * 1.16, R * .066), inner = R * .42;
  disc = d;
  go(width - edge * 1.6, base + size * .55); go(width - edge, base + size * 1.9);
  const drop = d.t - 60;
  if (small) { go(width - edge * 1.2, d.t - 96); go(width * .86, d.t - 40); go(d.x + R * .62, d.t - 14); } else { go(width - edge * 1.4, drop - size * .8); go(width * .84, drop - 14); go(width * .6, drop + 6); go(d.x + R * .7, d.t - 18); }
  const turns = Math.floor((R - inner) / (pitch * 2)), from = -Math.PI / 2 + .14;
  kind = GROOVE;
  const steps = turns * 30;
  for (let i = 0; i <= steps; i++) { const a = from - Math.PI * 2 * i / 30, r = R - pitch * 2 * i / 30; go(d.x + r * Math.cos(a), d.y + r * Math.sin(a), r / R); }
  // The turn in the middle, then back out between the grooves it came in on
  const last = from - Math.PI * 2 * turns, rin = R - pitch * 2 * turns;
  const mid = rin - pitch * .5;
  go(d.x + (mid + pitch * .28) * Math.cos(last - .16), d.y + (mid + pitch * .28) * Math.sin(last - .16), .4);
  go(d.x + (mid - pitch * .28) * Math.cos(last - .16), d.y + (mid - pitch * .28) * Math.sin(last - .16), .4);
  const outTo = small ? Math.PI / 2 - .3 : -.5;
  const sweep = Math.PI * 2 * turns + ((((outTo - last) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)), n = Math.round(sweep / (Math.PI * 2) * 30);
  for (let i = 0; i <= n; i++) { const a = last + sweep * i / n, r = Math.min(R - pitch * .1, rin - pitch + pitch * 2 * (sweep * i / n) / (Math.PI * 2)); go(d.x + r * Math.cos(a), d.y + r * Math.sin(a), r / R); }

  // The seek bar
  kind = FREE;
  if (small) { go(d.x - R * .3, d.b + 26); go(edge * 1.4, d.b + 70); go(edge, (d.b + s.y) / 2 + 30); go(edge + 4, s.y - 26); } else { go(d.r + (s.l - d.r) * .3, s.y - R * .1); go(d.r + (s.l - d.r) * .72, s.y - 2); }
  kind = SEEK; seekEnds = [s.l, s.r];
  straight(s.l, s.y, s.r, s.y, 9);
  kind = FREE;

  // The string the sleeves hang from
  const rows = [];
  for (const sleeve of sleeves) { sleeve.item.style.setProperty('--drop', '0px'); const p = place(sleeve.item); if (!rows.length || Math.abs(rows.at(-1).t - p.t) > 20) rows.push({ t: p.t, list: [] }); rows.at(-1).list.push([sleeve, p]); }
  const sag = small ? 22 : Math.min(74, width * .045), a0 = edge, a1 = width - edge;
  const low = x => sag * (1 - ((x - width / 2) / (width / 2 - edge)) ** 2);
  go(a1 - 4, s.y + 60); go(a1, (s.y + rows[0].t) / 2 + 30);
  rows.forEach((row, i) => {
    const back = i % 2 === 0, y = row.t - 4;
    for (const [sleeve, p] of row.list) sleeve.item.style.setProperty('--drop', `${low(p.x).toFixed(1)}px`);
    for (let k = 0; k <= 12; k++) { const f = back ? 1 - (k + .6) / 13.2 : (k + .6) / 13.2, x = a0 + (a1 - a0) * f; go(x, y + low(x)); }
    const next = rows[i + 1];
    if (next) { const x = back ? a0 : a1, inn = back ? 1 : -1; go(x + inn * 2, y + 50); go(x - inn * line * .3, (y + next.t) / 2); go(x + inn * 3, next.t - 60); }
  });

  // Round the app
  const app = place($('[data-live-box]')), pad = line * .5 - 1, end = rows.length % 2 === 0 ? a1 : a0;
  const hem = rows.at(-1).t + rows.at(-1).list[0][1].h + sag;
  go(end, rows.at(-1).t + 70); go(end - (end > width / 2 ? 2 : -2), hem);
  if (end > width / 2) { go(width * .74, hem + 50); go(width * .4, hem + 40); go(app.l + 30, hem + 60); }
  go(small ? edge : app.l - 34, (hem + app.t) / 2 + 60); go(app.l - pad - (small ? 2 : 14), app.t + 4 - pad * 2);
  kind = STILL; box(app, pad, small ? 20 : 24, 6);
  kind = FREE;
  go(app.r - 70, app.b + 22);

  // What it does
  const art = name => place($(`[data-draw="${name}"]`));
  const ly = art('lyrics');
  go(width * .74, app.b + (small ? 100 : 130)); go(width * .3, app.b + (small ? 112 : 160)); go(small ? edge : ly.l - 34, app.b + (small ? 172 : 270)); go(ly.l - (small ? 6 : 20), ly.t + 20);
  const row = ly.h / 3.6, tallest = row * .3, words = small ? [[3, 5, 2, 4], [4, 2, 6, 2], [2, 5, 3]] : [[2, 4, 3], [3, 2, 3, 1], [2, 4]];
  words.forEach((list, r) => {
    const y = ly.t + row * (r + .55), unit = ly.w * (r === 2 ? .82 : 1) / (list.reduce((a, b) => a + b, 0) + list.length * .9);
    let x = ly.l + 6; go(x - 8, y + tallest * .7);
    for (const loops of list) {
      for (let i = 0; i < loops; i++) { const h = tallest * ((i * 7 + loops * 3 + r) % 5 === 0 ? 2.05 : 1.05); go(x + unit * .72, y - h * .4); go(x + unit * .5, y - h + tallest * .55); go(x + unit * .26, y - h * .3); go(x + unit * .62, y + tallest * .72); x += unit; }
      x += unit * .9; go(x - unit * .3, y + tallest * .62);
    }
    if (r < 2) { const e = x + 10; go(Math.min(e + 12, width - edge), y + row * .36); go(ly.x, y + row * .52); go(ly.l + 4, y + row * .62); go(ly.l - (small ? 10 : 20), y + row * .85); }
  });
  const ph = art('phone');
  const lastLy = ly.t + row * 2.55;
  if (small) { go(width - edge, lastLy + 70); go(width - edge, ph.t - 92); go(width * .8, ph.t - 40); go(ph.x, ph.t - 32); go(ph.l - 18, ph.t - 26); go(ph.l - 30, ph.t + 6); } else { go(width * .5, lastLy + 90); go(ph.l - 170, ph.t - 40); go(ph.l - 60, ph.t - 34); }
  kind = STILL; go(ph.l + 6, ph.t - pad); box(ph, pad, small ? 32 : 38, 6); kind = FREE;
  const q = art('queue'), rowH = q.h / 5;
  go(ph.r - 60, ph.b + 40);
  if (small) { go(width * .3, ph.b + 60); go(edge * 1.7, ph.b + 130); go(edge * 1.7, q.t - 40); } else { go(width * .4, q.t - 70); go(q.l + 10, q.t - 40); go(q.l - 12, q.t - 14); }
  // Six runs of the line with a song between each
  for (let i = 0; i <= 5; i++) {
    const y = q.t + rowH * i, right = i % 2 === 0, bend = rowH / 2, l = q.l + bend * .8, r = q.r - bend * .8;
    straight(right ? l : r, y, right ? r : l, y, 40);
    if (i < 5) for (let k = 1; k < 6; k++) { const a = -Math.PI / 2 + Math.PI * k / 6; go((right ? r : l) + (right ? 1 : -1) * bend * .8 * Math.cos(a), y + bend + bend * Math.sin(a)); }
  }
  const keys = [...document.querySelectorAll('kbd')].map(place);
  if (small) { go(edge * 1.7, q.b + 50); go(edge * 1.7, keys[0].t - 60); go(keys[0].l - 14, keys[0].t - 24); } else { go(q.l - 40, q.b + 60); go(q.x, q.b + 130); go(keys[0].l - 90, keys[0].t - 40); }
  kind = STILL; go(keys[0].l + 4, keys[0].t); box(keys[0], 0, 22, 4);
  straight(keys[0].l + 22, keys[0].t, keys[1].l + 22, keys[1].t); box(keys[1], 0, 22, 6); kind = FREE;
  const fl = art('flat');
  go(keys[1].r - 40, keys[1].b + 40); go(width * .5, keys[1].b + 100); go(edge * 1.2, keys[1].b + 150); go(edge, (keys[1].b + fl.y) / 2 + 90); go(fl.l - 10, fl.y - 6);
  kind = STILL; straight(fl.l + 10, fl.y, fl.r - 14, fl.y); kind = FREE;
  const ar = art('arrow'), head = Math.min(120, ar.h * .36);
  go(width - edge, fl.y + 40); go(width * .8, fl.y + 96); go(ar.x + 60, ar.t + 10); go(ar.x + 6, ar.t + 60);
  kind = SHARP; straight(ar.x, ar.t + 90, ar.x, ar.b - 6); straight(ar.x, ar.b - 6, ar.x - head, ar.b - head); straight(ar.x - head, ar.b - head, ar.x, ar.b - 6); straight(ar.x, ar.b - 6, ar.x + head, ar.b - head);

  // Smooth it (centripetal Catmull-Rom) and lay down a point every few pixels.
  const xs = [], ys = [], ks = [], us = [], step = 4.5;
  const clean = pen.filter((p, i) => !i || Math.hypot(p[0] - pen[i - 1][0], p[1] - pen[i - 1][1]) > .8);
  let mark = 0;
  for (let i = 0; i < clean.length - 1; i++) {
    const p1 = clean[i], p2 = clean[i + 1], p0 = clean[i - 1] ?? p1, p3 = clean[i + 2] ?? p2;
    if (pen.indexOf(p1) < named) mark = xs.length;
    const d1 = Math.sqrt(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])) || 1, d2 = Math.sqrt(Math.hypot(p2[0] - p1[0], p2[1] - p1[1])) || 1, d3 = Math.sqrt(Math.hypot(p3[0] - p2[0], p3[1] - p2[1])) || 1;
    const tan = k => {
      if (p1[2] === SHARP && p2[2] === SHARP) return [p2[k] - p1[k], p2[k] - p1[k]];
      const m1 = p0 === p1 ? p2[k] - p1[k] : d2 * ((p1[k] - p0[k]) / d1 - (p2[k] - p0[k]) / (d1 + d2) + (p2[k] - p1[k]) / d2);
      const m2 = p3 === p2 ? p2[k] - p1[k] : d2 * ((p2[k] - p1[k]) / d2 - (p3[k] - p1[k]) / (d2 + d3) + (p3[k] - p2[k]) / d3);
      return [m1, m2];
    };
    const [ax, bx] = tan(0), [ay, by] = tan(1), m = Math.max(1, Math.ceil(d2 * d2 / step));
    for (let j = 0; j < m; j++) {
      const t = j / m, t2 = t * t, t3 = t2 * t, h0 = 2 * t3 - 3 * t2 + 1, h1 = t3 - 2 * t2 + t, h2 = 3 * t2 - 2 * t3, h3 = t3 - t2;
      xs.push(h0 * p1[0] + h1 * ax + h2 * p2[0] + h3 * bx); ys.push(h0 * p1[1] + h1 * ay + h2 * p2[1] + h3 * by);
      ks.push(p1[2] === p2[2] ? p1[2] : p1[2] === SEEK || p2[2] === SEEK ? FREE : Math.max(p1[2], p2[2])); us.push(p1[3] + (p2[3] - p1[3]) * t);
    }
  }
  nameEnd = mark; count = xs.length;
  X = Float32Array.from(xs); Y = Float32Array.from(ys); KIND = Uint8Array.from(ks); U = Float32Array.from(us);
  NX = new Float32Array(count); NY = new Float32Array(count); TOP = new Float32Array(count);
  let top = 0; const rim = KIND.indexOf(GROOVE), bar = KIND.lastIndexOf(SEEK);
  for (let i = 0; i < count; i++) {
    const a = Math.max(0, i - 1), b = Math.min(count - 1, i + 1), dx = X[b] - X[a], dy = Y[b] - Y[a], l = Math.hypot(dx, dy) || 1;
    NX[i] = -dy / l; NY[i] = dx / l; // The record and its bar are drawn whole once the record's top third is in sight.
    const whole = i <= bar && i >= rim && (!small || KIND[i] === GROOVE);
    TOP[i] = top = Math.max(top, whole ? Math.min(Y[i], d.t + d.h * .3) : Y[i]);
  }
  // It moves less towards a change of part, so the parts meet without a step.
  EASE = new Float32Array(count).fill(1);
  const loose = k => k === NAME ? FREE : k;
  for (let i = 1; i < count; i++) if (loose(KIND[i]) !== loose(KIND[i - 1])) for (let j = Math.max(0, i - 36); j < Math.min(count, i + 36); j++) EASE[j] = Math.min(EASE[j], Math.abs(j - i) / 36);
  chunks = [];
  for (let i = 0; i < count; i += CHUNK) { let lo = 1e9, hi = -1e9; for (let j = i; j < Math.min(count, i + CHUNK + 1); j++) { lo = Math.min(lo, Y[j]); hi = Math.max(hi, Y[j]); } chunks.push([lo, hi]); }
}
const CHUNK = 48;
let chunks = [];

/* Drawing. The line reaches as far as the page has been scrolled, and stays drawn. The canvas is
   half as tall again as the window and moves with the page, so scrolling never pulls the line away
   from what it's drawn around; it's only moved on when the window nears the end of it. */
const canvas = $('.line'), ink = canvas.getContext('2d');
let drawn = 0, reached = 0, last = performance.now(), phase = 0, lift = 0, origin = 0, awake = 0, before = null;
const wake = (ms = 0) => { awake = Math.max(awake, performance.now() + ms); };
// The bands run into each other along the line, so it has no steps where one ends.
const band = (levels, v) => { const i = Math.floor(v), f = v - i; return levels[i & 7] * (1 - f) + levels[(i + 1) & 7] * f; };
const plucks = [];
const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
function frame(now) {
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  const levels = player.levels(now), loud = levels.reduce((a, b) => a + b, 0) / 8;
  if (!still.matches) phase += dt * (3 + loud * 9);
  lift += ((player.view.playing ? 1 : 0) - lift) * Math.min(1, dt * 5);
  const ratio = Math.min(2, devicePixelRatio || 1), w = width, h = Math.min(Math.round(high * 1.5), page), spare = (h - tall) / 2;
  if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`; origin = -1; wake();
  }
  const middle = Math.max(0, Math.min(page - h, Math.round(scrollY - spare)));
  if (origin < 0 || Math.abs(middle - origin) > spare * .4) { origin = middle; canvas.style.transform = `translateY(${origin}px)`; wake(); }

  // Drawn to four fifths down the window, and to the very end once the page is.
  const wanted = scrollY + tall >= page - tall * .2 ? page : scrollY + tall * .8;
  while (reached < count - 1 && TOP[reached + 1] <= wanted) reached++;
  const aim = Math.max(reached, nameEnd), had = drawn;
  if (still.matches) drawn = count - 1;
  else { const fast = drawn < nameEnd ? 560 : 5600; drawn = Math.min(aim, drawn + Math.min(fast * dt, Math.max(90 * dt, (aim - drawn) * dt * 7))); if (drawn < nameEnd) drawn = Math.min(nameEnd, drawn + fast * dt * .6); }

  const duration = player.view.duration ?? 364, at = held ?? (duration ? Math.min(1, player.position() / duration) : 0);
  if (held === null) range.value = Math.round(at * 1000);
  const told = clock(at * duration); if ($at.textContent !== told) { $at.textContent = told; range.setAttribute('aria-valuetext', told); }
  const total = clock(duration); if ($of.textContent !== total) $of.textContent = total;

  if (!still.matches && lift > .002) { spin = (spin + dt * 120 * lift) % 360; label.style.rotate = `${spin}deg`; }
  if (!still.matches) sleeves.forEach((sleeve, i) => {
    sleeve.speed += (-sleeve.angle * 46 - sleeve.speed * 2.1) * dt + (Math.sin(now / 260 + i * 1.3) * levels[i] * 95) * dt;
    sleeve.angle += sleeve.speed * dt;
    if (Math.abs(sleeve.angle) + Math.abs(sleeve.speed) < .02) return;
    sleeve.button.style.setProperty('--sway', `${sleeve.angle.toFixed(2)}deg`);
  });

  // Nothing has moved: leave what's drawn.
  if (still.matches || loud > .002 || lift > .002 || drawn !== had || plucks.length || at !== shown) wake();
  shown = at;
  if (now > awake + 50) { requestAnimationFrame(frame); return; }

  ink.setTransform(ratio, 0, 0, ratio, 0, 0); ink.clearRect(0, 0, w, h); ink.translate(0, -origin);
  ink.lineCap = ink.lineJoin = 'round'; ink.lineWidth = line; ink.strokeStyle = ink.fillStyle = getComputedStyle(root).getPropertyValue('--front');
  const seekTall = Math.min(46, width * .09), stop = Math.floor(drawn);
  let open = false, any = false; ink.beginPath();
  for (let c = 0; c < chunks.length && c * CHUNK <= stop; c++) {
    if (chunks[c][1] < origin - 80 || chunks[c][0] > origin + h + 80) { open = false; continue; }
    any = true;
    for (let i = c * CHUNK, e = Math.min(stop, i + CHUNK); i <= e; i++) {
      let move = 0; const kind = KIND[i];
      if (kind === FREE || kind === NAME) move = Math.sin(i * .19 - phase * 2.2) * band(levels, i / 64) * line * (.42 + .53 * smooth(nameEnd, nameEnd + 70, i));
      else if (kind === GROOVE) { const a = Math.atan2(Y[i] - disc.y, X[i] - disc.x); move = Math.sin(a * 9 + phase * 1.6) * band(levels, Math.min(7, (1 - U[i]) * 14)) * line * .14; }
      else if (kind === SEEK) {
        const ends = smooth(0, .05, U[i]) * smooth(1, .95, U[i]), gone = U[i] < at;
        const x = U[i] * (seekEnds[1] - seekEnds[0]) / Math.max(15, line * 1.7);
        const shape = Math.sin(x * 2.1 - (gone ? phase * .6 : 0)) * (.62 + .38 * Math.sin(x * .63 + 1));
        const amp = gone ? .55 + band(levels, U[i] * 7) * .75 : .1;
        move = shape * seekTall * amp * ends;
      }
      if (kind !== SEEK) move *= EASE[i];
      for (const p of plucks) { const far = Math.abs(i - p.i); if (far < 110) { const old = (now - p.at) / 1000; move += Math.exp(-old * 3.4) * Math.cos(old * 34) * p.by * Math.cos(far / 110 * Math.PI / 2) ** 2; } }
      const x = X[i] + NX[i] * move, y = Y[i] + NY[i] * move;
      if (open) ink.lineTo(x, y); else { ink.moveTo(x, y); open = true; }
    }
  }
  ink.stroke();
  // With no line in sight Chromium can go on showing the last frame that had one.
  canvas.style.visibility = any ? '' : 'hidden';
  if (drawn >= nameEnd * .5) { ink.beginPath(); ink.arc(dot[0], dot[1] - levels[0] * line * 1.6, line * smooth(nameEnd * .5, nameEnd * .55, drawn), 0, 7); ink.fill(); }
  // Where the song is
  if (KIND[Math.min(stop, count - 1)] !== SEEK && seekStart() < stop) { const x = seekEnds[0] + (seekEnds[1] - seekEnds[0]) * at, y = Y[seekStart()]; ink.beginPath(); ink.moveTo(x, y - seekTall * 1.25); ink.lineTo(x, y + seekTall * 1.25); ink.stroke(); }

  while (plucks.length && now - plucks[0].at > 1600) plucks.shift();
  if (!still.matches) requestAnimationFrame(frame);
}
let first = -1;
const seekStart = () => { if (first < 0 || KIND[first] !== SEEK) first = KIND.indexOf(SEEK); return first; };
let spin = 0, held = null, shown = -1, release;
const label = $('[data-disc] img'), range = $('[data-seek] input'), $at = $('[data-at]'), $of = $('[data-of]');
range.addEventListener('input', () => { clearTimeout(release); held = range.value / 1000; if (still.matches) requestAnimationFrame(frame); });
range.addEventListener('change', () => { player.seek(range.value / 1000 * (player.view.duration || 0)); release = setTimeout(() => { held = null; if (still.matches) requestAnimationFrame(frame); }, 250); });
$('[data-disc]').addEventListener('click', () => player.toggle());

// The pointer plucks the line as it crosses.
addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse' || still.matches) return;
  const x = event.clientX, y = event.clientY + scrollY, was = before; before = [x, y];
  if (!was || (plucks.length && performance.now() - plucks.at(-1).at < 55)) return;
  let near = -1, best = 400;
  for (let c = 0; c < chunks.length; c++) if (chunks[c][1] > y - 20 && chunks[c][0] < y + 20) for (let i = c * CHUNK; i < Math.min(drawn, (c + 1) * CHUNK); i += 2) { const d = (X[i] - x) ** 2 + (Y[i] - y) ** 2; if (d < best) { best = d; near = i; } }
  if (near < 0 || KIND[near] === GROOVE || KIND[near] >= STILL) return;
  const by = (x - was[0]) * NX[near] + (y - was[1]) * NY[near];
  if (Math.abs(by) > 1) { plucks.push({ i: near, at: performance.now(), by: Math.max(-26, Math.min(26, by * 1.6)) }); if (plucks.length > 7) plucks.shift(); }
}, { passive: true });

let painted = null;
const player = stage(view => {
  const at = records.indexOf(view.record), [back, front] = PAIRS[at] ?? [view.room?.['--ground'], view.room?.['--ink']];
  if (back && painted !== back) { painted = back; wake(900); root.style.setProperty('--back', back); root.style.setProperty('--front', front); $('meta[name="theme-color"]').content = back; }
  const cover = view.record?.cover ?? view.track?.cover ?? (view.demo ? records[0].cover : '');
  label.hidden = !cover;
  if (cover && label.getAttribute('src') !== cover) label.src = cover;
  sleeves.forEach((sleeve, i) => {
    sleeve.button.disabled = !view.demo;
    const playing = i === at && view.playing;
    if (sleeve.item.classList.contains('on') !== playing) {
      sleeve.item.classList.toggle('on', playing);
      const name = `${playing ? 'Pause' : 'Play'} ${records[i].title} by ${records[i].artist}`;
      sleeve.button.setAttribute('aria-label', name);
    }
  });
  if (still.matches && count) requestAnimationFrame(frame);
});

const lay = () => { const share = count ? drawn / count : 0; build(); build(); first = -1; reached = 0; drawn = share * count; page = document.body.offsetHeight; high = tall; origin = -1; if (still.matches) requestAnimationFrame(frame); };
await document.fonts.ready;
lay();
new ResizeObserver(() => { if (root.clientWidth !== width || Math.abs(document.body.offsetHeight - page) > 4) lay(); }).observe(document.body);
// A phone's address bar comes and goes without the page being laid out again.
addEventListener('resize', () => { tall = innerHeight; high = Math.max(high, tall); wake(); });
if (still.matches) addEventListener('scroll', () => requestAnimationFrame(frame), { passive: true });
requestAnimationFrame(frame);

// Once the big play buttons are out of sight, a small one stays on the edge the line runs down.
const near = $('[data-near]'), seen = new Set();
const watch = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) if (isIntersecting) seen.add(target); else seen.delete(target);
  near.classList.toggle('shown', !seen.size);
});
for (const node of document.querySelectorAll('main [data-play]')) watch.observe(node);

await import('./downloads.js');
