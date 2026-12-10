// A small "timbre space": every clip as a point, attack time across, median centroid up.
// Both axes are logarithmic, as in timbre research (log-attack time; frequency heard in ratios).
import { fitCanvas, formatHz } from './render.js';

const M = { left: 58, right: 16, top: 14, bottom: 40 };
const X_TICKS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
const Y_TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
const MIN_ATTACK = 2; // the envelope can't resolve attacks shorter than ~3 ms; plot them here

const css = (name, fallback) => getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;
const fmtMs = (ms) => (ms < 3 ? '< 3 ms' : Math.round(ms) + ' ms');

/** Log axis covering [lo, hi] with some padding, snapped outwards to the tick values. */
function axis(lo, hi, ticks, minSpan) {
  let a = Math.log10(lo) - 0.08, b = Math.log10(hi) + 0.08;
  if (b - a < minSpan) { const c = (a + b) / 2; a = c - minSpan / 2; b = c + minSpan / 2; }
  a = Math.log10(ticks.filter((t) => Math.log10(t) <= a).pop() ?? ticks[0]);
  b = Math.log10(ticks.find((t) => Math.log10(t) >= b) ?? ticks[ticks.length - 1]);
  return { a, b, ticks: ticks.filter((t) => Math.log10(t) >= a - 1e-9 && Math.log10(t) <= b + 1e-9) };
}

/**
 * points: [{ label, attackMs, median, p10, p90, role: 'A' | 'B' | 'other' }]
 * The canvas remembers where each point landed (canvas._hits) for hover labels.
 */
export function drawTimbreSpace(canvas, points, hover = null) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const r = { x: M.left, y: M.top, w: w - M.left - M.right, h: h - M.top - M.bottom };
  const text = css('--text', '#222'), muted = css('--muted', '#666'), border = css('--border', '#ddd');
  const colors = { A: css('--accent-a', '#d9480f'), B: css('--accent-b', '#1971c2') };
  canvas._hits = [];
  if (!points.length) return;

  const xs = points.map((p) => Math.max(MIN_ATTACK, p.attackMs));
  const ys = points.flatMap((p) => [p.p10, p.p90, p.median]).filter(Number.isFinite);
  const X = axis(Math.min(...xs), Math.max(...xs), X_TICKS, 1.3);
  const Y = axis(Math.min(...ys), Math.max(...ys), Y_TICKS, 0.8);
  const xOf = (ms) => r.x + ((Math.log10(Math.max(MIN_ATTACK, ms)) - X.a) / (X.b - X.a)) * r.w;
  const yOf = (hz) => r.y + r.h * (1 - (Math.log10(hz) - Y.a) / (Y.b - Y.a));

  // grid + tick labels
  ctx.font = '11px system-ui, sans-serif';
  ctx.lineWidth = 1;
  ctx.strokeStyle = border;
  ctx.fillStyle = muted;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  let lastRight = -Infinity; // skip a tick label that would overlap the previous one (narrow screens)
  for (const t of X.ticks) {
    const x = xOf(t);
    ctx.beginPath(); ctx.moveTo(x, r.y); ctx.lineTo(x, r.y + r.h); ctx.stroke();
    const label = t >= 1000 ? t / 1000 + ' s' : String(t);
    const half = ctx.measureText(label).width / 2;
    if (x - half > lastRight + 6) { ctx.fillText(label, x, r.y + r.h + 4); lastRight = x + half; }
  }
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const t of Y.ticks) {
    const y = yOf(t);
    ctx.beginPath(); ctx.moveTo(r.x, y); ctx.lineTo(r.x + r.w, y); ctx.stroke();
    ctx.fillText(t >= 1000 ? t / 1000 + 'k' : String(t), r.x - 6, y);
  }
  ctx.fillStyle = text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillText('attack time (ms) →  slower', r.x + r.w / 2, h - 2);
  ctx.save();
  ctx.translate(12, r.y + r.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textBaseline = 'middle';
  ctx.fillText('median centroid (Hz) →  brighter', 0, 0);
  ctx.restore();

  // other clips first (underneath), then the A–B link, then A and B on top
  const others = points.filter((p) => p.role === 'other');
  const pair = points.filter((p) => p.role !== 'other');
  for (const p of others) {
    const x = xOf(p.attackMs), y = yOf(p.median);
    ctx.fillStyle = muted;
    ctx.globalAlpha = 0.55;
    ctx.beginPath(); ctx.arc(x, y, 4, 0, 2 * Math.PI); ctx.fill();
    ctx.globalAlpha = 1;
    canvas._hits.push({ x, y, p });
  }
  if (pair.length === 2) {
    ctx.strokeStyle = muted;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(xOf(pair[0].attackMs), yOf(pair[0].median));
    ctx.lineTo(xOf(pair[1].attackMs), yOf(pair[1].median));
    ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const p of pair) {
    const x = xOf(p.attackMs), y = yOf(p.median), c = colors[p.role];
    // 10th–90th percentile range of the centroid: how far the white line wanders
    if (Number.isFinite(p.p10) && Number.isFinite(p.p90)) {
      ctx.strokeStyle = c;
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.5;
      ctx.beginPath(); ctx.moveTo(x, yOf(p.p10)); ctx.lineTo(x, yOf(p.p90)); ctx.stroke();
      for (const yy of [yOf(p.p10), yOf(p.p90)]) { ctx.beginPath(); ctx.moveTo(x - 5, yy); ctx.lineTo(x + 5, yy); ctx.stroke(); }
      ctx.globalAlpha = 1;
    }
    ctx.fillStyle = c;
    ctx.beginPath(); ctx.arc(x, y, 9, 0, 2 * Math.PI); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(p.role, x, y + 0.5);
    canvas._hits.push({ x, y, p });
  }

  // hover label
  if (hover) {
    const lines = [hover.p.label, `attack ${fmtMs(hover.p.attackMs)}, centroid ${formatHz(hover.p.median)}`];
    ctx.font = '12px system-ui, sans-serif';
    const tw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 14;
    let bx = hover.x + 12, by = hover.y - 40;
    if (bx + tw > w) bx = hover.x - 12 - tw;
    bx = Math.max(2, Math.min(w - tw - 2, bx)); // keep the label inside the chart
    if (by < 0) by = hover.y + 12;
    ctx.fillStyle = css('--surface', '#fff');
    ctx.strokeStyle = border;
    ctx.beginPath(); ctx.rect(bx, by, tw, 36); ctx.fill(); ctx.stroke();
    ctx.fillStyle = text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    lines.forEach((l, i) => ctx.fillText(l, bx + 7, by + 4 + i * 15));
  }
}

/** Nearest plotted point within 10 px of (x, y), in CSS pixels. */
export function hitTest(canvas, x, y) {
  let best = null, bd = 100;
  for (const hpt of canvas._hits || []) {
    const d = (hpt.x - x) ** 2 + (hpt.y - y) ** 2;
    if (d < bd) { bd = d; best = hpt; }
  }
  return best;
}
