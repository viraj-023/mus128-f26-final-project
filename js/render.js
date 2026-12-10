// Canvas drawing: spectrogram + centroid overlay + playhead, and the loudness envelope strip.
import { frameAt } from './analysis.js';

const MARGIN = { left: 52, right: 10, top: 8, bottom: 20 };
const DB_RANGE = 80;
const FONT = '11px system-ui, sans-serif';

// ---- color map (inferno-like) -------------------------------------------
const STOPS = [
  [0.0, [0, 0, 4]],
  [0.25, [66, 10, 104]],
  [0.5, [147, 38, 103]],
  [0.75, [221, 81, 58]],
  [0.9, [252, 165, 10]],
  [1.0, [252, 255, 164]],
];
const LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let s = 0;
    while (s < STOPS.length - 2 && v > STOPS[s + 1][0]) s++;
    const [v0, c0] = STOPS[s];
    const [v1, c1] = STOPS[s + 1];
    const t = (v - v0) / (v1 - v0);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = c0[c] + (c1[c] - c0[c]) * t;
  }
  return lut;
})();

// ---- helpers --------------------------------------------------------------
/** Match the canvas backing store to its CSS size (crisp on high-DPI screens). */
export function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  if (!canvas.dataset.cssHeight) canvas.dataset.cssHeight = canvas.getAttribute('height');
  const cssH = +canvas.dataset.cssHeight;
  canvas.style.height = cssH + 'px';
  const cssW = canvas.clientWidth;
  const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: cssW, h: cssH, dpr };
}

function plotRect(w, h) {
  return { x: MARGIN.left, y: MARGIN.top, w: w - MARGIN.left - MARGIN.right, h: h - MARGIN.top - MARGIN.bottom };
}

/** Frequency <-> vertical position (0 = bottom, 1 = top). */
function freqScale(opts) {
  const { fMin, fMax, logFreq } = opts;
  if (logFreq) {
    const l0 = Math.log(fMin), l1 = Math.log(fMax);
    return {
      toUnit: (f) => (Math.log(Math.max(f, fMin)) - l0) / (l1 - l0),
      fromUnit: (u) => Math.exp(l0 + u * (l1 - l0)),
    };
  }
  return { toUnit: (f) => f / fMax, fromUnit: (u) => u * fMax };
}

export function formatHz(hz) {
  if (!Number.isFinite(hz)) return '—';
  return hz >= 1000 ? (hz / 1000).toFixed(2) + ' kHz' : Math.round(hz) + ' Hz';
}

// ---- spectrogram ------------------------------------------------------------
/** Render the spectrogram itself into an offscreen canvas (cached until size/scale changes). */
function spectrogramImage(a, rect, opts, dpr) {
  const pw = Math.max(1, Math.round(rect.w * dpr));
  const ph = Math.max(1, Math.round(rect.h * dpr));
  const key = [pw, ph, opts.logFreq, opts.fMin, opts.fMax, opts.tMax].join('|');
  if (a._specCache && a._specCache.key === key) return a._specCache.img;

  const off = document.createElement('canvas');
  off.width = pw;
  off.height = ph;
  const octx = off.getContext('2d');
  const img = octx.createImageData(pw, ph);
  const fs = freqScale(opts);
  const binHz = a.sr / a.fftSize;

  // global max dB for normalisation
  let maxDb = -Infinity;
  for (let i = 0; i < a.specDb.length; i++) if (a.specDb[i] > maxDb) maxDb = a.specDb[i];
  const minDb = maxDb - DB_RANGE;

  // For each pixel row, the range of FFT bins it covers (take the max inside it).
  const rowBins = new Int32Array(ph * 2);
  for (let y = 0; y < ph; y++) {
    const uTop = 1 - y / ph, uBot = 1 - (y + 1) / ph;
    let k0 = Math.floor(fs.fromUnit(uBot) / binHz);
    let k1 = Math.ceil(fs.fromUnit(uTop) / binHz);
    k0 = Math.min(a.bins - 1, Math.max(0, k0));
    k1 = Math.min(a.bins - 1, Math.max(k0, k1));
    rowBins[y * 2] = k0;
    rowBins[y * 2 + 1] = k1;
  }

  for (let x = 0; x < pw; x++) {
    const t = (x / pw) * opts.tMax;
    const inside = t <= a.duration;
    const f = frameAt(a, t);
    const base = f * a.bins;
    for (let y = 0; y < ph; y++) {
      let idx = 0;
      if (inside) {
        let db = -Infinity;
        for (let k = rowBins[y * 2]; k <= rowBins[y * 2 + 1]; k++) {
          const v = a.specDb[base + k];
          if (v > db) db = v;
        }
        idx = Math.round(Math.min(1, Math.max(0, (db - minDb) / DB_RANGE)) * 255);
      }
      const p = (y * pw + x) * 4;
      img.data[p] = LUT[idx * 3];
      img.data[p + 1] = LUT[idx * 3 + 1];
      img.data[p + 2] = LUT[idx * 3 + 2];
      img.data[p + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);
  a._specCache = { key, img: off };
  return off;
}

function freqTicks(opts) {
  if (opts.logFreq) {
    return [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].filter((f) => f >= opts.fMin && f <= opts.fMax);
  }
  const step = opts.fMax > 10000 ? 2000 : 1000;
  const out = [];
  for (let f = 0; f <= opts.fMax; f += step) out.push(f);
  return out;
}

function timeTicks(tMax) {
  const step = tMax > 6 ? 1 : tMax > 3 ? 0.5 : 0.25;
  const out = [];
  for (let t = 0; t <= tMax + 1e-9; t += step) out.push(+t.toFixed(2));
  return out;
}

/**
 * Draw the spectrogram panel.
 * opts: { tMax, fMin, fMax, logFreq, showMedian, playTime (seconds or null) }
 * summary: from summarize() (audible mask + median)
 */
export function drawSpectrogram(canvas, a, summary, opts) {
  const { ctx, w, h, dpr } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  if (!a) return;

  const r = plotRect(w, h);
  ctx.drawImage(spectrogramImage(a, r, opts, dpr), r.x, r.y, r.w, r.h);

  const fs = freqScale(opts);
  const xOf = (t) => r.x + (t / opts.tMax) * r.w;
  const yOf = (f) => r.y + r.h * (1 - Math.min(1, Math.max(0, fs.toUnit(f))));

  // axes labels
  ctx.font = FONT;
  ctx.fillStyle = '#ccc';
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (const f of freqTicks(opts)) {
    const y = yOf(f);
    ctx.beginPath();
    ctx.moveTo(r.x, y);
    ctx.lineTo(r.x + r.w, y);
    ctx.stroke();
    ctx.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), r.x - 6, y);
  }
  ctx.save();
  ctx.translate(10, r.y + r.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillText('Hz', 0, 0);
  ctx.restore();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (const t of timeTicks(opts.tMax)) ctx.fillText(t + 's', xOf(t), r.y + r.h + 4);

  // median centroid line, drawn UNDER the centroid curve: for a steady sound the two coincide,
  // and the per-frame curve is the thing to see.
  if (opts.showMedian && Number.isFinite(summary.medianCentroid)) {
    const y = yOf(summary.medianCentroid);
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = '#f59f00';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(r.x, y);
    ctx.lineTo(r.x + r.w, y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // centroid curve: bold where audible, faint elsewhere.
  // During playback it is traced live: only the part up to the playhead is drawn.
  const until = opts.playTime == null ? Infinity : opts.playTime;
  ctx.lineJoin = 'round';
  for (const pass of ['shadow', 'line']) {
    for (const aud of [0, 1]) {
      ctx.beginPath();
      let pen = false;
      for (let f = 0; f < a.nFrames; f++) {
        const c = a.centroid[f];
        const t = a.frameTimes[f];
        if (t > until) break;
        if (!Number.isFinite(c) || summary.audible[f] !== aud || t > opts.tMax) { pen = false; continue; }
        const x = xOf(t), y = yOf(c);
        if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        pen = true;
      }
      if (pass === 'shadow') {
        ctx.strokeStyle = aud ? 'rgba(0,0,0,0.7)' : 'rgba(0,0,0,0.25)';
        ctx.lineWidth = 4;
      } else {
        ctx.strokeStyle = aud ? '#fff' : 'rgba(255,255,255,0.3)';
        ctx.lineWidth = aud ? 2.5 : 2;
      }
      ctx.stroke();
    }
  }

  // median label last, so it stays readable on top of everything
  if (opts.showMedian && Number.isFinite(summary.medianCentroid)) {
    const y = yOf(summary.medianCentroid);
    ctx.fillStyle = '#f59f00';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText('median ' + formatHz(summary.medianCentroid), r.x + r.w - 4, y - 3);
  }

  drawPlayhead(ctx, r, opts, xOf);

  // the centroid "right now": a dot where the traced line meets the playhead
  if (opts.playTime != null) {
    const f = Math.min(a.nFrames - 1, Math.max(0, Math.round((opts.playTime * a.sr - a.fftSize / 2) / a.hop)));
    const c = a.centroid[f];
    if (Number.isFinite(c) && summary.audible[f] && a.frameTimes[f] <= opts.tMax) {
      ctx.beginPath();
      ctx.arc(xOf(opts.playTime), yOf(c), 5, 0, 2 * Math.PI);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#4dabf7';
      ctx.stroke();
    }
  }
}

function drawPlayhead(ctx, r, opts, xOf) {
  if (opts.playTime == null) return;
  const x = xOf(opts.playTime);
  ctx.strokeStyle = '#4dabf7';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, r.y);
  ctx.lineTo(x, r.y + r.h);
  ctx.stroke();
}

// ---- envelope strip -----------------------------------------------------------
/** Loudness envelope with onset/peak markers and the attack span shaded. */
export function drawEnvelope(canvas, a, opts) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!a) return;
  const css = getComputedStyle(document.documentElement);
  const text = css.getPropertyValue('--muted').trim() || '#666';
  const onsetC = css.getPropertyValue('--onset').trim() || 'green';
  const peakC = css.getPropertyValue('--peak').trim() || 'red';

  const r = plotRect(w, h);
  const env = a.envelope;
  const xOf = (t) => r.x + (t / opts.tMax) * r.w;
  const yOf = (v) => r.y + r.h * (1 - (env.peak > 0 ? v / env.peak : 0));

  // attack span
  const x0 = xOf(env.onsetTime), x1 = xOf(env.peakTime);
  ctx.fillStyle = 'rgba(47,158,68,0.18)';
  ctx.fillRect(x0, r.y, Math.max(1, x1 - x0), r.h);

  // envelope fill
  ctx.beginPath();
  ctx.moveTo(xOf(0), yOf(0));
  for (let j = 0; j < env.values.length; j++) {
    const t = env.times[j];
    if (t > opts.tMax) break;
    ctx.lineTo(xOf(t), yOf(env.values[j]));
  }
  ctx.lineTo(xOf(Math.min(a.duration, opts.tMax)), yOf(0));
  ctx.closePath();
  ctx.fillStyle = 'rgba(128,128,128,0.35)';
  ctx.fill();
  ctx.strokeStyle = text;
  ctx.lineWidth = 1;
  ctx.stroke();

  // markers
  for (const [x, c] of [[x0, onsetC], [x1, peakC]]) {
    ctx.strokeStyle = c;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, r.y);
    ctx.lineTo(x, r.y + r.h);
    ctx.stroke();
  }

  ctx.font = FONT;
  ctx.fillStyle = text;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(`attack ${env.attackMs.toFixed(0)} ms`, x1 + 6, r.y + 2);
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText('level', r.x - 6, r.y + r.h / 2);

  drawPlayhead(ctx, r, opts, xOf);
}
