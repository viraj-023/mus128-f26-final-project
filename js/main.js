// App wiring: load a pair of clips, analyse them, draw them, and play them back.
import { toMono, analyze, summarize, frameAt } from './analysis.js';
import { drawSpectrogram, drawEnvelope, formatHz } from './render.js';

const $ = (sel, root = document) => root.querySelector(sel);

const ui = {
  pairSelect: $('#pairSelect'),
  logFreq: $('#logFreq'),
  showMedian: $('#showMedian'),
  audibleDb: $('#audibleDb'),
  audibleOut: $('#audibleOut'),
  verdict: $('#verdict'),
};

const slots = {
  A: makeSlot($('#panelA')),
  B: makeSlot($('#panelB')),
};

function makeSlot(panel) {
  return {
    panel,
    spec: $('canvas.spec', panel),
    env: $('canvas.env', panel),
    name: $('.clip-name', panel),
    desc: $('.clip-desc', panel),
    live: $('.live-centroid', panel),
    play: $('button.play', panel),
    clip: null,      // { samples, sr, name, desc }
    analysis: null,
    summary: null,
  };
}

// ---- audio context & playback -------------------------------------------------
let audioCtx = null;
function getCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

let playing = null; // { key, source, startedAt }

function stopPlayback() {
  if (!playing) return;
  try { playing.source.stop(); } catch { /* already stopped */ }
  const s = slots[playing.key];
  s.play.textContent = '▶ Play';
  s.live.textContent = '—';
  playing = null;
  redraw();
}

async function play(key) {
  const wasThis = playing && playing.key === key;
  stopPlayback();
  if (wasThis) return; // button acts as a toggle

  const s = slots[key];
  if (!s.clip) return;
  const ctx = getCtx();
  if (ctx.state === 'suspended') await ctx.resume();

  const buf = ctx.createBuffer(1, s.clip.samples.length, s.clip.sr);
  buf.copyToChannel(s.clip.samples, 0);
  const source = ctx.createBufferSource();
  source.buffer = buf;
  source.connect(ctx.destination);
  source.onended = () => { if (playing && playing.source === source) stopPlayback(); };
  source.start();
  playing = { key, source, startedAt: ctx.currentTime };
  s.play.textContent = '■ Stop';
  requestAnimationFrame(tick);
}

function tick() {
  if (!playing) return;
  const s = slots[playing.key];
  const t = getCtx().currentTime - playing.startedAt;
  const f = frameAt(s.analysis, t);
  s.live.textContent = s.summary.audible[f] ? formatHz(s.analysis.centroid[f]) : '(quiet)';
  drawSlot(playing.key, t);
  requestAnimationFrame(tick);
}

// ---- drawing ----------------------------------------------------------------------
function viewOpts(playTime = null) {
  const loaded = Object.values(slots).filter((s) => s.analysis);
  const tMax = Math.max(0.5, ...loaded.map((s) => s.analysis.duration));
  const nyquist = Math.min(...loaded.map((s) => s.analysis.sr / 2), 20000);
  return {
    tMax,
    fMin: 50,
    fMax: Math.min(16000, nyquist),
    logFreq: ui.logFreq.checked,
    showMedian: ui.showMedian.checked,
    playTime,
  };
}

function drawSlot(key, playTime = null) {
  const s = slots[key];
  const opts = viewOpts(playTime);
  drawSpectrogram(s.spec, s.analysis, s.summary, opts);
  drawEnvelope(s.env, s.analysis, opts);
}

function redraw() {
  for (const key of Object.keys(slots)) {
    drawSlot(key, playing && playing.key === key ? getCtx().currentTime - playing.startedAt : null);
  }
}

// ---- results table -------------------------------------------------------------------
function updateResults() {
  const a = slots.A.summary, b = slots.B.summary;
  const set = (id, txt) => { $('#' + id).textContent = txt; };
  set('attA', a ? a.attackMs.toFixed(0) + ' ms' : '—');
  set('attB', b ? b.attackMs.toFixed(0) + ' ms' : '—');
  set('cenA', a ? formatHz(a.medianCentroid) : '—');
  set('cenB', b ? formatHz(b.medianCentroid) : '—');
  if (!a || !b) { set('attD', '—'); set('cenD', '—'); ui.verdict.textContent = ''; return; }

  const dAtt = b.attackMs - a.attackMs;
  const ratio = b.medianCentroid / a.medianCentroid;
  set('attD', (dAtt >= 0 ? '+' : '') + dAtt.toFixed(0) + ' ms');
  set('cenD', `B is ${ratio >= 1 ? ratio.toFixed(2) + '× higher' : (1 / ratio).toFixed(2) + '× lower'}`);

  const attackSimilar = Math.abs(dAtt) <= Math.max(10, 0.2 * Math.max(a.attackMs, b.attackMs));
  const brighter = ratio >= 1 ? 'B' : 'A';
  const bigRatio = Math.max(ratio, 1 / ratio);
  ui.verdict.textContent =
    (attackSimilar ? 'Attack times are similar. ' : 'Attack times differ noticeably. ') +
    (bigRatio >= 1.25
      ? `${brighter} is measurably brighter (median centroid ${bigRatio.toFixed(1)}× higher).`
      : 'Their median centroids are close, so brightness is similar by this measure.');
}

// ---- clips ------------------------------------------------------------------------------
/** Synthesised control: same sawtooth note + same envelope, only the low-pass cutoff differs. */
async function synthClip(cutoff, { seconds = 2, sr = 44100, freq = 220 } = {}) {
  const ctx = new OfflineAudioContext(1, Math.round(seconds * sr), sr);
  const osc = ctx.createOscillator();
  osc.type = 'sawtooth';
  osc.frequency.value = freq;
  let node = osc;
  for (let i = 0; i < 2; i++) { // two cascaded 2-pole filters ≈ 24 dB/oct
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = cutoff;
    lp.Q.value = 0.707;
    node.connect(lp);
    node = lp;
  }
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, 0);
  gain.gain.linearRampToValueAtTime(1, 0.02);            // 20 ms attack
  gain.gain.exponentialRampToValueAtTime(0.001, seconds * 0.85);
  gain.gain.linearRampToValueAtTime(0, seconds);
  node.connect(gain).connect(ctx.destination);
  osc.start();
  const rendered = await ctx.startRendering();
  const { samples } = toMono(rendered);
  normalize(samples, 0.8);
  return { samples, sr };
}

function normalize(samples, target) {
  let peak = 0;
  for (const s of samples) peak = Math.max(peak, Math.abs(s));
  if (peak > 0) for (let i = 0; i < samples.length; i++) samples[i] *= target / peak;
}

async function fileClip(spec) {
  const res = await fetch('audio/' + spec.file);
  if (!res.ok) throw new Error(`Could not load audio/${spec.file} (${res.status})`);
  const decoded = await getCtx().decodeAudioData(await res.arrayBuffer());
  let { samples, sr } = toMono(decoded, (spec.start || 0) + (spec.duration || 10));
  if (spec.start || spec.duration) {
    const s0 = Math.floor((spec.start || 0) * sr);
    const s1 = spec.duration ? s0 + Math.floor(spec.duration * sr) : samples.length;
    samples = samples.slice(s0, s1);
  }
  return { samples, sr };
}

const SYNTH_PAIR = {
  id: 'synth',
  label: 'Control: same note, dull vs. bright filter (synthesized)',
  a: { name: 'Sawtooth, low-pass 800 Hz', desc: '220 Hz sawtooth, 20 ms attack, filtered to sound dull.', synth: 800 },
  b: { name: 'Sawtooth, low-pass 8 kHz', desc: 'Identical note and envelope, filtered to keep the bright harmonics.', synth: 8000 },
};

let pairs = [SYNTH_PAIR];

async function loadManifest() {
  try {
    const res = await fetch('audio/manifest.json');
    if (!res.ok) return;
    const m = await res.json();
    if (Array.isArray(m.pairs)) pairs = [SYNTH_PAIR, ...m.pairs];
  } catch { /* opened without a server, or no manifest: synth pair only */ }
}

async function loadPair(pair) {
  stopPlayback();
  ui.verdict.textContent = 'Analysing…';
  for (const key of ['A', 'B']) {
    const spec = pair[key.toLowerCase()];
    const s = slots[key];
    s.name.textContent = spec.name || spec.file || '—';
    s.desc.textContent = spec.desc || '';
    try {
      const clip = spec.synth ? await synthClip(spec.synth) : await fileClip(spec);
      setClip(key, clip);
    } catch (err) {
      console.error(err);
      s.clip = s.analysis = s.summary = null;
      s.desc.textContent = '⚠ ' + err.message;
    }
  }
  updateResults();
  redraw();
}

function setClip(key, clip) {
  const s = slots[key];
  s.clip = clip;
  s.analysis = analyze(clip.samples, clip.sr);
  s.summary = summarize(s.analysis, +ui.audibleDb.value);
  s.play.disabled = false;
}

// ---- events -------------------------------------------------------------------------------
for (const key of Object.keys(slots)) slots[key].play.addEventListener('click', () => play(key));
ui.logFreq.addEventListener('change', redraw);
ui.showMedian.addEventListener('change', redraw);
ui.audibleDb.addEventListener('input', () => {
  ui.audibleOut.textContent = ui.audibleDb.value;
  for (const s of Object.values(slots)) if (s.analysis) s.summary = summarize(s.analysis, +ui.audibleDb.value);
  updateResults();
  redraw();
});
ui.pairSelect.addEventListener('change', () => loadPair(pairs[ui.pairSelect.selectedIndex]));
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(redraw, 100); });

// ---- start ---------------------------------------------------------------------------------
(async function init() {
  for (const s of Object.values(slots)) s.play.disabled = true;
  await loadManifest();
  ui.pairSelect.innerHTML = '';
  for (const p of pairs) ui.pairSelect.add(new Option(p.label, p.id));
  await loadPair(pairs[0]);
})();

// Exposed for debugging in the console.
window.__app = { slots, analyze, summarize };
