// App wiring: load a pair of clips, analyse them, draw them, and play them back.
import { toMono, analyze, summarize, frameAt, MAX_SECONDS } from './analysis.js';
import { drawSpectrogram, drawEnvelope, formatHz } from './render.js';
import { drawTimbreSpace, hitTest } from './timbre.js';

const $ = (sel, root = document) => root.querySelector(sel);

const ui = {
  pairSelect: $('#pairSelect'),
  logFreq: $('#logFreq'),
  showMedian: $('#showMedian'),
  audibleDb: $('#audibleDb'),
  audibleOut: $('#audibleOut'),
  verdict: $('#verdict'),
  pairNote: $('#pairNote'),
  pairHint: $('#pairHint'),
  timbreCanvas: $('#timbreCanvas'),
  timbreSummary: $('#timbreSummary'),
  addAll: $('#addAllClips'),
  listenFirst: $('#listenFirst'),
  guessButtons: [...document.querySelectorAll('#guess button[data-guess]')],
  guessResult: $('#guessResult'),
};

let guess = null; // 'A' | 'B' | 'same' once the listener has answered

// Median centroids within this ratio count as "about the same" (used by both the verdict and the guess check).
const SAME_RATIO = 1.1;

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
    warn: $('.clip-warn', panel),
    live: $('.live-centroid', panel),
    play: $('button.play', panel),
    upload: $('label.upload input', panel),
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
  // The envelope moves in 2.5 ms steps, so anything shorter than ~3 ms is "instant" at this resolution.
  const ms = (x) => (x.attackMs < 3 ? '< 3 ms' : x.attackMs.toFixed(0) + ' ms');
  set('attA', a ? ms(a) : '—');
  set('attB', b ? ms(b) : '—');
  set('cenA', a ? formatHz(a.medianCentroid) : '—');
  set('cenB', b ? formatHz(b.medianCentroid) : '—');
  const spread = (x) => (x ? `${formatHz(x.p10Centroid)} – ${formatHz(x.p90Centroid)}` : '—');
  set('sprA', spread(a));
  set('sprB', spread(b));
  drawTimbre();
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
      : bigRatio >= SAME_RATIO
        ? `${brighter} is slightly brighter by this measure (median centroid ${bigRatio.toFixed(2)}× higher).`
        : 'Their median centroids are within 10%, so brightness is similar by this measure.');
}

// ---- timbre space ------------------------------------------------------------------------
// Every clip analysed this visit, so the chart fills in as you explore. id -> { label, analysis }
const seen = new Map();
let timbreHover = null;

function clipIdentity(spec) {
  if (spec.synth) return { id: `synth:${spec.synth}`, label: spec.name };
  return { id: `file:${spec.file}:${spec.start || 0}:${spec.duration || ''}`, label: spec.name || spec.file };
}

function timbrePoints() {
  const db = +ui.audibleDb.value;
  const pts = [];
  const current = new Set();
  for (const key of ['A', 'B']) {
    const s = slots[key];
    if (!s.summary) continue;
    if (s.clip && s.clip.id) current.add(s.clip.id);
    pts.push(point(s.name.textContent, s.summary, key));
  }
  for (const [id, c] of seen) {
    if (current.has(id)) continue;
    if (c.db !== db) { c.summary = summarize(c.analysis, db); c.db = db; }
    pts.push(point(c.label, c.summary, 'other'));
  }
  return pts;
}

function point(label, x, role) {
  return { label, role, attackMs: x.attackMs, median: x.medianCentroid, p10: x.p10Centroid, p90: x.p90Centroid };
}

function drawTimbre() {
  const pts = timbrePoints().filter((p) => Number.isFinite(p.median));
  drawTimbreSpace(ui.timbreCanvas, pts, timbreHover);
  ui.timbreSummary.textContent = timbreSentence();
}

/** One sentence on the shape of the A–B step: up/down is brightness, left/right is attack. */
function timbreSentence() {
  const a = slots.A.summary, b = slots.B.summary;
  if (!a || !b) return '';
  const dAtt = Math.abs(b.attackMs - a.attackMs);
  const attackSimilar = dAtt <= Math.max(10, 0.2 * Math.max(a.attackMs, b.attackMs));
  const ratio = Math.max(b.medianCentroid / a.medianCentroid, a.medianCentroid / b.medianCentroid);
  const brightDiffers = ratio >= SAME_RATIO;
  if (attackSimilar && brightDiffers) {
    return `A and B sit almost directly above one another: similar attack, but one is ${ratio.toFixed(1)}× brighter. ` +
      'That vertical step is exactly what this experiment looks for.';
  }
  if (!attackSimilar && !brightDiffers) {
    return 'A and B sit side by side: their attacks differ, but their brightness is about the same. ' +
      'This is the reverse of the main experiment.';
  }
  if (!attackSimilar && brightDiffers) {
    return 'A and B are apart diagonally: they differ in both attack and brightness, so either could explain ' +
      'a difference you hear.';
  }
  return 'A and B land almost on the same spot: by these two measurements they are nearly alike.';
}

/** Analyse every built-in clip (without playing it) so the chart shows the whole collection. */
async function addAllClips() {
  ui.addAll.disabled = true;
  const specs = pairs.flatMap((p) => [p.a, p.b]);
  let done = 0;
  for (const spec of specs) {
    done++;
    const { id, label } = clipIdentity(spec);
    if (seen.has(id)) continue;
    ui.addAll.textContent = `Analysing ${done} of ${specs.length}…`;
    try {
      const clip = spec.synth ? await synthClip(spec.synth) : await fileClip(spec);
      normalize(clip.samples, 0.8);
      seen.set(id, { label, analysis: analyze(clip.samples, clip.sr) });
      drawTimbre();
    } catch (err) { console.error(err); }
  }
  ui.addAll.textContent = 'All sample sounds added';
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
  a: { name: 'Sawtooth, low-pass 800 Hz', desc: 'A synthesized 220 Hz sawtooth wave: a buzzy electronic tone that contains every ' +
    'harmonic, the classic raw sound of analogue synthesizers. 20 ms attack, filtered to remove most high harmonics so it sounds dull.', synth: 800 },
  b: { name: 'Sawtooth, low-pass 8 kHz', desc: 'Identical note and envelope, filtered to keep the bright harmonics.', synth: 8000 },
  note: 'The control case. These tones are synthesized, so their timbre never changes: every frame has the ' +
    'same centroid, and the white centroid line sits right on top of the dashed median line. This is the one ' +
    'situation where the median tells the whole story. In the real recordings the white line moves (a piano or ' +
    'guitar note gets darker as it rings) and pulls away from the median. Both tones get the identical 20 ms fade-in, ' +
    'yet the measured attacks differ by a few ms: that small gap comes from how the loudness is smoothed and ' +
    'thresholded, not from the sound itself.',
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
  resetGuess();
  ui.verdict.textContent = 'Analysing…';
  ui.pairNote.textContent = pair.note || '';
  ui.pairHint.textContent = pair.hint || '';
  ui.pairHint.hidden = !pair.hint;
  for (const key of ['A', 'B']) {
    const spec = pair[key.toLowerCase()];
    const s = slots[key];
    s.name.textContent = spec.name || spec.file || '—';
    s.desc.textContent = spec.desc || '';
    try {
      const clip = spec.synth ? await synthClip(spec.synth) : await fileClip(spec);
      Object.assign(clip, clipIdentity(spec));
      setClip(key, clip);
    } catch (err) {
      console.error(err);
      s.clip = s.analysis = s.summary = null;
      showWarnings(key);
      s.desc.textContent = '⚠ ' + err.message;
    }
  }
  updateResults();
  redraw();
}

function setClip(key, clip) {
  const s = slots[key];
  normalize(clip.samples, 0.8); // equal peak level, so loudness doesn't pass for brightness
  s.clip = clip;
  s.analysis = analyze(clip.samples, clip.sr);
  s.summary = summarize(s.analysis, +ui.audibleDb.value);
  s.play.disabled = false;
  if (clip.id) seen.set(clip.id, { label: clip.label, analysis: s.analysis });
  showWarnings(key);
}

/** Tell the listener when a clip breaks the assumptions the measurements rely on. */
function showWarnings(key) {
  const s = slots[key];
  const a = s.analysis;
  const msgs = [];
  if (a && a.noise.noisy) {
    msgs.push(`Background noise is only ${Math.round(-a.noise.db)} dB below the peak. Noise raises the centroid, ` +
      'so this clip may measure brighter than it sounds. Try a quieter recording, or lower the Audible part slider.');
  }
  if (a && a.hfIsNoise && !a.noise.noisy) {
    msgs.push('The treble in this clip barely fades as the note fades, so it is probably background hiss, ' +
      'not the instrument. Hiss raises the centroid, so this clip may measure brighter than it sounds.');
  }
  if (a && a.envelope.extraNotes > 0) {
    const n = a.envelope.extraNotes + 1;
    msgs.push(`This clip seems to hold ${n} notes. Attack time is measured on the first note only, ` +
      'but the median centroid mixes all of them. A single note per clip compares best.');
  }
  s.warn.textContent = msgs.map((m) => '⚠ ' + m).join(' ');
  s.warn.hidden = msgs.length === 0;
}

// ---- upload -------------------------------------------------------------------------------
async function uploadClip(key, file) {
  const s = slots[key];
  stopPlayback();
  s.name.textContent = file.name;
  s.desc.textContent = 'Decoding…';
  try {
    const decoded = await getCtx().decodeAudioData(await file.arrayBuffer());
    const clip = toMono(decoded);
    Object.assign(clip, { id: `upload:${file.name}:${file.size}`, label: `${file.name} (your upload)` });
    const cut = decoded.duration > MAX_SECONDS ? ` (first ${MAX_SECONDS} s of ${decoded.duration.toFixed(1)} s analysed)` : '';
    setClip(key, clip);
    s.desc.textContent = 'Your upload' + cut + '. It stays on your computer.';
  } catch (err) {
    console.error(err);
    s.clip = s.analysis = s.summary = null;
    s.play.disabled = true;
    showWarnings(key);
    s.desc.textContent = '⚠ Could not decode this file. Try WAV or MP3.';
  }
  if (!ui.pairSelect.querySelector('option[value="custom"]')) ui.pairSelect.add(new Option('Your uploads', 'custom'));
  ui.pairSelect.value = 'custom';
  ui.pairNote.textContent = '';
  ui.pairHint.hidden = true;
  resetGuess();
  updateResults();
  redraw();
}

// ---- listen first ---------------------------------------------------------------------------
function updateConcealed() {
  document.body.classList.toggle('listen-first', ui.listenFirst.checked);
  document.body.classList.toggle('concealed', ui.listenFirst.checked && !guess);
}

function resetGuess() {
  guess = null;
  for (const b of ui.guessButtons) { b.disabled = false; b.classList.remove('picked'); }
  ui.guessResult.textContent = '';
  updateConcealed();
}

function makeGuess(g) {
  const a = slots.A.summary, b = slots.B.summary;
  if (!a || !b) return;
  guess = g;
  for (const btn of ui.guessButtons) {
    btn.disabled = true;
    btn.classList.toggle('picked', btn.dataset.guess === g);
  }
  const ratio = b.medianCentroid / a.medianCentroid;
  const truth = ratio >= SAME_RATIO ? 'B' : ratio <= 1 / SAME_RATIO ? 'A' : 'same';
  const said = g === 'same' ? 'about the same' : `${g} is brighter`;
  const measured = truth === 'same'
    ? `the median centroids are within 10% of each other (${formatHz(a.medianCentroid)} vs ${formatHz(b.medianCentroid)})`
    : `${truth}'s median centroid is higher (${formatHz(truth === 'A' ? a.medianCentroid : b.medianCentroid)} vs ${formatHz(truth === 'A' ? b.medianCentroid : a.medianCentroid)})`;
  ui.guessResult.textContent = g === truth
    ? `You said ${said}, and the measurement agrees: ${measured}.`
    : `You said ${said}, but ${measured}. Look at the plots: what might your ear be hearing that the median misses?`;
  updateConcealed();
  redraw();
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
ui.pairSelect.addEventListener('change', () => {
  const pair = pairs.find((p) => p.id === ui.pairSelect.value);
  if (pair) loadPair(pair);
});
for (const key of Object.keys(slots)) {
  slots[key].upload.addEventListener('change', (e) => {
    const file = e.target.files[0];
    e.target.value = ''; // allow re-uploading the same file
    if (file) uploadClip(key, file);
  });
}
ui.listenFirst.addEventListener('change', updateConcealed);
ui.addAll.addEventListener('click', addAllClips);
// pointermove covers the mouse; pointerdown lets a tap show the label on touch screens
for (const type of ['pointermove', 'pointerdown']) ui.timbreCanvas.addEventListener(type, (e) => {
  const rect = ui.timbreCanvas.getBoundingClientRect();
  const hit = hitTest(ui.timbreCanvas, e.clientX - rect.left, e.clientY - rect.top);
  if (hit?.p !== timbreHover?.p) { timbreHover = hit; drawTimbre(); }
});
ui.timbreCanvas.addEventListener('pointerleave', () => { if (timbreHover) { timbreHover = null; drawTimbre(); } });
for (const btn of ui.guessButtons) btn.addEventListener('click', () => makeGuess(btn.dataset.guess));
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { redraw(); drawTimbre(); }, 100); });

// ---- start ---------------------------------------------------------------------------------
(async function init() {
  updateConcealed();
  for (const s of Object.values(slots)) s.play.disabled = true;
  await loadManifest();
  ui.pairSelect.innerHTML = '';
  // Menu groups: the control, the main pairs (the experiment), and the trick pairs (attacks differ on purpose).
  const groups = [
    ['Control', (p) => p === SYNTH_PAIR],
    ['Main pairs: similar attack, different brightness', (p) => p !== SYNTH_PAIR && p.group !== 'trick'],
    ['Trick pairs: attacks differ on purpose (not like the others)', (p) => p.group === 'trick'],
  ];
  for (const [label, test] of groups) {
    const members = pairs.filter(test);
    if (!members.length) continue;
    const og = document.createElement('optgroup');
    og.label = label;
    for (const p of members) og.append(new Option(p.label, p.id));
    ui.pairSelect.append(og);
  }
  await loadPair(pairs[0]);
})();

// Exposed for debugging in the console.
window.__app = { slots, analyze, summarize };
